/*
 * Ops Log — the pure rules. No Prisma, no config, no env: everything here is a
 * function of the rows it is given and the clock it is told, so it can be
 * unit-tested on its own.
 *
 *   standing cancellation = CANCELLATION, not withdrawn, not retracted
 *   open action           = needsAction, not resolved, not retracted
 *
 * A retracted note stays in the list (the console strikes it through) but never
 * counts towards a total, an open action or the cancellation state.
 */

import type { NotesFilter } from '../../schemas/consignmentNote.schema.js';

/** An author may retract their own note for this long after writing it. */
export const RETRACT_WINDOW_MS = 15 * 60 * 1000;

/** The most notes one GET returns. */
export const NOTES_LIST_LIMIT = 300;

/** The columns of consignment_notes the rules read. */
export interface NoteRow {
  id: string;
  consignmentId: string;
  kind: string;
  body: string;
  contactName: string | null;
  contactChannel: string | null;
  statusAtWrite: string;
  driverIdAtWrite: string | null;
  driverNameAtWrite: string | null;
  needsAction: boolean;
  authorUserId: string;
  authorName: string;
  authorRole: string;
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedByUserId: string | null;
  resolvedByName: string | null;
  resolution: string | null;
  withdrawnAt: Date | null;
  withdrawnByUserId: string | null;
  withdrawnByName: string | null;
  withdrawReason: string | null;
  retractedAt: Date | null;
  retractedByUserId: string | null;
  retractedByName: string | null;
  retractReason: string | null;
}

export interface NoteActor {
  id: string;
  role: string;
}

export interface NoteCan {
  resolve: boolean;
  withdraw: boolean;
  retract: boolean;
}

export interface NoteDto {
  id: string;
  kind: string;
  body: string;
  contact: { name: string | null; channel: string | null } | null;
  statusAtWrite: string;
  driverAtWrite: { id: string; name: string } | null;
  needsAction: boolean;
  author: { id: string; name: string; role: string };
  createdAt: string;
  resolved: { at: string; byName: string; resolution: string } | null;
  withdrawn: { at: string; byName: string; reason: string } | null;
  retracted: { at: string; byName: string; reason: string } | null;
  can: NoteCan;
}

export interface CancellationDto {
  id: string;
  at: string;
  byName: string;
  statusAtWrite: string;
  contactName: string | null;
  contactChannel: string | null;
  body: string;
}

export interface NotesSummary {
  total: number;
  openActions: number;
  cancellation: CancellationDto | null;
}

type StateOf = Pick<NoteRow, 'kind' | 'needsAction' | 'resolvedAt' | 'withdrawnAt' | 'retractedAt'>;

export function isRetracted(n: Pick<NoteRow, 'retractedAt'>): boolean {
  return n.retractedAt !== null;
}

export function isStandingCancellation(n: StateOf): boolean {
  return n.kind === 'CANCELLATION' && n.withdrawnAt === null && n.retractedAt === null;
}

export function isOpenAction(n: StateOf): boolean {
  return n.needsAction && n.resolvedAt === null && n.retractedAt === null;
}

/**
 * Whether a new note needs follow-up. An exception always does; a cancellation
 * does when a driver is attached (someone has to take them off it). Otherwise
 * it is the author's choice.
 */
export function needsActionFor(kind: string, hasDriver: boolean, requested?: boolean): boolean {
  if (kind === 'EXCEPTION') return true;
  if (kind === 'CANCELLATION' && hasDriver) return true;
  return requested === true;
}

/** Whether the author may still retract their own note at `now`. */
export function withinRetractWindow(n: Pick<NoteRow, 'createdAt'>, now: Date): boolean {
  return now.getTime() - n.createdAt.getTime() <= RETRACT_WINDOW_MS;
}

/** Whether `actor` may retract `n` at `now`, ignoring whether it already is. */
export function mayRetract(
  n: Pick<NoteRow, 'authorUserId' | 'createdAt'>,
  actor: NoteActor,
  now: Date,
): boolean {
  if (actor.role === 'admin') return true;
  return actor.id === n.authorUserId && withinRetractWindow(n, now);
}

export function canFlags(n: NoteRow, actor: NoteActor, now: Date): NoteCan {
  if (isRetracted(n)) return { resolve: false, withdraw: false, retract: false };
  return {
    resolve: isOpenAction(n),
    withdraw: isStandingCancellation(n),
    retract: mayRetract(n, actor, now),
  };
}

const iso = (d: Date) => d.toISOString();

export function toNoteDto(row: NoteRow, actor: NoteActor, now: Date): NoteDto {
  return {
    id: row.id,
    kind: row.kind,
    body: row.body,
    contact:
      row.contactName !== null || row.contactChannel !== null
        ? { name: row.contactName, channel: row.contactChannel }
        : null,
    statusAtWrite: row.statusAtWrite,
    driverAtWrite: row.driverIdAtWrite
      ? { id: row.driverIdAtWrite, name: row.driverNameAtWrite ?? row.driverIdAtWrite }
      : null,
    needsAction: row.needsAction,
    author: { id: row.authorUserId, name: row.authorName, role: row.authorRole },
    createdAt: iso(row.createdAt),
    resolved: row.resolvedAt
      ? { at: iso(row.resolvedAt), byName: row.resolvedByName ?? '', resolution: row.resolution ?? '' }
      : null,
    withdrawn: row.withdrawnAt
      ? { at: iso(row.withdrawnAt), byName: row.withdrawnByName ?? '', reason: row.withdrawReason ?? '' }
      : null,
    retracted: row.retractedAt
      ? { at: iso(row.retractedAt), byName: row.retractedByName ?? '', reason: row.retractReason ?? '' }
      : null,
    can: canFlags(row, actor, now),
  };
}

export function toCancellationDto(row: NoteRow): CancellationDto {
  return {
    id: row.id,
    at: iso(row.createdAt),
    byName: row.authorName,
    statusAtWrite: row.statusAtWrite,
    contactName: row.contactName,
    contactChannel: row.contactChannel,
    body: row.body,
  };
}

/**
 * Totals over every note given (not a filtered view). Rows are expected newest
 * first; the database allows only one standing cancellation per order, but if
 * more were ever passed the newest wins.
 */
export function summarise(rows: readonly NoteRow[]): NotesSummary {
  let total = 0;
  let openActions = 0;
  let cancellation: NoteRow | null = null;
  for (const n of rows) {
    if (isRetracted(n)) continue;
    total += 1;
    if (isOpenAction(n)) openActions += 1;
    if (isStandingCancellation(n) && (cancellation === null || n.createdAt > cancellation.createdAt)) {
      cancellation = n;
    }
  }
  return { total, openActions, cancellation: cancellation ? toCancellationDto(cancellation) : null };
}

/** The console's filter chips. Retracted notes stay in kind filters (struck through). */
export function matchesFilter(n: NoteRow, filter: NotesFilter): boolean {
  switch (filter) {
    case 'open':
      return isOpenAction(n);
    case 'cancellation':
      return n.kind === 'CANCELLATION';
    case 'exception':
      return n.kind === 'EXCEPTION';
    case 'all':
    default:
      return true;
  }
}
