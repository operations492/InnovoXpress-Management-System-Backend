import { AppError } from '../../utils/httpError.js';
import { businessDate, zonedParts } from '../../utils/businessTime.js';
import type { CreateNoteInput, NotesFilter } from '../../schemas/consignmentNote.schema.js';
import {
  overrideStatusTx,
  type OverrideTxInput,
} from '../consignments/consignments.override.repository.js';
import { applyOverrideEffects } from '../consignments/consignments.override.service.js';
import * as repo from './consignmentNotes.repository.js';
import {
  NOTES_LIST_LIMIT,
  RETRACT_WINDOW_MS,
  isStandingCancellation,
  matchesFilter,
  mayRetract,
  needsActionFor,
  summarise,
  toCancellationDto,
  toNoteDto,
  type NoteDto,
  type NoteRow,
  type NotesSummary,
} from './consignmentNotes.rules.js';

/*
 * Ops Log — internal, signed, append-only notes per consignment.
 *
 * The one kind with teeth is CANCELLATION: writing it cancels the order, and
 * lifting it (Reinstate, or a retract) reopens the order. The note and the
 * status change are one transaction, run by the same code as an operator's
 * Change status (consignments.override), so the two can never disagree. While a
 * cancellation stands, assignment refuses the order (consignments.service) and
 * the alerts sweep ignores it; those gates live in those modules. No other note
 * touches the order.
 */

export interface Actor {
  userId: string;
  email: string;
  role: string;
}

export interface NotesListResult {
  data: NoteDto[];
  summary: NotesSummary;
  bookingNote: string | null;
}

/* ------------------------------------------------------------- helpers */

const pad = (n: number) => String(n).padStart(2, '0');

/** "15:02" today, "2026-12-14 15:02" otherwise — always the business zone. */
export function formatNoteTime(at: Date, now: Date = new Date()): string {
  const p = zonedParts(at);
  const hm = `${pad(p.hour)}:${pad(p.minute)}`;
  const day = businessDate(at);
  return day === businessDate(now) ? hm : `${day} ${hm}`;
}

const actorRef = (a: Actor) => ({ id: a.userId, role: a.role });

const orderNotFound = () => AppError.notFound('Consignment not found');
const noteNotFound = () => AppError.notFound('Note not found');

function cancellationOnFile(c: NoteRow, now: Date): AppError {
  return new AppError(
    409,
    'CANCELLATION_ON_FILE',
    `A cancellation is already on file (${formatNoteTime(c.createdAt, now)}, ${c.authorName}). ` +
      'Reinstate it before recording another.',
    { cancellation: toCancellationDto(c) },
  );
}

/** Who is acting, as they will be signed on the row. */
async function signerOf(actor: Actor): Promise<{ userId: string; name: string; role: string }> {
  const author = await repo.findAuthor(actor.userId);
  return {
    userId: actor.userId,
    name: author?.name ?? actor.email,
    role: author?.role ?? actor.role,
  };
}

async function loadNote(consignmentId: string, noteId: string): Promise<NoteRow> {
  const note = await repo.findNote(consignmentId, noteId);
  if (!note) throw noteNotFound();
  return note;
}

const retractedConflict = (n: NoteRow, now: Date) =>
  AppError.conflict(
    `This note was retracted by ${n.retractedByName ?? 'someone'} at ` +
      `${formatNoteTime(n.retractedAt as Date, now)}.`,
  );

/* ---------------------------------------------------------------- list */

export async function listNotes(
  consignmentId: string,
  filter: NotesFilter,
  actor: Actor,
): Promise<NotesListResult> {
  const order = await repo.findOrderForNote(consignmentId);
  if (!order) throw orderNotFound();

  const rows = await repo.listForOrder(consignmentId, NOTES_LIST_LIMIT);
  let summary = summarise(rows);

  // The list is capped; past the cap the totals come from the database so the
  // summary still covers every note, not just the newest page.
  if (rows.length >= NOTES_LIST_LIMIT) {
    const [counts, standing] = await Promise.all([
      repo.countForOrder(consignmentId),
      repo.findStandingCancellation(consignmentId),
    ]);
    summary = {
      total: counts.total,
      openActions: counts.openActions,
      cancellation: standing ? toCancellationDto(standing) : null,
    };
  }

  const matching = await newestMatching(consignmentId, filter, rows);

  const now = new Date();
  const me = actorRef(actor);
  return {
    data: matching.map((n) => toNoteDto(n, me, now)),
    summary,
    bookingNote: order.generalNote ?? null,
  };
}

type ListedNote = Awaited<ReturnType<typeof repo.listForOrder>>[number];

/**
 * The newest notes matching the filter, at most NOTES_LIST_LIMIT — filtered
 * first, then capped. Filtering only the newest page would hide an old open
 * action or cancellation that the summary still counts, leaving it out of
 * reach. The repository pages by recency alone, so a filtered view whose first
 * page was full widens the window until it holds a full page of matches or
 * every note of the order. Past the cap only; a normal order never re-reads.
 */
async function newestMatching(
  consignmentId: string,
  filter: NotesFilter,
  firstPage: ListedNote[],
): Promise<ListedNote[]> {
  let rows = firstPage;
  let take = NOTES_LIST_LIMIT;
  for (;;) {
    const hits = rows.filter((n) => matchesFilter(n, filter));
    if (hits.length >= NOTES_LIST_LIMIT || rows.length < take) {
      return hits.slice(0, NOTES_LIST_LIMIT);
    }
    take *= 4;
    rows = await repo.listForOrder(consignmentId, take);
  }
}

/* ------------------------------------------------ the order's own status */

/** The reason kept on the status change; a cancellation's text may be longer. */
const STATUS_REASON_MAX = 500;

type Signer = Awaited<ReturnType<typeof signerOf>>;
type Db = Parameters<typeof repo.createNote>[1];

/** One status change made by the Ops Log, with the note written inside it. */
async function moveOrder(
  move: Pick<OverrideTxInput, 'id' | 'target' | 'reason' | 'within'>,
  actor: Actor,
  signer: Signer,
): Promise<void> {
  const result = await overrideStatusTx({
    ...move,
    actorId: actor.userId,
    actorEmail: actor.email,
    actorName: signer.name,
  });
  await applyOverrideEffects([result]);
}

/**
 * Closes a cancellation note with `close` and, when the order is Cancelled,
 * reopens it in the same transaction: Picked Up if the parcel had been
 * collected, since the driver still holds it, otherwise back to Unassigned.
 *
 * An order that is not Cancelled (failed since, or a note from before
 * cancelling changed the status) only has its note closed. Returns how many
 * notes were closed; 0 means someone else was first, and then nothing moved.
 */
async function liftCancellation(
  consignmentId: string,
  reason: string,
  actor: Actor,
  signer: Signer,
  close: (db?: Db) => Promise<number>,
): Promise<number> {
  const order = await repo.findOrderForReopen(consignmentId);
  if (!order) throw orderNotFound();
  if (order.status !== 'CANCELLED') return close();

  const collected = order.pickedUpAt !== null || order.hasPickupProof;
  const target = collected && order.driverId !== null ? 'PICKED_UP' : 'UNASSIGNED';

  // Thrown to roll the move back, then answered by the caller as a lost race.
  const lostRace = AppError.conflict('This cancellation no longer stands.');
  try {
    await moveOrder(
      {
        id: consignmentId,
        target,
        reason,
        within: async (tx, locked) => {
          if ((await close(tx)) === 0) throw lostRace;
          // The target was chosen from a read taken before the lock. Moving an
          // order that has changed since could pull live work back.
          if (
            locked.status !== 'CANCELLED' ||
            locked.driverId !== order.driverId ||
            (locked.pickedUpAt === null) !== (order.pickedUpAt === null)
          ) {
            throw AppError.conflict('This order was changed at the same moment. Please try again.');
          }
        },
      },
      actor,
      signer,
    );
  } catch (err) {
    if (err === lostRace) return 0;
    throw err;
  }
  return 1;
}

/* ----------------------------------------------------------------- add */

const orderDelivered = () =>
  new AppError(
    409,
    'ORDER_DELIVERED',
    'This order has already been delivered, so a cancellation can no longer be recorded. ' +
      'Add a customer note instead.',
  );

export async function addNote(
  consignmentId: string,
  input: CreateNoteInput,
  actor: Actor,
): Promise<{ data: NoteDto }> {
  const order = await repo.findOrderForNote(consignmentId);
  if (!order) throw orderNotFound();

  const now = new Date();
  const kind = input.kind;

  if (kind === 'CANCELLATION') {
    if (order.status === 'DELIVERED') throw orderDelivered();
    const standing = await repo.findStandingCancellation(consignmentId);
    if (standing) throw cancellationOnFile(standing, now);
  }

  const signer = await signerOf(actor);
  if (signer.role !== 'operator' && signer.role !== 'admin') {
    throw AppError.forbidden('Only operators and admins can write to the Ops Log');
  }

  type AtWrite = Pick<repo.OrderForNote, 'status' | 'driverId' | 'driverName'>;
  const noteAt = (at: AtWrite) => ({
    consignmentId,
    kind,
    body: input.body,
    contactName: input.contactName ?? null,
    contactChannel: input.contactChannel ?? null,
    statusAtWrite: at.status,
    driverIdAtWrite: at.driverId,
    driverNameAtWrite: at.driverId !== null ? at.driverName : null,
    needsAction: needsActionFor(kind, at.driverId !== null, input.needsAction),
    authorUserId: signer.userId,
    authorName: signer.name,
    authorRole: signer.role,
  });

  if (kind !== 'CANCELLATION') {
    const created = await repo.createNote(noteAt(order));
    return { data: toNoteDto(created, actorRef(actor), now) };
  }

  const written: NoteRow[] = [];
  try {
    await moveOrder(
      {
        id: consignmentId,
        target: 'CANCELLED',
        reason: input.body.slice(0, STATUS_REASON_MAX),
        within: async (tx, locked) => {
          if (locked.status === 'DELIVERED') throw orderDelivered();
          const driverName = locked.driverId ? await repo.findDriverName(locked.driverId, tx) : null;
          written.push(await repo.createNote(noteAt({ ...locked, driverName }), tx));
        },
      },
      actor,
      signer,
    );
  } catch (err) {
    // The race the pre-check cannot close: the partial unique index allows one
    // standing cancellation per order.
    if (repo.isUniqueViolation(err)) {
      const standing = await repo.findStandingCancellation(consignmentId);
      if (standing) throw cancellationOnFile(standing, now);
      throw new AppError(409, 'CANCELLATION_ON_FILE', 'A cancellation is already on file for this order.');
    }
    throw err;
  }

  return { data: toNoteDto(written[0] as NoteRow, actorRef(actor), now) };
}

/* ------------------------------------------------------------- resolve */

export async function resolveNote(
  consignmentId: string,
  noteId: string,
  resolution: string,
  actor: Actor,
): Promise<{ data: NoteDto }> {
  const now = new Date();
  const explain = (n: NoteRow): AppError => {
    if (n.retractedAt) return retractedConflict(n, now);
    if (n.resolvedAt) {
      return AppError.conflict(
        `Already done by ${n.resolvedByName ?? 'someone'} at ${formatNoteTime(n.resolvedAt, now)}`,
      );
    }
    return AppError.conflict('This note is not an open action.');
  };

  const note = await loadNote(consignmentId, noteId);
  if (!note.needsAction || note.resolvedAt || note.retractedAt) throw explain(note);

  const signer = await signerOf(actor);
  const count = await repo.resolveNote(consignmentId, noteId, signer, resolution, now);
  const after = await loadNote(consignmentId, noteId);
  if (count === 0) throw explain(after);

  return { data: toNoteDto(after, actorRef(actor), new Date()) };
}

/* ------------------------------------------------------------ withdraw */

export async function withdrawNote(
  consignmentId: string,
  noteId: string,
  reason: string,
  actor: Actor,
): Promise<{ data: NoteDto }> {
  const now = new Date();
  const explain = (n: NoteRow): AppError => {
    if (n.kind !== 'CANCELLATION') return AppError.conflict('Only a cancellation can be reinstated.');
    if (n.retractedAt) return retractedConflict(n, now);
    if (n.withdrawnAt) {
      return AppError.conflict(
        `Already reinstated by ${n.withdrawnByName ?? 'someone'} at ${formatNoteTime(n.withdrawnAt, now)}`,
      );
    }
    return AppError.conflict('This cancellation no longer stands.');
  };

  const note = await loadNote(consignmentId, noteId);
  if (note.kind !== 'CANCELLATION' || note.withdrawnAt || note.retractedAt) throw explain(note);

  const signer = await signerOf(actor);
  const count = await liftCancellation(consignmentId, reason, actor, signer, (db) =>
    repo.withdrawNote(consignmentId, noteId, signer, reason, now, db),
  );
  const after = await loadNote(consignmentId, noteId);
  if (count === 0) throw explain(after);

  return { data: toNoteDto(after, actorRef(actor), new Date()) };
}

/* ------------------------------------------------------------- retract */

export async function retractNote(
  consignmentId: string,
  noteId: string,
  reason: string,
  actor: Actor,
): Promise<{ data: NoteDto }> {
  const now = new Date();

  const note = await loadNote(consignmentId, noteId);
  if (note.retractedAt) {
    throw AppError.conflict(
      `Already retracted by ${note.retractedByName ?? 'someone'} at ${formatNoteTime(note.retractedAt, now)}`,
    );
  }

  if (!mayRetract(note, actorRef(actor), now)) {
    const minutes = Math.round(RETRACT_WINDOW_MS / 60_000);
    throw AppError.forbidden(
      note.authorUserId === actor.userId
        ? `A note can only be retracted by its author within ${minutes} minutes of writing it. Ask an admin.`
        : `Only the author (within ${minutes} minutes) or an admin can retract a note.`,
    );
  }

  const signer = await signerOf(actor);
  const retract = (db?: Db) =>
    repo.retractNote(consignmentId, noteId, signer, reason, now, db);
  // Only a cancellation that still stands holds the order: retracting one that
  // was reinstated long ago must not reopen an order cancelled since.
  const count = isStandingCancellation(note)
    ? await liftCancellation(consignmentId, reason, actor, signer, retract)
    : await retract();
  const after = await loadNote(consignmentId, noteId);
  if (count === 0) {
    throw AppError.conflict(
      after.retractedAt
        ? `Already retracted by ${after.retractedByName ?? 'someone'} at ${formatNoteTime(after.retractedAt, now)}`
        : 'This note could not be retracted.',
    );
  }

  return { data: toNoteDto(after, actorRef(actor), new Date()) };
}
