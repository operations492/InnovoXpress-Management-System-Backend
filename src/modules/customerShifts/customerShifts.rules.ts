import { AppError } from '../../utils/httpError.js';
import { dayClock } from '../../utils/businessTime.js';
import type { ArrivalFix } from '../../utils/geo.js';
import { tapTime } from '../../utils/lateTap.js';
import { secondsBetween, wholeSecond } from '../../utils/shiftMoney.js';

/*
 * Every rule of a customer shift, and nothing else: no database, no clock of its own.
 * Each function looks at the shift as it is now and says what to write, or why not.
 *
 *   ASKED   --driver accepts--->  READY --start--> RUNNING --end--> ENDED
 *   WAITING --operator approves-^
 *   Closed: DECLINED, REFUSED, CANCELLED, EXPIRED
 */

export type ShiftStatus =
  | 'ASKED'
  | 'WAITING'
  | 'READY'
  | 'RUNNING'
  | 'ENDED'
  | 'DECLINED'
  | 'REFUSED'
  | 'CANCELLED'
  | 'EXPIRED';

export type EventKind =
  | 'ASKED'
  | 'REQUESTED'
  | 'ADDED'
  | 'ACCEPTED'
  | 'DECLINED'
  | 'APPROVED'
  | 'REFUSED'
  | 'WITHDRAWN'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'REMINDED'
  | 'STARTED'
  | 'ENDED'
  | 'CORRECTED'
  | 'REOPENED'
  | 'LATE_TAP'
  | 'REPORTED'
  | 'RESOLVED'
  | 'BILLED'
  | 'BILL_CHANGED'
  | 'UNBILLED';

/** The columns of customer_shifts that a move may write. */
export interface ShiftState {
  status: ShiftStatus;
  expiresAt: Date | null;
  approvedAt: Date | null;
  approvedByUserId: string | null;
  approvedByName: string | null;
  readyAt: Date | null;
  startedAt: Date | null;
  startTappedAt: Date | null;
  startedBy: 'DRIVER' | 'DISPATCH' | null;
  startedByName: string | null;
  startLat: number | null;
  startLng: number | null;
  startAccuracyM: number | null;
  startFixAt: Date | null;
  endedAt: Date | null;
  endTappedAt: Date | null;
  endedBy: 'DRIVER' | 'DISPATCH' | null;
  endedByName: string | null;
  endLat: number | null;
  endLng: number | null;
  endAccuracyM: number | null;
  endFixAt: Date | null;
  breakSeconds: number;
  correctedAt: Date | null;
  correctedByName: string | null;
  correctReason: string | null;
  closedAt: Date | null;
  closedBy: 'DRIVER' | 'DISPATCH' | null;
  closedByName: string | null;
  closeReason: string | null;
  issueAt: Date | null;
  issueFrom: 'DRIVER' | 'SYSTEM' | null;
  issueText: string | null;
  issueResolvedAt: Date | null;
  issueResolvedByName: string | null;
  issueResolution: string | null;
  remindedAt: Date | null;
}

export interface ShiftRow extends ShiftState {
  id: string;
  clientId: string;
  driverId: string;
  origin: 'DISPATCH' | 'DRIVER' | 'MANUAL';
  plannedStartAt: Date | null;
  note: string | null;
  requestedAt: Date;
  requestedByUserId: string;
  requestedByName: string;
  onInvoice: boolean;
  version: number;
  clientName: string;
  driverName: string;
  driverMobile: string | null;
  driverActive: boolean;
  driverOnShift: boolean;
  driverUserId: string | null;
}

export type ShiftPatch = Partial<ShiftState>;

export interface NewEvent {
  kind: EventKind;
  reason?: string | null;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** Who is acting. `name` is their own name, as it will be kept with the shift. */
export interface Who {
  userId: string;
  name: string;
  role: string;
}

/**
 * `done`: written. `alreadyDone`: nothing to do, somebody pressed twice or the phone
 * sent it again. `keptAsHistory`: a tap that no longer fits; the times stay as they are
 * and dispatch is asked to look.
 */
export type Outcome = 'done' | 'alreadyDone' | 'keptAsHistory';

export type Decision =
  | { outcome: Exclude<Outcome, 'alreadyDone'>; patch: ShiftPatch; event: NewEvent }
  | { outcome: 'alreadyDone' };

export interface Point {
  lat: number;
  lng: number;
  accuracyM: number | null;
  recordedAt: Date;
}

/** A start allowed at 9:00 may still be used until 21:00. */
export const PERMISSION_MS = 12 * 60 * 60_000;
/** A late tap this close to what dispatch typed is the same moment; nobody needs to look. */
const SAME_MOMENT_S = 60;
const REMIND_EVERY_MS = 60_000;
/** A typed time a little ahead of the server is a fast clock, not a mistake. */
const CLOCK_SLACK_MS = 60_000;

const PERMITTING: readonly ShiftStatus[] = ['ASKED', 'WAITING', 'READY'];

export const isOpenShift = (status: ShiftStatus): boolean =>
  status === 'RUNNING' || PERMITTING.includes(status);

export const isExpired = (s: Pick<ShiftRow, 'status' | 'expiresAt'>, now: Date): boolean =>
  PERMITTING.includes(s.status) && s.expiresAt !== null && s.expiresAt < now;

export const expiryOf = (from: Date, planned: Date | null): Date =>
  new Date(Math.max(from.getTime(), planned?.getTime() ?? 0) + PERMISSION_MS);

/** Seconds worked, or null while it has not ended. Breaks are not taken off here. */
export const workedSeconds = (s: Pick<ShiftRow, 'startedAt' | 'endedAt'>): number | null =>
  s.startedAt && s.endedAt ? secondsBetween(s.startedAt, s.endedAt) : null;

// -------------------------------------------------------------------- words

/** What somebody who came second is told: who did what, and when. */
export function describe(s: ShiftRow): string {
  const by = (name: string | null, at: Date | null) =>
    `${name ? ` by ${name}` : ''}${at ? ` at ${dayClock(at)}` : ''}`;
  switch (s.status) {
    case 'ASKED':
      return `${s.driverName} was asked${by(s.requestedByName, s.requestedAt)} and has not answered yet.`;
    case 'WAITING':
      return `${s.driverName} is waiting for an operator to approve this shift.`;
    case 'READY':
      return s.origin === 'DRIVER'
        ? `This shift was already approved${by(s.approvedByName, s.approvedAt)}.`
        : `${s.driverName} already accepted this shift${by(null, s.readyAt)}.`;
    case 'RUNNING':
      return `This shift is already running. It was started${by(s.startedByName, s.startedAt)}.`;
    case 'ENDED':
      return `This shift has already ended. It was ended${by(s.endedByName, s.endedAt)}.`;
    case 'DECLINED':
      return `${s.driverName} declined this shift${by(null, s.closedAt)}.`;
    case 'REFUSED':
      return `This shift was already refused${by(s.closedByName, s.closedAt)}.`;
    case 'CANCELLED':
      return `This shift was cancelled${by(s.closedByName, s.closedAt)}.`;
    case 'EXPIRED':
      return `This shift expired${by(null, s.expiresAt)}, because it was not started in time.`;
  }
}

const changed = (s: ShiftRow) => new AppError(409, 'SHIFT_CHANGED', describe(s));

/** What an operator typed was about the shift as they saw it, and it is another one by now. */
export function expectVersion(s: ShiftRow, seen: number | undefined) {
  if (seen !== undefined && seen !== s.version) {
    throw new AppError(
      409,
      'SHIFT_CHANGED',
      'This shift was changed while your window was open. Close it, look at the shift and try again.',
    );
  }
}

export const driverInactive = (name: string) =>
  new AppError(409, 'DRIVER_INACTIVE', `${name} is deactivated and cannot be given a shift.`);

const onInvoice = () =>
  new AppError(
    409,
    'SHIFT_ON_INVOICE',
    'This shift is on an invoice. An admin can change the billed hours there, or take it off first.',
  );

/** The shift must still be waiting for this answer. */
function expect(s: ShiftRow, now: Date, ...wanted: ShiftStatus[]) {
  if (isExpired(s, now)) throw changed({ ...s, status: 'EXPIRED' });
  if (!wanted.includes(s.status)) throw changed(s);
}

const times = (s: Pick<ShiftRow, 'startedAt' | 'endedAt' | 'breakSeconds'>) => ({
  startedAt: s.startedAt?.toISOString() ?? null,
  endedAt: s.endedAt?.toISOString() ?? null,
  breakSeconds: s.breakSeconds,
});

const done = (patch: ShiftPatch, event: NewEvent): Decision => ({ outcome: 'done', patch, event });

const closed = (
  status: ShiftStatus,
  who: Who,
  now: Date,
  kind: EventKind,
  reason: string | null,
): Decision =>
  done(
    {
      status,
      closedAt: now,
      closedBy: who.role === 'driver' ? 'DRIVER' : 'DISPATCH',
      closedByName: who.name,
      closeReason: reason,
    },
    { kind, reason },
  );

// ------------------------------------------------------------------- places

export const startPoint = (p: Point): ShiftPatch => ({
  startLat: p.lat,
  startLng: p.lng,
  startAccuracyM: p.accuracyM,
  startFixAt: p.recordedAt,
});

export const endPoint = (p: Point): ShiftPatch => ({
  endLat: p.lat,
  endLng: p.lng,
  endAccuracyM: p.accuracyM,
  endFixAt: p.recordedAt,
});

/**
 * Where the driver was at `at`: what the phone sent with the tap, else its last live
 * position if that is from about the same moment. Otherwise nothing, never a guess.
 */
export function pointAt(input: {
  at: Date;
  now: Date;
  fix: ArrivalFix | null;
  live: Point | null;
  liveSeconds: number;
}): Point | null {
  const { at, now, fix, live, liveSeconds } = input;
  if (fix) return { ...fix, recordedAt: fix.recordedAt > now ? now : fix.recordedAt };
  if (!live) return null;
  return Math.abs(live.recordedAt.getTime() - at.getTime()) <= liveSeconds * 1000 ? live : null;
}

// ------------------------------------------------------------------ answers

export function accept(s: ShiftRow, now: Date): Decision {
  if (s.status === 'READY' || s.status === 'RUNNING') return { outcome: 'alreadyDone' };
  expect(s, now, 'ASKED');
  if (!s.driverActive) throw driverInactive(s.driverName);
  return done(
    { status: 'READY', readyAt: now, expiresAt: expiryOf(now, s.plannedStartAt) },
    { kind: 'ACCEPTED' },
  );
}

export function decline(s: ShiftRow, who: Who, now: Date, reason: string | null): Decision {
  if (s.status === 'DECLINED') return { outcome: 'alreadyDone' };
  expect(s, now, 'ASKED');
  return closed('DECLINED', who, now, 'DECLINED', reason);
}

/** The driver no longer wants the shift they asked for, or cannot come after all. */
export function withdraw(s: ShiftRow, who: Who, now: Date, reason: string | null): Decision {
  if (s.status === 'CANCELLED') return { outcome: 'alreadyDone' };
  expect(s, now, 'WAITING', 'READY');
  return closed('CANCELLED', who, now, 'WITHDRAWN', reason);
}

export function approve(s: ShiftRow, who: Who, now: Date): Decision {
  if (s.status === 'READY' && s.approvedByUserId === who.userId) return { outcome: 'alreadyDone' };
  expect(s, now, 'WAITING');
  if (!s.driverActive) throw driverInactive(s.driverName);
  return done(
    {
      status: 'READY',
      approvedAt: now,
      approvedByUserId: who.userId,
      approvedByName: who.name,
      readyAt: now,
      expiresAt: expiryOf(now, s.plannedStartAt),
    },
    { kind: 'APPROVED' },
  );
}

export function refuse(s: ShiftRow, who: Who, now: Date, reason: string): Decision {
  expect(s, now, 'WAITING');
  return closed('REFUSED', who, now, 'REFUSED', reason);
}

/** Works on a finished shift too: "this was started by mistake" must never be billed. */
export function cancel(s: ShiftRow, who: Who, now: Date, reason: string | null): Decision {
  if (s.onInvoice) throw onInvoice();
  expect(s, now, 'ASKED', 'WAITING', 'READY', 'RUNNING', 'ENDED');
  if (s.startedAt && !reason) {
    throw AppError.badRequest('Say why a shift that was worked is being cancelled');
  }
  const decision = closed('CANCELLED', who, now, 'CANCELLED', reason);
  return s.startedAt && decision.outcome !== 'alreadyDone'
    ? { ...decision, event: { ...decision.event, before: times(s) } }
    : decision;
}

export function remind(s: ShiftRow, now: Date): Decision {
  expect(s, now, 'ASKED', 'READY');
  if (s.remindedAt && now.getTime() - s.remindedAt.getTime() < REMIND_EVERY_MS) {
    throw new AppError(409, 'JUST_REMINDED', `${s.driverName} was reminded a moment ago.`);
  }
  return done({ remindedAt: now }, { kind: 'REMINDED' });
}

// ------------------------------------------------------- the driver's taps

export interface TapInput {
  occurredAt: Date | null;
  point: Point | null;
  now: Date;
}

const hasOpenIssue = (s: ShiftRow) => s.issueAt !== null && s.issueResolvedAt === null;

/**
 * Puts a problem in front of dispatch, after any that is still open. One the driver
 * reported stays his, so he still gets the answer.
 */
function raise(s: ShiftRow, from: 'DRIVER' | 'SYSTEM', text: string, now: Date): ShiftPatch {
  const open = hasOpenIssue(s);
  const whole = open && s.issueText ? `${s.issueText}\n${text}` : text;
  return {
    issueAt: now,
    issueFrom: open && s.issueFrom === 'DRIVER' ? 'DRIVER' : from,
    issueText: whole.slice(-2000),
    issueResolvedAt: null,
    issueResolvedByName: null,
    issueResolution: null,
  };
}

const twoTimes = (which: 'Start' | 'End', tapped: Date, used: Date) =>
  `The phone says ${which} was pressed at ${dayClock(tapped)}. The time used is ${dayClock(used)}.`;

function lateTap(
  s: ShiftRow,
  which: 'Start' | 'End',
  at: Date,
  point: Point | null,
  now: Date,
): Decision {
  const used = which === 'Start' ? s.startedAt : s.endedAt;
  const off = used ? Math.abs(secondsBetween(used, at)) : null;
  const placed = which === 'Start' ? s.startLat !== null : s.endLat !== null;
  const text = used
    ? twoTimes(which, at, used)
    : `The phone says ${which} was pressed at ${dayClock(at)}, but that could not be used any more.`;
  return {
    outcome: 'keptAsHistory',
    patch: {
      ...(which === 'Start' ? { startTappedAt: at } : { endTappedAt: at }),
      ...(point && !placed ? (which === 'Start' ? startPoint(point) : endPoint(point)) : {}),
      ...(off === null || off >= SAME_MOMENT_S ? raise(s, 'SYSTEM', text, now) : {}),
    },
    event: { kind: 'LATE_TAP', after: { which, tappedAt: at.toISOString() } },
  };
}

const startTime = (s: ShiftRow, { occurredAt, now }: TapInput): Date =>
  wholeSecond(tapTime({ occurredAt: occurredAt ?? now, now, after: s.readyAt }));

/** For a late Start whose time is taken by another shift: nothing is lost, and it is looked at. */
export const keepStart = (s: ShiftRow, _who: Who, tap: TapInput): Decision =>
  s.startTappedAt
    ? { outcome: 'alreadyDone' }
    : lateTap(s, 'Start', startTime(s, tap), tap.point, tap.now);

export function startByDriver(s: ShiftRow, who: Who, tap: TapInput): Decision {
  const { now, point } = tap;
  const raw = wholeSecond(tap.occurredAt ?? now);
  // A kept tap did not start it, so a new one still may; the same one again may not.
  if (s.startTappedAt && (s.status !== 'READY' || raw <= s.startTappedAt)) {
    return { outcome: 'alreadyDone' };
  }
  if (!s.readyAt && !s.startedAt) {
    if (s.status === 'WAITING') {
      throw new AppError(409, 'NOT_APPROVED', 'Dispatch has not approved this shift yet.');
    }
    if (s.status === 'ASKED') {
      throw new AppError(409, 'NOT_APPROVED', 'Accept the shift before starting it.');
    }
    throw changed(s);
  }

  const at = startTime(s, tap);
  const inTime = s.expiresAt === null || at <= s.expiresAt;
  // A tap made in time may arrive after the permission ran out: no signal since.
  const may = s.status === 'READY' || s.status === 'EXPIRED';
  if (!may || !inTime) {
    if (may && tap.occurredAt === null) throw changed({ ...s, status: 'EXPIRED' });
    return lateTap(s, 'Start', at, point, now);
  }
  if (!s.driverActive) {
    // Pressed earlier, without signal: those hours may have been worked, so dispatch hears of them.
    if (secondsBetween(at, now) >= SAME_MOMENT_S) return lateTap(s, 'Start', at, point, now);
    throw driverInactive(s.driverName);
  }

  return done(
    {
      status: 'RUNNING',
      startedAt: at,
      startTappedAt: at,
      startedBy: 'DRIVER',
      startedByName: who.name,
      closedAt: null,
      ...(point ? startPoint(point) : {}),
    },
    { kind: 'STARTED', after: { startedAt: at.toISOString() } },
  );
}

export function endByDriver(s: ShiftRow, who: Who, tap: TapInput): Decision {
  const { now, point } = tap;
  const sent = tap.occurredAt ?? now;
  const raw = wholeSecond(sent > now ? now : sent);
  // Also after a reopening: the same old End, sent again, must not end it twice.
  if (s.endTappedAt && raw <= s.endTappedAt) return { outcome: 'alreadyDone' };
  if (s.status === 'RUNNING' && s.startedAt) {
    // Before the start only when dispatch typed a start later than the real End.
    const at = raw < s.startedAt ? s.startedAt : raw;
    return done(
      {
        status: 'ENDED',
        endedAt: at,
        endTappedAt: raw,
        endedBy: 'DRIVER',
        endedByName: who.name,
        breakSeconds: Math.min(s.breakSeconds, secondsBetween(s.startedAt, at)),
        ...(point ? endPoint(point) : {}),
        ...(secondsBetween(raw, at) >= SAME_MOMENT_S
          ? raise(s, 'SYSTEM', twoTimes('End', raw, at), now)
          : {}),
      },
      { kind: 'ENDED', after: { endedAt: at.toISOString() } },
    );
  }
  if (PERMITTING.includes(s.status) && !s.startTappedAt) {
    throw new AppError(409, 'NOT_STARTED', 'This shift has not been started.');
  }
  // Ended by hand, an earlier tap can be from before a reopening: this one is still news.
  if (s.status === 'ENDED' && s.endedBy === 'DRIVER') return { outcome: 'alreadyDone' };
  return lateTap(s, 'End', raw, point, now);
}

export function report(s: ShiftRow, now: Date, text: string): Decision {
  // The phone did not get the answer and the driver pressed Send again.
  if (hasOpenIssue(s) && s.issueFrom === 'DRIVER' && s.issueText?.endsWith(text)) {
    return { outcome: 'alreadyDone' };
  }
  return done(raise(s, 'DRIVER', text, now), { kind: 'REPORTED', reason: text });
}

// ------------------------------------------------------------ by an operator

/** A typed time: not in the future, apart from a clock that runs a little fast. */
export function typedTime(at: Date, now: Date, what: string): Date {
  if (at.getTime() > now.getTime() + CLOCK_SLACK_MS) {
    throw AppError.badRequest(`The ${what} cannot be in the future`);
  }
  return wholeSecond(at > now ? now : at);
}

/** The worked time must hold together: end after start, break inside it. */
export function checkTimes(startedAt: Date, endedAt: Date | null, breakSeconds: number) {
  if (endedAt && endedAt < startedAt) {
    throw AppError.badRequest('The end cannot be before the start');
  }
  if (endedAt && breakSeconds > secondsBetween(startedAt, endedAt)) {
    throw AppError.badRequest('The break cannot be longer than the shift');
  }
}

export function startByHand(
  s: ShiftRow,
  who: Who,
  input: { at: Date; now: Date; reason: string; point: Point | null },
): Decision {
  const { now, reason, point } = input;
  expect(s, now, 'ASKED', 'WAITING', 'READY');
  if (!s.driverActive) throw driverInactive(s.driverName);
  const at = typedTime(input.at, now, 'start');
  return done(
    {
      status: 'RUNNING',
      startedAt: at,
      startedBy: 'DISPATCH',
      startedByName: who.name,
      ...(point ? startPoint(point) : {}),
      // Starting a shift that is still waiting for approval is approving it.
      ...(s.approvedAt
        ? {}
        : { approvedAt: now, approvedByUserId: who.userId, approvedByName: who.name }),
    },
    { kind: 'STARTED', reason, after: { startedAt: at.toISOString() } },
  );
}

export function endByHand(
  s: ShiftRow,
  who: Who,
  input: { at: Date; now: Date; reason: string; breakSeconds?: number; point: Point | null },
): Decision {
  const { now, reason, point } = input;
  expect(s, now, 'RUNNING');
  const at = typedTime(input.at, now, 'end');
  const breakSeconds = input.breakSeconds ?? s.breakSeconds;
  checkTimes(s.startedAt!, at, breakSeconds);
  return done(
    {
      status: 'ENDED',
      endedAt: at,
      endedBy: 'DISPATCH',
      endedByName: who.name,
      breakSeconds,
      ...(point ? endPoint(point) : {}),
    },
    { kind: 'ENDED', reason, after: { endedAt: at.toISOString(), breakSeconds } },
  );
}

export function correct(
  s: ShiftRow,
  who: Who,
  input: { startedAt?: Date; endedAt?: Date; breakSeconds?: number; reason: string; now: Date },
): Decision {
  const { now, reason } = input;
  if (s.onInvoice) throw onInvoice();
  expect(s, now, 'RUNNING', 'ENDED');
  if (input.endedAt && s.status === 'RUNNING') {
    throw AppError.badRequest('This shift is still running. Use End now to set its end');
  }
  const next = {
    startedAt: input.startedAt ? typedTime(input.startedAt, now, 'start') : s.startedAt!,
    endedAt: input.endedAt ? typedTime(input.endedAt, now, 'end') : s.endedAt,
    breakSeconds: input.breakSeconds ?? s.breakSeconds,
  };
  checkTimes(next.startedAt, next.endedAt, next.breakSeconds);
  const before = times(s);
  const after = times(next);
  if (JSON.stringify(before) === JSON.stringify(after)) {
    throw AppError.badRequest('Nothing was changed');
  }
  return done(
    { ...next, correctedAt: now, correctedByName: who.name, correctReason: reason },
    { kind: 'CORRECTED', reason, before, after },
  );
}

/** "He pressed End too early": it runs on from its own start. endTappedAt stays as proof. */
export function reopen(s: ShiftRow, now: Date, reason: string): Decision {
  if (s.onInvoice) throw onInvoice();
  expect(s, now, 'ENDED');
  return done(
    {
      status: 'RUNNING',
      endedAt: null,
      endedBy: null,
      endedByName: null,
      endLat: null,
      endLng: null,
      endAccuracyM: null,
      endFixAt: null,
    },
    { kind: 'REOPENED', reason, before: times(s) },
  );
}

export function resolveIssue(s: ShiftRow, who: Who, now: Date, resolution: string | null): Decision {
  if (!hasOpenIssue(s)) return { outcome: 'alreadyDone' };
  return done(
    { issueResolvedAt: now, issueResolvedByName: who.name, issueResolution: resolution },
    { kind: 'RESOLVED', reason: resolution, before: { issue: s.issueText } },
  );
}
