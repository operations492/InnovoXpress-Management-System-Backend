import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { ConsignmentStatus, PodLeg, Prisma } from '@prisma/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  authHeader,
  cleanConsignments,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { buildConsignment } from './helpers/factory.js';
import { PNG_1X1 } from './helpers/files.js';
import { checkNow } from '../src/modules/alerts/alerts.checker.js';
import { applySweep } from '../src/modules/alerts/alerts.repository.js';
import { updates } from '../src/modules/alerts/alerts.service.js';

/*
 * The sweep against a real database: what it opens, when it lets go, and how
 * much it writes. The rules on their own are in alertsRules.test.ts.
 */

const MIN = 60_000;
const fromNow = (min: number) => new Date(Date.now() + min * MIN);

const DOCK = { senderLat: 43.6532, senderLng: -79.3832 };
const HOUSE = { receiverLat: 43.7001, receiverLng: -79.4163 };

let ref: Reference;
let operator: string;
let driverA: string;

beforeAll(async () => {
  ref = await seedReference();
  operator = await getToken();
  driverA = await getDriverToken(ref.driverId);
  await prisma.driver.update({ where: { id: ref.driverId }, data: { mobile: '+1 416 555 0101' } });
});

beforeEach(async () => {
  await prisma.route.deleteMany();
  await cleanConsignments();
  await prisma.alert.deleteMany();
  await prisma.$executeRaw`delete from realtime.messages where topic = 'ops:alerts'`;
  await prisma.driver.updateMany({
    where: { id: { in: [ref.driverId, ref.driverBId] } },
    data: { onShift: true, shiftStartedAt: fromNow(-5), shiftEndedAt: null },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ helpers */

let serial = 0;

/** Rows as they stand in the table: the sweep only reads, and most of these times are in the past. */
async function put(count: number, p: Partial<Prisma.ConsignmentCreateManyInput> = {}): Promise<string[]> {
  const rows = await prisma.consignment.createManyAndReturn({
    data: Array.from({ length: count }, () => ({
      orderNo: `TCA-SWEEP-${String(++serial).padStart(5, '0')}`,
      clientId: ref.clientId,
      senderName: 'Dock',
      senderLine1: '1 Dock Rd',
      senderCity: 'Toronto',
      receiverName: 'House',
      receiverLine1: '2 House St',
      receiverCity: 'Toronto',
      ...DOCK,
      ...HOUSE,
      pickupAfter: fromNow(30),
      pickupBefore: fromNow(240),
      deliverAfter: fromNow(30),
      deliverBefore: fromNow(480),
      ...p,
    })),
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/** Orders standing at a stop, with the driver's tap that says since when. */
async function standing(count: number, minutesAgo: number, p: Partial<Prisma.ConsignmentCreateManyInput> = {}) {
  const status = (p.status ?? 'AT_PICKUP') as ConsignmentStatus;
  const ids = await put(count, { driverId: ref.driverId, ...p, status });
  await arrive(ids, status, minutesAgo);
  return ids;
}

const arrive = (ids: string[], toStatus: ConsignmentStatus, minutesAgo: number) =>
  prisma.trackingEvent.createMany({
    data: ids.map((consignmentId) => ({
      consignmentId,
      toStatus,
      driverId: ref.driverId,
      recordedAt: fromNow(-minutesAgo),
    })),
  });

const move = (ids: string[], data: Prisma.ConsignmentUncheckedUpdateManyInput) =>
  prisma.consignment.updateMany({ where: { id: { in: ids } }, data });

const setShift = async (onShift: boolean) => {
  const res = await api.post('/api/drivers/me/shift').set(authHeader(driverA)).send({ onShift });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

async function sweep(at?: Date) {
  if (at) vi.useFakeTimers({ toFake: ['Date'], now: at });
  try {
    const result = await checkNow();
    const state = await prisma.alertEngineState.findUnique({ where: { id: 1 } });
    expect(state?.lastError ?? null).toBeNull();
    expect(result).toEqual({ ran: true });
  } finally {
    vi.useRealTimers();
  }
}

const openAlerts = (rule?: string) =>
  prisma.alert.findMany({ where: { status: { not: 'RESOLVED' }, ...(rule && { rule }) }, orderBy: { id: 'asc' } });

async function onlyOpen(rule: string) {
  const found = await openAlerts(rule);
  expect(found, rule).toHaveLength(1);
  return found[0];
}

async function readAlerts() {
  const res = await api.get('/api/alerts').set(authHeader(operator));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as { open: Record<string, unknown>[]; resolvedToday: Record<string, unknown>[] };
}

async function dismiss(id: string) {
  const res = await api
    .post(`/api/alerts/${id}/dismiss`)
    .set(authHeader(operator))
    .send({ reason: 'Known, being handled' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function claim(id: string) {
  const res = await api.post(`/api/alerts/${id}/claim`).set(authHeader(operator));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const signals = async () => {
  const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`
    select count(*) as n from realtime.messages where topic = 'ops:alerts'`;
  return Number(n);
};

const eventCount = (kind: string) => prisma.alertEvent.count({ where: { kind } });

/** Every statement sent to the database while `work` runs. */
async function statementsOf(work: () => Promise<unknown>): Promise<string[]> {
  const sent: string[] = [];
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: unknown, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    const text = typeof first === 'string' ? first : (first?.text ?? '');
    // Sent once per new connection (config/prisma.ts), not by the work.
    if (!text.startsWith('SET extra_float_digits')) sent.push(text);
    return query.apply(this, args);
  } as never);
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return sent;
}

/* ================================================================ signed out */

describe('Driver signed out', () => {
  it('opens for a driver with only assigned jobs, closes when they are back, and opens again next time', async () => {
    const jobs = await put(3, { status: 'ASSIGNED', driverId: ref.driverId });
    await sweep();
    expect(await openAlerts()).toEqual([]);

    await setShift(false);
    await sweep();
    const first = await onlyOpen('DRIVER_SIGNED_OUT');
    expect(first).toMatchObject({ severity: 'WARNING', driverId: ref.driverId });

    const { shiftEndedAt } = await prisma.driver.findUniqueOrThrow({ where: { id: ref.driverId } });
    const [dto] = (await readAlerts()).open;
    expect(dto).toMatchObject({
      rule: 'DRIVER_SIGNED_OUT',
      driver: { id: ref.driverId, name: 'Test Driver', mobile: '+1 416 555 0101' },
      facts: {
        signedOutAt: shiftEndedAt!.toISOString(),
        waitingSince: null,
        stop: null,
        silenceSince: null,
        lastPositionAt: null,
      },
    });
    expect((dto.orders as { id: string }[]).map((o) => o.id).sort()).toEqual([...jobs].sort());

    await setShift(true);
    await sweep();
    expect(await openAlerts()).toEqual([]);
    expect(await prisma.alert.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      status: 'RESOLVED',
      resolution: 'AUTO',
    });

    await setShift(false);
    await sweep();
    expect((await onlyOpen('DRIVER_SIGNED_OUT')).id).not.toBe(first.id);
  });

  it('is Critical for a job started long before its pickup time, and closes once the jobs have another driver', async () => {
    const jobs = await put(2, {
      status: 'EN_ROUTE_TO_PICKUP',
      driverId: ref.driverId,
      pickupAfter: fromNow(180),
    });
    await setShift(false);
    await sweep();
    expect(await onlyOpen('DRIVER_SIGNED_OUT')).toMatchObject({ severity: 'CRITICAL' });

    await move(jobs, { driverId: ref.driverBId });
    await sweep();
    expect(await openAlerts('DRIVER_SIGNED_OUT')).toEqual([]);
  });

  it('turns Critical when the pickup window opens, even after the Warning was dismissed', async () => {
    await put(1, { status: 'ASSIGNED', driverId: ref.driverId });
    await setShift(false);
    await sweep();
    await dismiss((await onlyOpen('DRIVER_SIGNED_OUT')).id);
    await sweep();
    expect(await openAlerts('DRIVER_SIGNED_OUT')).toEqual([]);

    await sweep(fromNow(31));
    expect(await onlyOpen('DRIVER_SIGNED_OUT')).toMatchObject({ severity: 'CRITICAL' });
  });

  it('is a Warning again once the started job has another driver, and still turns Critical after a dismissal', async () => {
    const [started] = await put(1, { status: 'EN_ROUTE_TO_PICKUP', driverId: ref.driverId });
    const [later] = await put(1, { status: 'ASSIGNED', driverId: ref.driverId, pickupAfter: fromNow(50) });
    await setShift(false);
    await sweep();
    const alert = await onlyOpen('DRIVER_SIGNED_OUT');
    expect(alert).toMatchObject({ severity: 'CRITICAL' });

    await move([started], { driverId: ref.driverBId });
    const before = await signals();
    await sweep();
    const lowered = await onlyOpen('DRIVER_SIGNED_OUT');
    expect(lowered).toMatchObject({ id: alert.id, severity: 'WARNING', facts: { orderIds: [later] } });
    expect(lowered.notifiedAt).toEqual(alert.notifiedAt);
    expect(await signals()).toBe(before + 1);
    expect(await prisma.alertEvent.count()).toBe(1);

    await dismiss(alert.id);
    await sweep();
    expect(await openAlerts('DRIVER_SIGNED_OUT')).toEqual([]);
    await sweep(fromNow(51));
    expect(await onlyOpen('DRIVER_SIGNED_OUT')).toMatchObject({ severity: 'CRITICAL' });
  });

  it('leaves out jobs that are over, or that the customer cancelled', async () => {
    const [cancelled] = await put(1, { status: 'ASSIGNED', driverId: ref.driverId });
    const note = await api
      .post(`/api/consignments/${cancelled}/notes`)
      .set(authHeader(operator))
      .send({ kind: 'CANCELLATION', body: 'Customer called it off', contactName: 'Sana', contactChannel: 'PHONE' });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    await put(1, { status: 'FAILED', driverId: ref.driverId });
    await put(1, { status: 'DELIVERED', driverId: ref.driverId });

    await setShift(false);
    await sweep();
    expect(await openAlerts()).toEqual([]);
  });
});

/* ============================================================ location alert */

describe('Driver location not received', () => {
  const lastSeen = (minutesAgo: number) =>
    prisma.$executeRaw`
      insert into driver_positions ("driverId", lat, lng, "recordedAt", "updatedAt")
      values (${ref.driverId}, 43.65, -79.38,
              (now() at time zone 'utc') - make_interval(mins => ${minutesAgo}::int),
              (now() at time zone 'utc') - make_interval(mins => ${minutesAgo}::int))`;

  it('is skipped off shift, even when the sign-out was dismissed, and counts from the next sign-in', async () => {
    await standing(1, 200, { status: 'PICKED_UP' });
    await lastSeen(180);
    await prisma.driver.update({ where: { id: ref.driverId }, data: { shiftStartedAt: fromNow(-300) } });
    await sweep();
    expect(await onlyOpen('DRIVER_SILENT')).toMatchObject({ severity: 'CRITICAL' });

    await setShift(false);
    await sweep();
    expect((await openAlerts()).map((a) => a.rule)).toEqual(['DRIVER_SIGNED_OUT']);

    await dismiss((await onlyOpen('DRIVER_SIGNED_OUT')).id);
    await sweep();
    expect(await openAlerts()).toEqual([]);

    await setShift(true);
    await sweep();
    expect(await openAlerts()).toEqual([]);
    await sweep(fromNow(9));
    expect(await openAlerts()).toEqual([]);
    await sweep(fromNow(11));
    expect(await onlyOpen('DRIVER_SILENT')).toMatchObject({ severity: 'WARNING' });
  });
});

/* ================================================================= long wait */

describe('Long wait at a stop', () => {
  it('is one alert for 25 orders at one pickup, shrinks quietly as they are signed, and closes with the last', async () => {
    const load = await standing(25, 31);
    await sweep();
    const alert = await onlyOpen('LONG_WAIT');
    expect(alert).toMatchObject({ severity: 'WARNING', driverId: ref.driverId });
    expect(await openAlerts()).toHaveLength(1);

    const [dto] = (await readAlerts()).open;
    expect(dto.orders).toHaveLength(25);
    expect(dto.facts).toMatchObject({ stop: 'PICKUP', signedOutAt: null });
    const waited = Date.now() - new Date((dto.facts as { waitingSince: string }).waitingSince).getTime();
    expect(Math.round(waited / MIN)).toBe(31);

    await move(load.slice(0, 24), { status: 'PICKED_UP', pickedUpAt: new Date() });
    await sweep();
    const rest = await onlyOpen('LONG_WAIT');
    expect(rest.id).toBe(alert.id);
    expect(rest.facts).toMatchObject({ orderIds: [load[24]] });
    expect(rest.notifiedAt).toEqual(alert.notifiedAt);

    await move(load, { status: 'PICKED_UP', pickedUpAt: new Date() });
    await sweep();
    expect(await openAlerts('LONG_WAIT')).toEqual([]);
  });

  it('dismissed stays quiet for this load; the next load at the same dock alerts again', async () => {
    const morning = await standing(5, 40);
    await sweep();
    const first = await onlyOpen('LONG_WAIT');
    await dismiss(first.id);
    await sweep();
    expect(await openAlerts('LONG_WAIT')).toEqual([]);

    await move(morning, { status: 'PICKED_UP', pickedUpAt: new Date() });
    const afternoon = await put(5, { status: 'AT_PICKUP', driverId: ref.driverId });
    await arrive(afternoon, 'AT_PICKUP', -60);
    await sweep(fromNow(85));
    expect(await openAlerts('LONG_WAIT')).toEqual([]);
    await sweep(fromNow(91));
    const second = await onlyOpen('LONG_WAIT');
    expect(second.id).not.toBe(first.id);
    expect(second.dedupKey).toBe(first.dedupKey);
  });

  it('an order left behind and dismissed does not mute any later load at that dock', async () => {
    const [behind] = await standing(1, 1500);
    await sweep();
    const first = await onlyOpen('LONG_WAIT');
    await dismiss(first.id);
    await prisma.alert.update({ where: { id: first.id }, data: { resolvedAt: fromNow(-1000) } });

    const seen = [first.id];
    for (const arrived of [31, 45, 120]) {
      const load = await standing(5, arrived);
      await sweep();
      const alert = await onlyOpen('LONG_WAIT');
      expect(seen).not.toContain(alert.id);
      seen.push(alert.id);
      const { waitingSince, orderIds } = alert.facts as { waitingSince: string; orderIds: string[] };
      expect(Math.round((Date.now() - new Date(waitingSince).getTime()) / MIN)).toBe(arrived);
      expect(orderIds).toHaveLength(5);
      expect(orderIds).not.toContain(behind);

      await claim(alert.id);
      await move(load, { status: 'PICKED_UP', pickedUpAt: new Date() });
      await sweep();
      expect(await openAlerts('LONG_WAIT')).toEqual([]);
    }
  });

  it('one left behind and only claimed: the next load is announced again, once, and free to claim', async () => {
    await standing(1, 1500);
    await sweep();
    const { id } = await onlyOpen('LONG_WAIT');
    await claim(id);
    await prisma.alert.update({ where: { id }, data: { notifiedAt: fromNow(-1400), claimedAt: fromNow(-1390) } });

    await standing(25, 29);
    await sweep();
    const quiet = await onlyOpen('LONG_WAIT');
    expect(quiet).toMatchObject({ id, status: 'CLAIMED' });
    expect(quiet.notifiedAt.getTime()).toBeLessThan(fromNow(-1300).getTime());

    await sweep(fromNow(2));
    const again = await onlyOpen('LONG_WAIT');
    expect(again).toMatchObject({ id, status: 'OPEN', claimedById: null, claimedAt: null });
    expect(again.notifiedAt.getTime()).toBeGreaterThan(Date.now());
    expect(await eventCount('REOPENED')).toBe(1);

    await sweep(fromNow(3));
    expect(await onlyOpen('LONG_WAIT')).toEqual(again);
    await claim(id);
    await sweep(fromNow(60));
    expect(await onlyOpen('LONG_WAIT')).toMatchObject({ status: 'CLAIMED' });
    expect(await eventCount('REOPENED')).toBe(1);
  });

  it('is one alert for a route pickup whose pins were placed by hand, and one for a stop elsewhere', async () => {
    // 17 m apart: one route start to the driver, one tap on Arrived.
    const shared: string[] = [];
    for (let i = 0; i < 10; i++) shared.push(...(await standing(1, 31, { senderLat: DOCK.senderLat + i * 0.00015 })));
    shared.push(...(await standing(1, 31, { senderLat: null, senderLng: null })));
    const [elsewhere] = await standing(1, 31, { senderLat: 43.7 });
    const route = (ids: string[], startLat: number, status: 'ACTIVE' | 'SUPERSEDED') =>
      prisma.route.create({
        data: {
          driverId: ref.driverId,
          status,
          startLat,
          startLng: DOCK.senderLng,
          stops: {
            create: ids.map((consignmentId, i) => ({
              consignmentId,
              seq: i + 1,
              plannedLat: HOUSE.receiverLat,
              plannedLng: HOUSE.receiverLng,
            })),
          },
        },
      });
    await route([...shared, elsewhere], DOCK.senderLat, 'ACTIVE');
    await route(shared.slice(0, 1), DOCK.senderLat + 0.0009, 'SUPERSEDED');
    // At the same dock with no route: the same stop.
    shared.push(...(await standing(1, 31)));

    await sweep();
    const lists = (await openAlerts('LONG_WAIT')).map((a) => (a.facts as { orderIds: string[] }).orderIds);
    expect(lists.sort((a, b) => b.length - a.length).map((l) => [...l].sort())).toEqual([[...shared].sort(), [elsewhere]]);
  });

  it('counts from the last arrival, and starts over for a new driver', async () => {
    const [id] = await standing(1, 300);
    await arrive([id], 'ASSIGNED', 200);
    await arrive([id], 'AT_PICKUP', 10);
    await sweep();
    expect(await openAlerts('LONG_WAIT')).toEqual([]);

    await sweep(fromNow(21));
    const first = await onlyOpen('LONG_WAIT');

    // Dispatch gives it to a driver who is already there.
    const res = await api
      .post('/api/consignments/override-status')
      .set(authHeader(operator))
      .send({
        consignmentIds: [id],
        status: 'AT_PICKUP',
        driverId: ref.driverBId,
        driverForAll: true,
        reason: 'Swapped at the dock',
      });
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ updated: [id] });
    await sweep(fromNow(21));
    expect(await openAlerts('LONG_WAIT')).toEqual([]);
    expect(await prisma.alert.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ resolution: 'AUTO' });
    await sweep(fromNow(31));
    expect(await onlyOpen('LONG_WAIT')).toMatchObject({ driverId: ref.driverBId });
  });
});

/* ====================================================================== race */

it('an operator who dismisses while a sweep is closing the same alert keeps the dismissal', async () => {
  await put(1);
  await sweep();
  const { id } = await onlyOpen('NEEDS_DRIVER');
  await dismiss(id);
  // The sweep read it as open just before.
  const plan = { create: [], escalate: [], wake: [], refresh: [], resolve: [{ id, resolution: 'AUTO' as const, lateMinutes: null }] };
  await prisma.$transaction((tx) => applySweep(tx, plan, new Map(), new Date()));
  expect(await prisma.alert.findUniqueOrThrow({ where: { id } })).toMatchObject({ resolution: 'DISMISSED' });
  expect(await eventCount('RESOLVED')).toBe(0);
});

/* ====================================================================== size */

describe('500 orders due at the same moment', () => {
  const SIZE = 500;

  it('opens, raises and closes them all in one sweep each, with as many statements as for one', async () => {
    const [single] = await put(1);
    const forOne = await statementsOf(() => sweep());
    expect(await openAlerts('NEEDS_DRIVER')).toHaveLength(1);
    await move([single], { status: 'ASSIGNED', driverId: ref.driverId });
    const closeOne = await statementsOf(() => sweep());
    await cleanConsignments();
    await prisma.alert.deleteMany();
    await prisma.$executeRaw`delete from realtime.messages where topic = 'ops:alerts'`;

    // Open.
    const ids = await put(SIZE);
    let started = Date.now();
    const opening = await statementsOf(() => sweep());
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(opening).toHaveLength(forOne.length);
    // 20 s is the transaction's limit; a trip to the live database takes about 23 ms.
    expect(opening.length).toBeLessThan(30);

    const opened = await openAlerts('NEEDS_DRIVER');
    expect(opened).toHaveLength(SIZE);
    expect(new Set(opened.map((a) => a.consignmentId))).toEqual(new Set(ids));
    expect(await eventCount('OPENED')).toBe(SIZE);
    expect(await signals()).toBe(SIZE);

    // Nothing changed: nothing written but the heartbeat, nothing sent.
    const idle = await statementsOf(() => sweep());
    expect(idle.filter((q) => /^\s*(insert|update|delete)/i.test(q) && !/alert_engine_state/.test(q))).toEqual([]);
    expect(await openAlerts('NEEDS_DRIVER')).toEqual(opened);
    expect(await prisma.alertEvent.count()).toBe(SIZE);
    expect(await signals()).toBe(SIZE);

    // The pickup window opens: Critical. A snoozed one wakes, a claim stands.
    const [snoozed, claimed] = opened;
    const snooze = await api
      .post(`/api/alerts/${snoozed.id}/snooze`)
      .set(authHeader(operator))
      .send({ minutes: 60 });
    expect(snooze.status).toBe(200);
    expect((await api.post(`/api/alerts/${claimed.id}/claim`).set(authHeader(operator))).status).toBe(200);
    const before = await signals();
    const raising = await statementsOf(() => sweep(fromNow(31)));
    expect(raising.length).toBeLessThan(30);
    const raised = await openAlerts('NEEDS_DRIVER');
    expect(raised.every((a) => a.severity === 'CRITICAL')).toBe(true);
    expect(raised.find((a) => a.id === snoozed.id)).toMatchObject({ status: 'OPEN', snoozedUntil: null });
    expect(raised.find((a) => a.id === claimed.id)).toMatchObject({ status: 'CLAIMED' });
    expect(await eventCount('ESCALATED')).toBe(SIZE);
    expect(await signals()).toBe(before + SIZE);

    // Every order gets a driver in one step.
    await move(ids, { status: 'ASSIGNED', driverId: ref.driverId });
    started = Date.now();
    const closing = await statementsOf(() => sweep());
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(closing).toHaveLength(closeOne.length);
    expect(await openAlerts()).toEqual([]);
    expect(await prisma.alert.count({ where: { status: 'RESOLVED', resolution: 'AUTO' } })).toBe(SIZE);
    expect(await eventCount('RESOLVED')).toBe(SIZE);
    expect(await signals()).toBe(before + SIZE + SIZE);
    const [{ resolvedAt, updatedAt }] = await prisma.alert.findMany({ take: 1 });
    expect(Math.abs(resolvedAt!.getTime() - started)).toBeLessThan(10_000);
    expect(updatedAt).toEqual(resolvedAt);
  });

  it('wakes 500 ended snoozes together', async () => {
    await put(SIZE);
    await sweep();
    await prisma.alert.updateMany({ data: { status: 'SNOOZED', snoozedUntil: fromNow(-1) } });
    const waking = await statementsOf(() => sweep());
    expect(waking.length).toBeLessThan(30);
    expect(await prisma.alert.count({ where: { status: 'OPEN', snoozedUntil: null } })).toBe(SIZE);
    expect(await eventCount('REOPENED')).toBe(SIZE);
  });

  it('keeps each order its own lateness when many late alerts close at once', async () => {
    const late = { status: 'ASSIGNED' as const, driverId: ref.driverId, pickupAfter: fromNow(-200) };
    const [a, b, c, ...others] = await put(203, { ...late, pickupBefore: fromNow(-100) });
    await sweep();
    expect(await openAlerts('LATE_PICKUP')).toHaveLength(203);
    await move([a], { status: 'PICKED_UP', pickedUpAt: fromNow(-90) });
    await move([b], { status: 'PICKED_UP', pickedUpAt: fromNow(-70) });
    await move([c], { status: 'UNASSIGNED', driverId: null });
    for (const [i, id] of others.entries()) await move([id], { status: 'PICKED_UP', pickedUpAt: fromNow(-60 + i) });
    // 200 different answers, still a fixed number of statements.
    expect((await statementsOf(() => sweep())).length).toBeLessThan(30);
    const closed = await prisma.alert.findMany({ where: { rule: 'LATE_PICKUP', status: 'RESOLVED' } });
    const lateness = new Map(closed.map((x) => [x.consignmentId, x.lateMinutes]));
    expect([a, b, c].map((id) => lateness.get(id))).toEqual([10, 30, null]);
    expect(others.map((id) => lateness.get(id))).toEqual(others.map((_, i) => 40 + i));
  });
});

describe('GET /api/alerts', () => {
  const row = (i: number, severity: string, minutesAgo: number) => ({
    rule: 'NEEDS_DRIVER',
    severity,
    dedupKey: `k${i}`,
    facts: {},
    notifiedAt: fromNow(-minutesAgo),
  });

  it('a Warning reaches the console however many Criticals are open', async () => {
    await prisma.alert.createMany({
      data: [
        ...Array.from({ length: 500 }, (_, i) => row(i, 'CRITICAL', 1)),
        { ...row(500, 'WARNING', 90), rule: 'LONG_WAIT' },
      ],
    });
    const { open } = await readAlerts();
    expect(open).toHaveLength(501);
    expect(open[500]).toMatchObject({ rule: 'LONG_WAIT', severity: 'WARNING' });
  });

  it('Critical first: past the 500 it reads, only Warnings are left out', async () => {
    await prisma.alert.createMany({
      data: [row(0, 'CRITICAL', 600), ...Array.from({ length: 500 }, (_, i) => row(i + 1, 'WARNING', 1))],
    });
    const { open } = await readAlerts();
    expect(open).toHaveLength(500);
    expect(open.map((a) => a.severity).filter((s) => s === 'CRITICAL')).toHaveLength(1);
    expect(open[0].severity).toBe('CRITICAL');
  });
});

/* =================================================================== updates */

describe('GET /api/alerts/updates', () => {
  type Update = { id: string; kind: string; at: string; driver: { id: string } | null; orders: { id: string }[] };

  async function readUpdates() {
    const res = await api.get('/api/alerts/updates').set(authHeader(operator));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body)).toEqual(['data']);
    return res.body.data as { completed: Update[]; messages: unknown[] };
  }

  const proofRow = (consignmentId: string, leg: PodLeg, capturedAt: Date) => ({
    consignmentId,
    leg,
    photoPath: `${consignmentId}/${leg}/photo.png`,
    photoMime: 'image/png',
    photoBytes: 1,
    signaturePath: `${consignmentId}/${leg}/signature.png`,
    signatureMime: 'image/png',
    signatureBytes: 1,
    capturedAt,
    capturedByDriverId: ref.driverId,
  });

  /** An order through the API, assigned to the driver: these proofs go the whole way. */
  async function assigned(): Promise<{ id: string; orderNo: string }> {
    const res = await api
      .post('/api/consignments')
      .set(authHeader(operator))
      .send(buildConsignment(ref.clientId));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { id, orderNo } = res.body as { id: string; orderNo: string };
    const done = await api
      .post(`/api/consignments/${id}/assign`)
      .set(authHeader(operator))
      .send({ driverId: ref.driverId });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    return { id, orderNo };
  }

  async function dispatchSets(id: string, status: string) {
    const res = await api
      .post('/api/consignments/override-status')
      .set(authHeader(operator))
      .send({ consignmentIds: [id], status, reason: 'Corrected by dispatch' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  it('is empty on a quiet day, and has no order messages yet', async () => {
    expect(await readUpdates()).toEqual({ completed: [], messages: [] });
  });

  it('one signature for three orders is one message naming all three', async () => {
    const orders = [await assigned(), await assigned(), await assigned()];
    for (const o of orders) await dispatchSets(o.id, 'AT_PICKUP');
    const res = await api
      .post('/api/consignments/pickup-batch')
      .set(authHeader(driverA))
      .set('Idempotency-Key', randomUUID())
      .field('signedByName', 'Bilal Shipper')
      .field(
        'orders',
        JSON.stringify(
          orders.map((o) => ({ consignmentId: o.id, itemCount: 3, scanCode: o.orderNo, scanMethod: 'SCANNED' })),
        ),
      )
      .attach('photo', PNG_1X1, 'photo.png')
      .attach('signature', PNG_1X1, 'signature.png');
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);

    const { completed } = await readUpdates();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      kind: 'PICKUP_COMPLETED',
      driver: { id: ref.driverId, name: 'Test Driver' },
    });
    const proofs = await prisma.proofOfDelivery.findMany();
    expect(completed[0].id).toBe(proofs[0].batchId);
    const byId = (x: { id: string }, y: { id: string }) => x.id.localeCompare(y.id);
    expect([...completed[0].orders].sort(byId)).toEqual(
      orders
        .map((o) => ({
          id: o.id,
          orderNo: o.orderNo,
          clientName: 'Test Client A',
          proofId: proofs.find((p) => p.consignmentId === o.id)!.id,
        }))
        .sort(byId),
    );
  });

  it('a proof that arrives after dispatch moved the order counts; an archived one does not', async () => {
    const order = await assigned();
    await dispatchSets(order.id, 'PICKED_UP');
    expect((await readUpdates()).completed).toEqual([]);

    const late = await api
      .post(`/api/consignments/${order.id}/pod/pickup`)
      .set(authHeader(driverA))
      .set('Idempotency-Key', randomUUID())
      .field('signedByName', 'Bilal Shipper')
      .attach('photo', PNG_1X1, 'photo.png')
      .attach('signature', PNG_1X1, 'signature.png');
    expect(late.status, JSON.stringify(late.body)).toBeLessThan(300);
    const { completed } = await readUpdates();
    expect(completed.map((c) => c.orders.map((o) => o.id))).toEqual([[order.id]]);

    await dispatchSets(order.id, 'EN_ROUTE_TO_PICKUP');
    expect(await prisma.proofOfDelivery.count({ where: { supersededAt: { not: null } } })).toBe(1);
    expect((await readUpdates()).completed).toEqual([]);
  });

  it('is the business day, not the day in UTC, and newest first', async () => {
    const [a, b, c] = await put(3, { status: 'DELIVERED', driverId: ref.driverId });
    // 23:30 on 9 June in Toronto, already 10 June in UTC.
    const now = new Date('2026-06-10T03:30:00.000Z');
    await prisma.proofOfDelivery.createMany({
      data: [
        proofRow(a, 'DELIVERY', new Date('2026-06-09T03:59:59.999Z')),
        proofRow(b, 'DELIVERY', new Date('2026-06-09T04:00:00.000Z')),
        proofRow(c, 'DELIVERY', new Date('2026-06-10T03:00:00.000Z')),
      ],
    });
    vi.useFakeTimers({ toFake: ['Date'], now });
    const { completed } = (await updates()).data;
    expect(completed.map((g) => g.orders.map((o) => o.id))).toEqual([[c], [b]]);
  });
});
