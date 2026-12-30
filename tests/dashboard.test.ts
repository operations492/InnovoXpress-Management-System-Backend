import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as repo from '../src/modules/dashboard/dashboard.repository.js';
import type { DashboardNumbers } from '../src/modules/dashboard/dashboard.repository.js';
import { getDashboard } from '../src/modules/dashboard/dashboard.service.js';
import { addDays } from '../src/utils/businessTime.js';
import { boardDay } from '../src/utils/orderBoard.js';
import {
  api,
  authHeader,
  cleanConsignments,
  ensureConsoleUser,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  TEST_DOMAIN,
  type Reference,
} from './helpers/api.js';

/**
 * GET /api/dashboard — every number against known orders, written straight to the
 * database so their times can sit on the edge of a business day.
 */

// The real read, counted.
vi.mock('../src/modules/dashboard/dashboard.repository.js', async (original) => {
  const real = await original<typeof repo>();
  return { ...real, readNumbers: vi.fn(real.readNumbers) };
});

const HOUR = 3_600_000;

interface Dashboard extends DashboardNumbers {
  day: string;
  positions: { driverId: string; name: string; lat: number; mapColorIndex: number | null; recordedAt: string }[];
}

let ref: Reference;
let token: string;
let offShiftId: string;
let goneId: string;
let serial = 0;

const today = boardDay();
const yesterday = boardDay(addDays(today.day, -1));
/** One millisecond before a moment: the last one of the day before. */
const justBefore = (at: Date) => new Date(at.getTime() - 1);
const noon = new Date(today.start.getTime() + 12 * HOUR);

/** An order of the first customer, unassigned and due today at noon, unless told otherwise. */
function order(over: Partial<Prisma.ConsignmentUncheckedCreateInput> = {}) {
  const deliverBefore = (over.deliverBefore as Date | undefined) ?? noon;
  // Long ago, so it is neither fresh nor in the history unless a test says so.
  const createdAt = (over.createdAt as Date | undefined) ?? new Date(today.start.getTime() - 40 * 24 * HOUR);
  serial += 1;
  return prisma.consignment.create({
    data: {
      orderNo: `DSH-${String(serial).padStart(5, '0')}`,
      clientId: ref.clientId,
      senderName: 'Depot',
      senderLine1: '1 Dock Road',
      senderCity: 'Mississauga',
      receiverName: 'Sana Yousaf',
      receiverLine1: '214 King Street',
      receiverCity: 'Toronto',
      pickupAfter: new Date(deliverBefore.getTime() - 4 * HOUR),
      pickupBefore: new Date(deliverBefore.getTime() - 3 * HOUR),
      deliverAfter: new Date(deliverBefore.getTime() - 2 * HOUR),
      updatedAt: new Date(createdAt.getTime() + HOUR),
      ...over,
      deliverBefore,
      createdAt,
    },
  });
}

const delivered = (deliveredAt: Date, over: Partial<Prisma.ConsignmentUncheckedCreateInput> = {}) =>
  order({ status: 'DELIVERED', driverId: ref.driverId, deliveredAt, ...over });

const failedEvent = (consignmentId: string, recordedAt: Date, toStatus: 'FAILED' | 'ASSIGNED' = 'FAILED') =>
  prisma.trackingEvent.create({ data: { consignmentId, toStatus, recordedAt, isOverride: true } });

async function read(): Promise<Dashboard> {
  const res = await api.get('/api/dashboard').set(authHeader(token));
  expect(res.status).toBe(200);
  return res.body as Dashboard;
}

/** ISO with a zone, whichever way it is written, is the same moment. */
const sameMoment = (text: string, at: Date) => {
  expect(text).toMatch(/(Z|[+-]\d\d:\d\d)$/);
  expect(new Date(text).getTime()).toBe(at.getTime());
};

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();
  const driver = (code: string, data: { active: boolean; onShift: boolean }) =>
    prisma.driver.upsert({
      where: { code },
      update: data,
      create: { code, name: code, mapColorIndex: 5, ...data },
      select: { id: true },
    });
  offShiftId = (await driver('dash-off-shift', { active: true, onShift: false })).id;
  goneId = (await driver('dash-gone', { active: false, onShift: false })).id;
});

beforeEach(async () => {
  await cleanConsignments();
  await prisma.dashboardLayout.deleteMany({});
  vi.mocked(repo.readNumbers).mockClear();
});

afterAll(async () => {
  await cleanConsignments();
  await prisma.driver.deleteMany({ where: { id: { in: [offShiftId, goneId] } } });
  await prisma.$disconnect();
});

describe('GET /api/dashboard — counts', () => {
  it('answers with empty lists, not nulls, when there is nothing', async () => {
    const d = await read();
    expect(d.drivers).toHaveLength(2);
    expect(d).toEqual({
      day: today.day,
      byStatus: {},
      fresh: 0,
      customers: [],
      // The two on shift, and neither the one at home nor the one who left.
      drivers: expect.arrayContaining([
        { id: ref.driverId, open: 0, onShift: true },
        { id: ref.driverBId, open: 0, onShift: true },
      ]),
      history: [-3, -2, -1, 0].map((n) => ({ day: addDays(today.day, n), created: 0, completed: 0 })),
      failed: [],
      lastDeliveries: [],
      unassigned: { customers: [], rows: [] },
      positions: [],
    });
  });

  it('counts open orders by status and by driver, and leaves the finished ones out', async () => {
    await order();
    await order();
    await order({ status: 'ASSIGNED', driverId: ref.driverId });
    await order({ status: 'AT_DELIVERY', driverId: ref.driverId });
    await order({ status: 'PICKED_UP', driverId: offShiftId });
    await delivered(noon);
    await order({ status: 'FAILED', driverId: ref.driverId });
    await order({ status: 'CANCELLED' });

    const d = await read();
    expect(d.byStatus).toEqual({ UNASSIGNED: 2, ASSIGNED: 1, PICKED_UP: 1, AT_DELIVERY: 1 });
    expect(d.drivers).toHaveLength(3);
    expect(d.drivers).toEqual(
      expect.arrayContaining([
        { id: ref.driverId, open: 2, onShift: true },
        { id: ref.driverBId, open: 0, onShift: true },
        { id: offShiftId, open: 1, onShift: false },
      ]),
    );
  });

  it('calls an order fresh only while nobody has touched it', async () => {
    const at = (ms: number) => ({ createdAt: noon, updatedAt: new Date(noon.getTime() + ms) });
    await order(at(0));
    await order(at(1000));
    await order(at(1001));
    await order({ ...at(0), status: 'ASSIGNED', driverId: ref.driverId });
    expect((await read()).fresh).toBe(2);
  });

  it('splits a customer’s day at midnight in the business’s zone', async () => {
    await order({ deliverBefore: justBefore(today.start) }); // overdue
    await order({ deliverBefore: today.start }); // today
    await order({ deliverBefore: justBefore(today.end), status: 'ASSIGNED', driverId: ref.driverId }); // today
    await order({ deliverBefore: today.end }); // later
    await delivered(justBefore(today.start)); // yesterday's
    await delivered(today.start);
    await delivered(justBefore(today.end));
    await delivered(today.end); // tomorrow's
    // Delivered today, then set to Failed: it keeps its delivered time and is not a delivery.
    await order({ status: 'FAILED', driverId: ref.driverId, deliveredAt: noon });

    expect((await read()).customers).toEqual([
      { id: ref.clientId, name: 'Test Client A', overdue: 1, today: 2, later: 1, delivered: 2 },
    ]);
  });

  it('puts the customer with the most left to do first, and lists one with deliveries only', async () => {
    const other = { clientId: ref.otherClientId };
    await order({ deliverBefore: new Date(today.end.getTime() + HOUR) });
    await order({ deliverBefore: new Date(today.end.getTime() + HOUR) });
    await order({ ...other, deliverBefore: justBefore(today.start) });
    expect((await read()).customers.map((c) => c.id)).toEqual([ref.otherClientId, ref.clientId]);

    await cleanConsignments();
    await delivered(noon, other);
    expect((await read()).customers).toEqual([
      { id: ref.otherClientId, name: 'Test Client B', overdue: 0, today: 0, later: 0, delivered: 1 },
    ]);
  });

  it('counts what was created and completed on each of the last four days', async () => {
    const first = boardDay(addDays(today.day, -3));
    await order({ createdAt: justBefore(first.start) }); // the day before the first
    await order({ createdAt: first.start });
    await order({ createdAt: justBefore(yesterday.end) });
    await order({ createdAt: today.start });
    await delivered(justBefore(first.start));
    await delivered(first.start);
    await delivered(justBefore(today.start));
    await delivered(today.start);
    await delivered(noon);
    await order({ status: 'FAILED', driverId: ref.driverId, deliveredAt: noon });

    expect((await read()).history).toEqual([
      { day: first.day, created: 1, completed: 1 },
      { day: addDays(today.day, -2), created: 0, completed: 0 },
      { day: yesterday.day, created: 1, completed: 1 },
      { day: today.day, created: 1, completed: 2 },
    ]);
  });

  // The four days above can contain a clock change; the limits must still meet.
  it('has days that follow on without a gap, also when the clock changes', () => {
    for (const day of ['2026-03-08', '2026-11-01', today.day]) {
      expect(boardDay(day).end).toEqual(boardDay(addDays(day, 1)).start);
    }
    expect(boardDay('2026-03-08').end.getTime() - boardDay('2026-03-08').start.getTime()).toBe(23 * HOUR);
    expect(boardDay('2026-11-01').end.getTime() - boardDay('2026-11-01').start.getTime()).toBe(25 * HOUR);
  });
});

describe('GET /api/dashboard — lists', () => {
  it('gives each active driver’s newest delivery of any day', async () => {
    const lastMonth = new Date(today.start.getTime() - 30 * 24 * HOUR);
    await delivered(lastMonth);
    const newest = await delivered(noon, { clientReference: 'EXT-1' });
    const old = await delivered(lastMonth, { driverId: offShiftId });
    await delivered(noon, { driverId: goneId });
    // Later, but Failed now.
    await order({ status: 'FAILED', driverId: offShiftId, deliveredAt: noon });

    const { lastDeliveries } = await read();
    expect(lastDeliveries).toEqual([
      {
        driverId: ref.driverId,
        driver: 'Test Driver',
        id: newest.id,
        orderNo: newest.orderNo,
        clientReference: 'EXT-1',
        receiverName: 'Sana Yousaf',
        city: 'Toronto',
        at: expect.any(String),
      },
      expect.objectContaining({ driverId: offShiftId, id: old.id, clientReference: null }),
    ]);
    sameMoment(lastDeliveries[0]!.at, noon);
  });

  it('lists orders that are Failed now, once each, by their latest Failed event', async () => {
    const at = (hours: number) => new Date(noon.getTime() - hours * HOUR);
    const failedNow = { status: 'FAILED', driverId: ref.driverId } as const;

    const twice = await order(failedNow);
    await failedEvent(twice.id, at(9));
    await failedEvent(twice.id, at(8), 'ASSIGNED');
    await failedEvent(twice.id, at(1));
    const once = await order(failedNow);
    await failedEvent(once.id, at(5));
    // Two events of the same moment are still one row.
    const tie = await order(failedNow);
    await failedEvent(tie.id, at(7));
    await failedEvent(tie.id, at(7));
    // Reopened since: not failed any more, though its event is the newest of all.
    const reopened = await order({ status: 'ASSIGNED', driverId: ref.driverId });
    await failedEvent(reopened.id, at(0));

    const { failed } = await read();
    expect(failed.map((f) => f.id)).toEqual([twice.id, once.id, tie.id]);
    expect(failed[0]).toEqual({
      id: twice.id,
      orderNo: twice.orderNo,
      clientReference: null,
      receiverName: 'Sana Yousaf',
      line1: '214 King Street',
      city: 'Toronto',
      at: expect.any(String),
    });
    sameMoment(failed[0]!.at, at(1));
  });

  it('stops at the ten latest failures', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const o = await order({ status: 'FAILED' });
      await failedEvent(o.id, new Date(noon.getTime() - i * HOUR));
      ids.push(o.id);
    }
    expect((await read()).failed.map((f) => f.id)).toEqual(ids.slice(0, 10));
  });

  it('adds up what is due without a driver: weight per line, cubic, notes and services', async () => {
    const services = await Promise.all(
      [
        { name: 'Dash Tailgate', sortOrder: 901 },
        { name: 'Dash Appointment', sortOrder: 900 },
      ].map((s) => prisma.additionalService.create({ data: s })),
    );
    const o = await order({
      clientReference: 'EXT-9',
      deliverBefore: justBefore(today.start),
      receiverNotes: 'x'.repeat(250),
      items: {
        create: [
          { description: 'Skid', qty: 3, weightLb: 10.5, lengthIn: 48, widthIn: 40, heightIn: 60 },
          { description: 'Box', qty: 2, weightLb: 1.25, lengthIn: 10, widthIn: 7, heightIn: 5 },
          { description: 'Envelope', qty: 1 },
        ],
      },
      services: { create: services.map((s) => ({ additionalServiceId: s.id })) },
    });
    const plain = await order({ deliverBefore: noon });
    // Neither of these is due without a driver.
    await order({ deliverBefore: today.end });
    await order({ status: 'ASSIGNED', driverId: ref.driverId });

    const { unassigned } = await read();
    // 115,200 in³ = 1.8878 m³ and 350 in³ = 0.0057 m³.
    const totals = { qty: 6, weightLb: 11.75, cubic: 1.8935 };
    expect(unassigned.customers).toEqual([{ id: ref.clientId, name: 'Test Client A', orders: 2, ...totals }]);
    expect(unassigned.rows).toEqual([
      {
        id: o.id,
        orderNo: o.orderNo,
        clientReference: 'EXT-9',
        clientId: ref.clientId,
        deliverBefore: expect.any(String),
        senderName: 'Depot',
        senderCity: 'Mississauga',
        receiverName: 'Sana Yousaf',
        city: 'Toronto',
        ...totals,
        instructions: 'x'.repeat(200),
        services: 'Dash Appointment, Dash Tailgate',
      },
      expect.objectContaining({ id: plain.id, qty: 0, weightLb: 0, cubic: 0, instructions: null, services: null }),
    ]);
    sameMoment(unassigned.rows[0]!.deliverBefore, justBefore(today.start));

    // The same totals as the order itself shows.
    const detail = await api.get(`/api/consignments/${o.id}`).set(authHeader(token));
    expect(detail.body.totals).toMatchObject({ totalQty: 6, totalWeightLb: 11.75, totalCubic: 1.8935 });

    await prisma.consignmentService.deleteMany({ where: { consignmentId: o.id } });
    await prisma.additionalService.deleteMany({ where: { id: { in: services.map((s) => s.id) } } });
  });

  it('shows the 25 most urgent orders of each customer, and counts them all', async () => {
    const dueIn = (minutes: number) => new Date(today.start.getTime() + minutes * 60_000);
    // Logged latest first, so the order of the rows cannot come from the table.
    for (let i = 29; i >= 0; i -= 1) await order({ deliverBefore: dueIn(i * 2) });
    for (let i = 0; i < 3; i += 1) await order({ clientId: ref.otherClientId, deliverBefore: dueIn(i * 2 + 1) });

    const { customers, rows } = (await read()).unassigned;
    expect(customers.map((c) => [c.id, c.orders])).toEqual([
      [ref.clientId, 30],
      [ref.otherClientId, 3],
    ]);
    expect(rows).toHaveLength(28);
    const due = rows.map((r) => (new Date(r.deliverBefore).getTime() - today.start.getTime()) / 60_000);
    expect(due).toEqual([...due].sort((a, b) => a - b));
    expect(due.filter((_, i) => rows[i]!.clientId === ref.clientId)).toEqual(
      Array.from({ length: 25 }, (_, i) => i * 2),
    );
  });

  it('gives today’s last position of every active driver, on shift or not', async () => {
    const at = (driverId: string, recordedAt: Date) =>
      prisma.driverPosition.create({ data: { driverId, lat: 43.65, lng: -79.38, recordedAt } });
    await at(offShiftId, today.start);
    await at(ref.driverId, justBefore(today.start));
    await at(goneId, noon);

    const { positions } = await read();
    expect(positions).toEqual([
      expect.objectContaining({ driverId: offShiftId, name: 'dash-off-shift', lat: 43.65, mapColorIndex: 5 }),
    ]);
    sameMoment(positions[0]!.recordedAt, today.start);
  });
});

describe('GET /api/dashboard — one read for everyone', () => {
  it('answers 304 while nothing changed, and a new body once something did', async () => {
    await order();
    const first = await api.get('/api/dashboard').set(authHeader(token));
    expect(first.status).toBe(200);
    expect(first.headers['content-type']).toMatch(/^application\/json/);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    const etag = first.headers.etag!;
    expect(etag).toBeTruthy();

    const same = await api.get('/api/dashboard').set(authHeader(token)).set('If-None-Match', etag);
    expect(same.status).toBe(304);
    expect(same.text).toBeFalsy();
    expect(same.headers.etag).toBe(etag);

    await order();
    const changed = await api.get('/api/dashboard').set(authHeader(token)).set('If-None-Match', etag);
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
    expect(changed.body.byStatus).toEqual({ UNASSIGNED: 2 });
  });

  it('reads the database at most twice for 200 people at once', async () => {
    const answers = await Promise.all(Array.from({ length: 200 }, () => getDashboard()));
    expect(vi.mocked(repo.readNumbers).mock.calls.length).toBeLessThanOrEqual(2);
    expect(new Set(answers.map((a) => a.etag)).size).toBe(1);
  });

  it('never answers with a read that began before the question', async () => {
    const before = getDashboard();
    const o = await order();
    const asked = getDashboard();
    await before;
    expect((JSON.parse((await asked).body) as Dashboard).unassigned.rows.map((r) => r.id)).toEqual([o.id]);
  });
});

describe('/api/dashboard/layout', () => {
  const card = { id: 'overview', x: 0, y: 0, w: 4, h: 3 };
  const put = (body: object, as = token) => api.put('/api/dashboard/layout').set(authHeader(as)).send(body);
  const get = async (as = token) => (await api.get('/api/dashboard/layout').set(authHeader(as))).body;

  it('saves, replaces and removes a layout, each person their own', async () => {
    const other = await ensureConsoleUser({ email: `dash-op@${TEST_DOMAIN}`, name: 'Dash Operator' });
    expect(await get()).toEqual({ widgets: null });

    const saved = await put({ widgets: [card] });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ widgets: [card] });
    expect(await get(other.token)).toEqual({ widgets: null });

    // An empty dashboard is a choice, not the default.
    await put({ widgets: [] }, other.token);
    expect(await get(other.token)).toEqual({ widgets: [] });
    const moved = [{ ...card, x: 8 }, { ...card, id: 'by-status' }];
    await put({ widgets: moved });
    expect(await get()).toEqual({ widgets: moved });

    const reset = await put({ widgets: null });
    expect(reset.status).toBe(200);
    expect(reset.body).toEqual({ widgets: null });
    expect(await get()).toEqual({ widgets: null });
    expect((await put({ widgets: null })).status).toBe(200);
    expect(await get(other.token)).toEqual({ widgets: [] });
  });

  it('refuses a layout that cannot be drawn', async () => {
    const bad: object[] = [
      {},
      { widgets: 'all' },
      { widgets: [card], userId: 'someone-else' },
      { widgets: [{ ...card, colour: 'red' }] },
      { widgets: [{ ...card, id: 'Over View' }] },
      { widgets: [{ ...card, id: 'a'.repeat(41) }] },
      { widgets: [{ ...card, x: 9 }] },
      { widgets: [{ ...card, x: -1 }] },
      { widgets: [{ ...card, x: 0.5 }] },
      { widgets: [{ ...card, y: 501 }] },
      { widgets: [{ ...card, w: 0 }] },
      { widgets: [{ ...card, w: 13 }] },
      { widgets: [{ ...card, h: 21 }] },
      { widgets: [card, { ...card, y: 3 }] },
      { widgets: Array.from({ length: 31 }, (_, i) => ({ ...card, id: `card-${i}` })) },
    ];
    for (const body of bad) expect([body, (await put(body)).status]).toEqual([body, 400]);
    expect(await get()).toEqual({ widgets: null });
  });
});

describe('who may read it', () => {
  it('refuses drivers and anybody not signed in', async () => {
    const driver = authHeader(await getDriverToken(ref.driverId));
    expect((await api.get('/api/dashboard').set(driver)).status).toBe(403);
    expect((await api.get('/api/dashboard/layout').set(driver)).status).toBe(403);
    expect((await api.put('/api/dashboard/layout').set(driver).send({ widgets: null })).status).toBe(403);
    expect((await api.get('/api/dashboard')).status).toBe(401);
  });
});
