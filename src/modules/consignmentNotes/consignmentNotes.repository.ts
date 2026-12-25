import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { NOTES_LIST_LIMIT } from './consignmentNotes.rules.js';

/*
 * Ops Log — every query. The only file in this module that touches Prisma.
 *
 * consignment_notes is append-only by trigger: the only UPDATE it accepts fills
 * one close-out group (resolved / withdrawn / retracted) from all-null to
 * all-set. Every close-out below is an updateMany carrying the null guards, so
 * two people acting at once produce one winner and a count of 0 for the other.
 *
 * Writes that travel with a status change (a cancellation, and the reinstate or
 * retract that lifts it) take the transaction of that change as `db`.
 */

type Db = Prisma.TransactionClient;

export interface CloseOutBy {
  userId: string;
  name: string;
}

export async function findOrderForNote(id: string) {
  const row = await prisma.consignment.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      driverId: true,
      generalNote: true,
      driver: { select: { name: true } },
    },
  });
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    driverId: row.driverId,
    driverName: row.driver?.name ?? null,
    generalNote: row.generalNote,
  };
}

export type OrderForNote = NonNullable<Awaited<ReturnType<typeof findOrderForNote>>>;

/** What decides where a cancelled order goes when its cancellation is lifted. */
export async function findOrderForReopen(id: string) {
  const row = await prisma.consignment.findUnique({
    where: { id },
    select: {
      status: true,
      driverId: true,
      pickedUpAt: true,
      proofs: { where: { leg: 'PICKUP', supersededAt: null }, select: { id: true }, take: 1 },
    },
  });
  if (!row) return null;
  return {
    status: row.status,
    driverId: row.driverId,
    pickedUpAt: row.pickedUpAt,
    hasPickupProof: row.proofs.length > 0,
  };
}

export async function findDriverName(driverId: string, db: Db = prisma): Promise<string | null> {
  const row = await db.driver.findUnique({ where: { id: driverId }, select: { name: true } });
  return row?.name ?? null;
}

/** The author's display name (falling back to their email) and role, or null. */
export async function findAuthor(userId: string): Promise<{ name: string; role: string } | null> {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true, role: true },
  });
  if (!row) return null;
  const name = row.name?.trim() ? row.name.trim() : row.email;
  return { name, role: row.role };
}

/** An order's notes, newest first. */
export function listForOrder(consignmentId: string, take = NOTES_LIST_LIMIT) {
  return prisma.consignmentNote.findMany({
    where: { consignmentId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take,
  });
}

/** Totals over every note of an order, for when the list was capped. */
export async function countForOrder(consignmentId: string) {
  const [total, openActions] = await Promise.all([
    prisma.consignmentNote.count({ where: { consignmentId, retractedAt: null } }),
    prisma.consignmentNote.count({
      where: { consignmentId, needsAction: true, resolvedAt: null, retractedAt: null },
    }),
  ]);
  return { total, openActions };
}

/** One note, only if it belongs to the order. */
export function findNote(consignmentId: string, noteId: string) {
  return prisma.consignmentNote.findFirst({ where: { id: noteId, consignmentId } });
}

export function findStandingCancellation(consignmentId: string) {
  return prisma.consignmentNote.findFirst({
    where: { consignmentId, kind: 'CANCELLATION', withdrawnAt: null, retractedAt: null },
    orderBy: { createdAt: 'desc' },
  });
}

export function createNote(data: Prisma.ConsignmentNoteUncheckedCreateInput, db: Db = prisma) {
  return db.consignmentNote.create({ data });
}

export async function resolveNote(
  consignmentId: string,
  noteId: string,
  by: CloseOutBy,
  text: string,
  at: Date = new Date(),
): Promise<number> {
  const { count } = await prisma.consignmentNote.updateMany({
    where: { id: noteId, consignmentId, needsAction: true, resolvedAt: null, retractedAt: null },
    data: { resolvedAt: at, resolvedByUserId: by.userId, resolvedByName: by.name, resolution: text },
  });
  return count;
}

export async function withdrawNote(
  consignmentId: string,
  noteId: string,
  by: CloseOutBy,
  text: string,
  at: Date = new Date(),
  db: Db = prisma,
): Promise<number> {
  const { count } = await db.consignmentNote.updateMany({
    where: {
      id: noteId,
      consignmentId,
      kind: 'CANCELLATION',
      withdrawnAt: null,
      retractedAt: null,
    },
    data: {
      withdrawnAt: at,
      withdrawnByUserId: by.userId,
      withdrawnByName: by.name,
      withdrawReason: text,
    },
  });
  return count;
}

export async function retractNote(
  consignmentId: string,
  noteId: string,
  by: CloseOutBy,
  text: string,
  at: Date = new Date(),
  db: Db = prisma,
): Promise<number> {
  const { count } = await db.consignmentNote.updateMany({
    where: { id: noteId, consignmentId, retractedAt: null },
    data: {
      retractedAt: at,
      retractedByUserId: by.userId,
      retractedByName: by.name,
      retractReason: text,
    },
  });
  return count;
}

/* ------------------------------------------------------ unique violation */

/** Postgres SQLSTATE for a unique violation. */
const UNIQUE_VIOLATION = '23505';

/**
 * Whether an error from createNote is a unique violation — in practice the
 * partial index consignment_notes_one_standing_cancellation, the only unique
 * index besides the key. Mirrors errorHandler's exclusion check: through
 * @prisma/adapter-pg it may arrive as P2002, as the adapter's own
 * DriverAdapterError, or as a P2010 wrapping it, with the SQLSTATE on
 * `cause.originalCode`.
 */
export function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;

  const adapterCode = (e: unknown): unknown =>
    typeof e === 'object' && e !== null
      ? (e as { cause?: { originalCode?: unknown } }).cause?.originalCode
      : undefined;

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') return true;
    if (err.code === 'P2010') {
      const meta = err.meta as { driverAdapterError?: unknown } | undefined;
      return adapterCode(meta?.driverAdapterError) === UNIQUE_VIOLATION;
    }
    return false;
  }
  if ((err as { name?: unknown }).name === 'DriverAdapterError') {
    return adapterCode(err) === UNIQUE_VIOLATION;
  }
  return false;
}
