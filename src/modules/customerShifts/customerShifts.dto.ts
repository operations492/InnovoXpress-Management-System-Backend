import type { LiveRow, UpdateRow } from './customerShifts.repository.js';
import { workedSeconds, type ShiftRow } from './customerShifts.rules.js';

/* What the console and the phone are told about a shift. Never a rate or an amount:
   operators and drivers read these. */

const iso = (at: Date | null) => at?.toISOString() ?? null;

const point = (
  lat: number | null,
  lng: number | null,
  accuracyM: number | null,
  fixAt: Date | null,
) => (lat === null || lng === null ? null : { lat, lng, accuracyM, fixAt: iso(fixAt) });

const openIssue = (s: ShiftRow) =>
  s.issueAt && !s.issueResolvedAt
    ? { at: s.issueAt.toISOString(), from: s.issueFrom, text: s.issueText }
    : null;

/** Worked time less the unpaid break: what an invoice starts from. */
const paidSeconds = (s: ShiftRow) => {
  const worked = workedSeconds(s);
  return worked === null ? null : worked - s.breakSeconds;
};

export function toShiftDto(s: ShiftRow | LiveRow) {
  return {
    id: s.id,
    status: s.status,
    origin: s.origin,
    client: { id: s.clientId, name: s.clientName },
    driver: {
      id: s.driverId,
      name: s.driverName,
      mobile: s.driverMobile,
      /** The login, which is what a chat is opened with. */
      userId: s.driverUserId,
      active: s.driverActive,
      onDuty: s.driverOnShift,
    },
    plannedStartAt: iso(s.plannedStartAt),
    expiresAt: iso(s.expiresAt),
    note: s.note,
    requestedAt: s.requestedAt.toISOString(),
    requestedBy: s.requestedByName,
    approvedAt: iso(s.approvedAt),
    approvedBy: s.approvedByName,
    readyAt: iso(s.readyAt),
    startedAt: iso(s.startedAt),
    startTappedAt: iso(s.startTappedAt),
    startedBy: s.startedBy,
    startedByName: s.startedByName,
    startPoint: point(s.startLat, s.startLng, s.startAccuracyM, s.startFixAt),
    endedAt: iso(s.endedAt),
    endTappedAt: iso(s.endTappedAt),
    endedBy: s.endedBy,
    endedByName: s.endedByName,
    endPoint: point(s.endLat, s.endLng, s.endAccuracyM, s.endFixAt),
    breakSeconds: s.breakSeconds,
    workedSeconds: workedSeconds(s),
    paidSeconds: paidSeconds(s),
    correction: s.correctedAt
      ? { at: s.correctedAt.toISOString(), by: s.correctedByName, reason: s.correctReason }
      : null,
    closedAt: iso(s.closedAt),
    closedBy: s.closedByName,
    closeReason: s.closeReason,
    issue: openIssue(s),
    remindedAt: iso(s.remindedAt),
    /** Sent back with a change that was typed while looking at this state. */
    version: s.version,
    onInvoice: s.onInvoice,
    ...('openOrders' in s ? { openOrders: s.openOrders } : {}),
  };
}

export function toDriverShiftDto(s: ShiftRow) {
  return {
    id: s.id,
    status: s.status,
    origin: s.origin,
    client: { id: s.clientId, name: s.clientName },
    plannedStartAt: iso(s.plannedStartAt),
    expiresAt: iso(s.expiresAt),
    note: s.note,
    requestedAt: s.requestedAt.toISOString(),
    requestedBy: s.requestedByName,
    approvedBy: s.approvedByName,
    startedAt: iso(s.startedAt),
    endedAt: iso(s.endedAt),
    breakSeconds: s.breakSeconds,
    paidSeconds: paidSeconds(s),
    correction: s.correctedAt ? { by: s.correctedByName, reason: s.correctReason } : null,
    closedAt: iso(s.closedAt ?? (s.status === 'EXPIRED' ? s.expiresAt : null)),
    closedBy: s.closedByName,
    /** They gave it up themselves. */
    withdrawn: s.status === 'CANCELLED' && s.closedBy === 'DRIVER',
    closeReason: s.closeReason,
    issue: s.issueAt
      ? {
          text: s.issueFrom === 'DRIVER' ? s.issueText : null,
          resolved: s.issueResolvedAt !== null,
          answer: s.issueResolution,
        }
      : null,
  };
}

export function toUpdateDto(u: UpdateRow) {
  return {
    id: u.id,
    shiftId: u.shiftId,
    at: u.at.toISOString(),
    kind: u.kind,
    reason: u.reason,
    client: u.clientName,
    driver: u.driverName,
    startedAt: iso(u.startedAt),
    endedAt: iso(u.endedAt),
    breakSeconds: u.breakSeconds,
  };
}

const MONEY = new Set(['hourlyRate', 'amount']);

const withoutMoney = (value: unknown) =>
  value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => !MONEY.has(key)))
    : null;

export function toEventDto(
  e: {
    id: string;
    at: Date;
    kind: string;
    actorName: string;
    actorRole: string;
    reason: string | null;
    before: unknown;
    after: unknown;
  },
  seesMoney: boolean,
) {
  return {
    id: e.id,
    at: e.at.toISOString(),
    kind: e.kind,
    by: e.actorName,
    role: e.actorRole,
    // Typed by an admin about a price, so it can name one.
    reason: seesMoney || e.kind !== 'BILL_CHANGED' ? e.reason : null,
    before: seesMoney ? (e.before ?? null) : withoutMoney(e.before),
    after: seesMoney ? (e.after ?? null) : withoutMoney(e.after),
  };
}
