import { AppError } from '../../utils/httpError.js';
import { businessDate, zonedParts } from '../../utils/businessTime.js';
import type { CreateNoteInput, NotesFilter } from '../../schemas/consignmentNote.schema.js';
import * as repo from './consignmentNotes.repository.js';
import {
  NOTES_LIST_LIMIT,
  RETRACT_WINDOW_MS,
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
 * Never changes an order's status. The one kind with teeth is CANCELLATION:
 * while it stands, assignment refuses the order (consignments.service) and the
 * alerts sweep ignores it. That gate lives in those modules; this one only
 * records, closes out and reports.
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

/* ----------------------------------------------------------------- add */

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
    if (order.status === 'DELIVERED') {
      throw new AppError(
        409,
        'ORDER_DELIVERED',
        'This order has already been delivered, so a cancellation can no longer be recorded. ' +
          'Add a customer note instead.',
      );
    }
    const standing = await repo.findStandingCancellation(consignmentId);
    if (standing) throw cancellationOnFile(standing, now);
  }

  const signer = await signerOf(actor);
  if (signer.role !== 'operator' && signer.role !== 'admin') {
    throw AppError.forbidden('Only operators and admins can write to the Ops Log');
  }

  const hasDriver = order.driverId !== null;

  let created: NoteRow;
  try {
    created = await repo.createNote({
      consignmentId,
      kind,
      body: input.body,
      contactName: input.contactName ?? null,
      contactChannel: input.contactChannel ?? null,
      statusAtWrite: order.status,
      driverIdAtWrite: order.driverId,
      driverNameAtWrite: hasDriver ? order.driverName : null,
      needsAction: needsActionFor(kind, hasDriver, input.needsAction),
      authorUserId: signer.userId,
      authorName: signer.name,
      authorRole: signer.role,
    });
  } catch (err) {
    // The race the pre-check cannot close: the partial unique index allows one
    // standing cancellation per order.
    if (kind === 'CANCELLATION' && repo.isUniqueViolation(err)) {
      const standing = await repo.findStandingCancellation(consignmentId);
      if (standing) throw cancellationOnFile(standing, now);
      throw new AppError(409, 'CANCELLATION_ON_FILE', 'A cancellation is already on file for this order.');
    }
    throw err;
  }

  return { data: toNoteDto(created, actorRef(actor), now) };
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
  const count = await repo.withdrawNote(consignmentId, noteId, signer, reason, now);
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
  const count = await repo.retractNote(consignmentId, noteId, signer, reason, now);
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
