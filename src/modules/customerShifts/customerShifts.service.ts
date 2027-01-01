import { env } from '../../config/env.js';
import type {
  AddShiftInput,
  AskShiftInput,
  CorrectShiftInput,
  EndShiftInput,
  ResolveIssueInput,
  ShiftHistoryQuery,
  ShiftTapInput,
} from '../../schemas/customerShift.schema.js';
import { endOfBusinessDay, startOfBusinessDay } from '../../utils/businessTime.js';
import { AppError } from '../../utils/httpError.js';
import { shareRun } from '../../utils/shareRun.js';
import { toDriverShiftDto, toEventDto, toShiftDto, toUpdateDto } from './customerShifts.dto.js';
import { tellDriver, type ShiftNews } from './customerShifts.notify.js';
import * as repo from './customerShifts.repository.js';
import * as rules from './customerShifts.rules.js';
import type { Decision, NewEvent, Outcome, ShiftRow, Who } from './customerShifts.rules.js';

/*
 * Customer shifts. The rules are in customerShifts.rules.ts; this file reads, asks the
 * rules, writes, and tells people. README §4.21.
 */

export interface Actor {
  userId: string;
  email: string;
  role: string;
  driverId: string | null;
}

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** How long a pop-up about something a driver did can still appear. */
const UPDATES_MS = 15 * 60_000;
/** Shifts the phone still lists after they are over. */
const MINE_MS = 14 * DAY;
const PLAN_AHEAD_MS = 14 * DAY;
const MAX_TRIES = 5;

const notFound = () => AppError.notFound('Shift not found');
/** One answer for "not yours" and "no such shift", so a driver cannot try ids. */
const notYours = () => AppError.forbidden('This shift is not yours');

const nameOf = async (actor: Actor) => (await repo.findActorName(actor.userId)) ?? actor.email;

const whoIs = (actor: Actor, name: string): Who => ({ userId: actor.userId, name, role: actor.role });

/** Turns what the database refused into something a person can act on. */
async function saving<T>(driver: string, write: () => Promise<T>): Promise<T> {
  try {
    // Two overlapping shifts saved at the same instant can wait for each other, until Postgres
    // gives up one of them. The other is saved by then, so the second try gets a clear answer.
    return await write().catch((err: unknown) => {
      if (repo.isDeadlock(err)) return write();
      throw err;
    });
  } catch (err) {
    if (repo.isOverlapViolation(err)) {
      throw new AppError(
        409,
        'SHIFT_OVERLAP',
        `These hours overlap another shift of ${driver}. Correct that one first.`,
      );
    }
    if (repo.isOpenShiftViolation(err)) {
      throw new AppError(409, 'OPEN_SHIFT', `${driver} already has an open shift.`);
    }
    throw err;
  }
}

/**
 * Reads the shift, lets a rule decide, and saves that decision if nobody changed the shift
 * meanwhile. If somebody did, the rule decides again on the new state: it then either still
 * fits or says who was first.
 */
async function move(
  id: string,
  actor: Actor,
  decide: (shift: ShiftRow, who: Who, now: Date) => Decision | Promise<Decision>,
  seen?: number,
): Promise<{ shift: ShiftRow; outcome: Outcome; by: string }> {
  const [found, name] = await Promise.all([repo.findShift(id), nameOf(actor)]);
  const who = whoIs(actor, name);
  let shift = found;
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    if (actor.role === 'driver') {
      if (!shift || shift.driverId !== actor.driverId) throw notYours();
    } else if (!shift) {
      throw notFound();
    }
    const current = shift;
    const now = new Date();
    const decision = await decide(current, who, now);
    if (decision.outcome === 'alreadyDone') return { shift: current, outcome: 'alreadyDone', by: name };
    rules.expectVersion(current, seen);
    const saved = await saving(current.driverName, () =>
      repo.saveMove(current, decision.patch, decision.event, who, now),
    );
    if (saved) return { shift: saved, outcome: decision.outcome, by: name };
    shift = await repo.findShift(id);
  }
  throw new AppError(409, 'SHIFT_BUSY', 'Somebody else is changing this shift. Try again.');
}

// ------------------------------------------------------------------- reading

/**
 * What every open console shows. Consoles that ask at the same moment (they all do, when a
 * shift changes) share one read; `shareRun` never gives an answer older than the question.
 */
export const live = shareRun(async () => {
  const now = new Date();
  const [rows, updates, toBill] = await Promise.all([
    repo.findLive(now),
    repo.findUpdates(new Date(now.getTime() - UPDATES_MS)),
    repo.countToBill(),
  ]);
  return {
    data: {
      now: now.toISOString(),
      shifts: rows.map(toShiftDto),
      updates: updates.map(toUpdateDto),
      toBill,
    },
  };
});

const cursorOf = (row: { day: Date; id: string }) =>
  Buffer.from(`${row.day.toISOString()}|${row.id}`).toString('base64url');

function readCursor(cursor: string) {
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  const day = new Date(at ?? '');
  if (!id || Number.isNaN(day.getTime())) throw AppError.badRequest('That page no longer exists');
  return { day, id };
}

export async function history(query: ShiftHistoryQuery) {
  const { limit, cursor, billed, from, to, ...filter } = query;
  const rows = await repo.findHistory({
    ...filter,
    ...(billed ? { billed: billed === 'yes' } : {}),
    ...(from ? { from: startOfBusinessDay(from) } : {}),
    ...(to ? { to: endOfBusinessDay(to) } : {}),
    ...(cursor ? { before: readCursor(cursor) } : {}),
    limit: limit + 1,
  });
  const page = rows.slice(0, limit);
  return {
    data: page.map(toShiftDto),
    nextCursor: rows.length > limit ? cursorOf(page[page.length - 1]!) : null,
  };
}

export async function detail(id: string, actor: Actor) {
  const admin = actor.role === 'admin';
  const [shift, events, invoice] = await Promise.all([
    repo.findShift(id),
    repo.findEvents(id),
    admin ? repo.findInvoiceOf(id) : null,
  ]);
  if (!shift) throw notFound();
  return {
    data: {
      ...toShiftDto(shift),
      events: events.map((e) => toEventDto(e, admin)),
      ...(admin ? { invoice } : {}),
    },
  };
}

export const customers = async () => ({ data: await repo.findHourlyCustomers() });

export async function mine(actor: Actor) {
  const now = new Date();
  const [rows, hourly] = await Promise.all([
    repo.findMine(actor.driverId!, new Date(now.getTime() - MINE_MS)),
    repo.findHourlyCustomers(actor.driverId!),
  ]);
  const current = rows.find((s) => rules.isOpenShift(s.status) && !rules.isExpired(s, now));
  return {
    data: {
      now: now.toISOString(),
      customers: hourly,
      current: current ? toDriverShiftDto(current) : null,
      recent: rows
        .filter((s) => s !== current)
        .map((s) => toDriverShiftDto(rules.isExpired(s, now) ? { ...s, status: 'EXPIRED' } : s)),
    },
  };
}

// --------------------------------------------------------------- a new shift

/** Checks that this customer and driver can have a new shift, and closes an unused old one. */
async function opening(
  input: { clientId: string; driverId: string },
  actor: Actor,
  now: Date,
  needs: { login?: boolean; free?: boolean; active?: boolean },
): Promise<{ who: Who; driver: string; openShift: ShiftRow | null }> {
  const o = await repo.findOpening(input.clientId, input.driverId, actor.userId);
  if (!o.clientName) throw AppError.notFound('Customer not found');
  if (!o.driverName) throw AppError.notFound('Driver not found');
  if (!o.clientReady) {
    throw new AppError(
      409,
      'NOT_BY_HOURS',
      `${o.clientName} is not billed by the hour. An admin can switch that on under Finance, Clients.`,
    );
  }
  if (needs.active && !o.driverActive) throw rules.driverInactive(o.driverName);
  if (needs.login && !o.driverHasLogin) {
    throw new AppError(
      409,
      'NO_LOGIN',
      `${o.driverName} has no app login and cannot be asked. Add the shift by hand instead.`,
    );
  }
  let openShift = needs.free && o.openShiftId ? await repo.findShift(o.openShiftId) : null;
  if (openShift && rules.isExpired(openShift, now)) {
    await repo.expireForDriver(input.driverId, now);
    openShift = null;
  }
  return {
    who: whoIs(actor, o.actorName ?? actor.email),
    driver: o.driverName,
    openShift: openShift && rules.isOpenShift(openShift.status) ? openShift : null,
  };
}

const alreadyOpen = (s: ShiftRow) =>
  new AppError(
    409,
    'OPEN_SHIFT',
    `${s.driverName} already has an open ${s.clientName} shift. ${rules.describe(s)}`,
    { shiftId: s.id },
  );

const requestedBy = (who: Who, now: Date) => ({
  requestedAt: now,
  requestedByUserId: who.userId,
  requestedByName: who.name,
});

const approvedBy = (who: Who, now: Date) => ({
  approvedAt: now,
  approvedByUserId: who.userId,
  approvedByName: who.name,
});

/** Way A: an operator asks. Asking is approving, so only the driver's yes is missing. */
export async function ask(input: AskShiftInput, actor: Actor) {
  const now = new Date();
  const planned = input.plannedStartAt ?? null;
  if (planned && rules.expiryOf(new Date(0), planned) < now) {
    throw AppError.badRequest('That start time has passed. Add the shift by hand instead');
  }
  if (planned && planned.getTime() > now.getTime() + PLAN_AHEAD_MS) {
    throw AppError.badRequest('Ask at most 14 days ahead');
  }
  const { who, driver, openShift } = await opening(input, actor, now, {
    active: true,
    login: true,
    free: true,
  });
  if (openShift) throw alreadyOpen(openShift);
  const shift = await saving(driver, () =>
    repo.createShift(
      {
        clientId: input.clientId,
        driverId: input.driverId,
        origin: 'DISPATCH',
        status: 'ASKED',
        plannedStartAt: planned,
        expiresAt: rules.expiryOf(now, planned),
        note: input.note || null,
        ...requestedBy(who, now),
        ...approvedBy(who, now),
      },
      { kind: 'ASKED' },
      who,
      now,
    ),
  );
  tellDriver('asked', shift, who.name);
  return { data: toShiftDto(shift), outcome: 'done' as Outcome };
}

/** Way B: the driver asks, and cannot start until an operator approves. */
export async function request(
  input: { clientId: string; note?: string },
  actor: Actor,
): Promise<{ data: ReturnType<typeof toDriverShiftDto>; outcome: Outcome }> {
  const now = new Date();
  const driverId = actor.driverId!;
  const { who, driver, openShift } = await opening({ ...input, driverId }, actor, now, {
    active: true,
    free: true,
  });
  // Pressed twice, or sent again because the answer got lost.
  if (openShift?.status === 'WAITING' && openShift.clientId === input.clientId) {
    return { data: toDriverShiftDto(openShift), outcome: 'alreadyDone' };
  }
  if (openShift) throw alreadyOpen(openShift);
  try {
    const shift = await saving(driver, () =>
      repo.createShift(
        {
          clientId: input.clientId,
          driverId,
          origin: 'DRIVER',
          status: 'WAITING',
          plannedStartAt: null,
          expiresAt: rules.expiryOf(now, null),
          note: input.note || null,
          ...requestedBy(who, now),
        },
        { kind: 'REQUESTED', reason: input.note || null },
        who,
        now,
      ),
    );
    return { data: toDriverShiftDto(shift), outcome: 'done' };
  } catch (err) {
    // Another shift was made at this very moment, perhaps by the same press: look again.
    if (err instanceof AppError && err.code === 'OPEN_SHIFT') return request(input, actor);
    throw err;
  }
}

const pointNear = async (driverId: string, at: Date, now: Date) =>
  rules.pointAt({
    at,
    now,
    fix: null,
    live: await repo.findLivePoint(driverId),
    liveSeconds: env.POSITION_LIVE_SECONDS,
  });

/** A whole shift by hand, or one that is running now: a dead phone, or no login at all. */
export async function add(input: AddShiftInput, actor: Actor) {
  const now = new Date();
  const startedAt = rules.typedTime(input.startedAt, now, 'start');
  const endedAt = input.endedAt ? rules.typedTime(input.endedAt, now, 'end') : null;
  const breakSeconds = input.breakSeconds ?? 0;
  rules.checkTimes(startedAt, endedAt, breakSeconds);
  const running = endedAt === null;
  const { who, driver, openShift } = await opening(input, actor, now, {
    active: running,
    free: running,
  });
  if (openShift) throw alreadyOpen(openShift);
  const [from, to] = await Promise.all([
    pointNear(input.driverId, startedAt, now),
    endedAt ? pointNear(input.driverId, endedAt, now) : null,
  ]);
  const shift = await saving(driver, () =>
    repo.createShift(
      {
        clientId: input.clientId,
        driverId: input.driverId,
        origin: 'MANUAL',
        status: running ? 'RUNNING' : 'ENDED',
        plannedStartAt: null,
        note: null,
        ...requestedBy(who, now),
        ...approvedBy(who, now),
        startedAt,
        startedBy: 'DISPATCH',
        startedByName: who.name,
        ...(from ? rules.startPoint(from) : {}),
        ...(endedAt
          ? {
              endedAt,
              endedBy: 'DISPATCH' as const,
              endedByName: who.name,
              ...(to ? rules.endPoint(to) : {}),
            }
          : {}),
        breakSeconds,
      },
      {
        kind: 'ADDED',
        reason: input.reason,
        after: {
          startedAt: startedAt.toISOString(),
          endedAt: endedAt?.toISOString() ?? null,
          breakSeconds,
        },
      } satisfies NewEvent,
      who,
      now,
    ),
  );
  if (running) tellDriver('started', shift, who.name);
  return { data: toShiftDto(shift), outcome: 'done' as Outcome };
}

// --------------------------------------------------------- operator actions

async function operatorMove(
  id: string,
  actor: Actor,
  news: ShiftNews | null,
  decide: (shift: ShiftRow, who: Who, now: Date) => Decision | Promise<Decision>,
  seen?: number,
) {
  const { shift, outcome, by } = await move(id, actor, decide, seen);
  if (news && outcome === 'done') tellDriver(news, shift, by);
  return { data: toShiftDto(shift), outcome };
}

export const approve = (id: string, actor: Actor) =>
  operatorMove(id, actor, 'approved', rules.approve);

export const refuse = (id: string, reason: string, actor: Actor) =>
  operatorMove(id, actor, 'refused', (s, who, now) => rules.refuse(s, who, now, reason));

export const cancel = (id: string, reason: string | undefined, actor: Actor) =>
  operatorMove(id, actor, 'cancelled', (s, who, now) => rules.cancel(s, who, now, reason || null));

export const remind = (id: string, actor: Actor) =>
  operatorMove(id, actor, 'reminded', (s, _who, now) => rules.remind(s, now));

export const start = (id: string, input: { at?: Date; reason: string }, actor: Actor) =>
  operatorMove(id, actor, 'started', async (s, who, now) => {
    const at = input.at ?? now;
    const point = await pointNear(s.driverId, at, now);
    return rules.startByHand(s, who, { at, now, reason: input.reason, point });
  });

export const end = (
  id: string,
  { version, ...input }: EndShiftInput,
  actor: Actor,
) =>
  operatorMove(
    id,
    actor,
    'ended',
    async (s, who, now) => {
      const at = input.at ?? now;
      const point = await pointNear(s.driverId, at, now);
      return rules.endByHand(s, who, { ...input, at, now, point });
    },
    version,
  );

export const correct = (id: string, { version, ...input }: CorrectShiftInput, actor: Actor) =>
  operatorMove(
    id,
    actor,
    'corrected',
    (s, who, now) => rules.correct(s, who, { ...input, now }),
    version,
  );

export const reopen = (id: string, reason: string, actor: Actor) =>
  operatorMove(id, actor, 'reopened', (s, _who, now) => rules.reopen(s, now, reason));

export async function resolveIssue(
  id: string,
  { resolution, version }: ResolveIssueInput,
  actor: Actor,
) {
  let fromDriver = false;
  const { shift, outcome, by } = await move(
    id,
    actor,
    (s, who, now) => {
      fromDriver = s.issueFrom === 'DRIVER';
      return rules.resolveIssue(s, who, now, resolution || null);
    },
    version,
  );
  // A problem the system raised was never on the driver's phone.
  if (outcome === 'done' && fromDriver) tellDriver('answered', shift, by);
  return { data: toShiftDto(shift), outcome };
}

// ------------------------------------------------------------ driver actions

async function driverMove(
  id: string,
  actor: Actor,
  decide: (shift: ShiftRow, who: Who, now: Date) => Decision | Promise<Decision>,
) {
  const { shift, outcome } = await move(id, actor, decide);
  return { data: toDriverShiftDto(shift), outcome };
}

export const accept = (id: string, actor: Actor) =>
  driverMove(id, actor, (s, _who, now) => rules.accept(s, now));

export const decline = (id: string, reason: string | undefined, actor: Actor) =>
  driverMove(id, actor, (s, who, now) => rules.decline(s, who, now, reason || null));

export const withdraw = (id: string, reason: string | undefined, actor: Actor) =>
  driverMove(id, actor, (s, who, now) => rules.withdraw(s, who, now, reason || null));

const tapped =
  ({ occurredAt, fix }: ShiftTapInput, rule: typeof rules.startByDriver) =>
  async (s: ShiftRow, who: Who, now: Date) => {
    const point = rules.pointAt({
      at: occurredAt ?? now,
      now,
      fix: fix ? { ...fix, accuracyM: fix.accuracyM ?? null } : null,
      live: fix ? null : await repo.findLivePoint(s.driverId),
      liveSeconds: env.POSITION_LIVE_SECONDS,
    });
    return rule(s, who, { occurredAt: occurredAt ?? null, point, now });
  };

export async function startMine(id: string, input: ShiftTapInput, actor: Actor) {
  try {
    return await driverMove(id, actor, tapped(input, rules.startByDriver));
  } catch (err) {
    const taken = err instanceof AppError && ['SHIFT_OVERLAP', 'OPEN_SHIFT'].includes(err.code);
    if (!taken || !input.occurredAt) throw err;
    return driverMove(id, actor, tapped(input, rules.keepStart));
  }
}

export const endMine = (id: string, input: ShiftTapInput, actor: Actor) =>
  driverMove(id, actor, tapped(input, rules.endByDriver));

export const report = (id: string, text: string, actor: Actor) =>
  driverMove(id, actor, (s, _who, now) => rules.report(s, now, text));
