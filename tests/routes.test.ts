import { readFileSync } from 'node:fs';
import type { ConsignmentStatus, Prisma } from '@prisma/client';
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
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
import {
  dropStopsForOrders,
  hiddenFromDriver,
  moveStopPin,
} from '../src/modules/routes/routes.service.js';
import * as routesRepo from '../src/modules/routes/routes.repository.js';
import { RoutingUnavailableError } from '../src/modules/routing/routing.google.js';
import * as optimizer from '../src/modules/routing/routing.optimization.js';
import {
  cancelRouteSchema,
  optimiseSchema,
  planRouteSchema,
} from '../src/schemas/route.schema.js';
import { addDays, businessDate, businessToday, dayOf, dayValue } from '../src/utils/businessTime.js';
import type { LatLng } from '../src/utils/geo.js';
import { sendPush } from '../src/utils/push.js';

vi.mock('../src/utils/push.js', () => ({ sendPush: vi.fn(async () => undefined) }));

/**
 * Bulk assign, and planned routes.
 *
 * A route is a plan: it records a visiting order and touches nothing else. These
 * assert that separation as much as the happy path — an order's status, driver and
 * lifecycle must be exactly what they would have been without any of this.
 *
 * Written to survive a missing OSRM: without an engine the create endpoint answers
 * 503, so every route test checks for that first and skips rather than failing. A
 * suite that demanded a routing binary would simply be skipped on another machine,
 * which is worse than one that says so.
 */

let ref: Reference;
let token: string;
let driverToken: string;

/** A depot in south-west Lahore, and drops spread across the city. */
const START = { lat: 31.4183, lng: 74.1725, label: 'Sundar Depot' };
const DROPS = [
  { lat: 31.5204, lng: 74.3587 },
  { lat: 31.4697, lng: 74.3294 },
  { lat: 31.5497, lng: 74.3436 },
  { lat: 31.48, lng: 74.26 },
];

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();
  driverToken = await getDriverToken(ref.driverId);
});

const auth = () => authHeader(token);
const asDriver = () => authHeader(driverToken);

/** An order with a pinned DELIVERY address — the only coordinate a route uses. */
async function makeOrder(drop: { lat: number; lng: number } | null) {
  const payload = buildConsignment(ref.clientId);
  const res = await api
    .post('/api/consignments')
    .set(auth())
    .send({
      ...payload,
      receiver: { ...payload.receiver, ...(drop ? { lat: drop.lat, lng: drop.lng } : {}) },
    });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const makeOrders = (n = DROPS.length) =>
  Promise.all(DROPS.slice(0, n).map((d) => makeOrder(d)));

const bulkAssign = (consignmentIds: string[], driverId = ref.driverId) =>
  api.post('/api/consignments/assign-bulk').set(auth()).send({ consignmentIds, driverId });

const createRoute = (consignmentIds: string[], extra: Record<string, unknown> = {}) =>
  api
    .post('/api/routes')
    .set(auth())
    .send({ driverId: ref.driverId, consignmentIds, start: START, ...extra });

const routesOf = (driverId = ref.driverId) =>
  api.get(`/api/routes/driver/${driverId}`).set(auth());

/** A plan written straight into the database, so the test needs no engine. */
async function plannedRoute(
  ids: string[],
  driverId = ref.driverId,
  data: Partial<Prisma.RouteUncheckedCreateInput> = {},
): Promise<string> {
  const route = await prisma.route.create({
    data: {
      driverId,
      startLat: START.lat,
      startLng: START.lng,
      startLabel: START.label,
      version: 1,
      ...data,
      stops: {
        create: ids.map((consignmentId, i) => ({
          consignmentId,
          seq: i + 1,
          plannedLat: DROPS[i].lat,
          plannedLng: DROPS[i].lng,
        })),
      },
    },
  });
  return route.id;
}

const send = async (routeId: string) => {
  const res = await api.post(`/api/routes/${routeId}/send`).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
};

const setStatus = (id: string, status: ConsignmentStatus, data: { deliveredAt?: Date } = {}) =>
  prisma.consignment.update({ where: { id }, data: { status, ...data } });

const saved = (routeId: string) =>
  prisma.route.findUniqueOrThrow({
    where: { id: routeId },
    select: {
      status: true,
      version: true,
      stops: { orderBy: { seq: 'asc' }, select: { consignmentId: true, seq: true } },
    },
  });

const stopIds = (route: { stops: { consignmentId: string }[] }) =>
  route.stops.map((s) => s.consignmentId);

/** What the old app reads: one route, or null. */
const phoneRoute = async (asWho = asDriver) => {
  const res = await api.get('/api/routes/me').set(asWho());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};
/** What the new app reads: all of them. */
const phoneRoutes = async () => {
  const res = await api.get('/api/routes/mine').set(asDriver());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};

/** True when there is no local OSRM, so a route cannot be planned at all. */
const noEngine = (res: { status: number }) => res.status === 503;

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(sendPush).mockClear();
  await cleanConsignments();
  await prisma.route.deleteMany({});
  await prisma.driver.updateMany({
    where: { id: { in: [ref.driverId, ref.driverBId] } },
    data: { active: true, onShift: true },
  });
});

/* ------------------------------------------------------------------ */

describe('bulk assign', () => {
  it('assigns every selected order to one driver', async () => {
    const ids = await makeOrders();

    const res = await bulkAssign(ids);

    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ requested: 4, assigned: 4, failed: 0 });

    const rows = await prisma.consignment.findMany({
      where: { id: { in: ids } },
      select: { driverId: true, status: true },
    });
    expect(rows.every((r) => r.driverId === ref.driverId)).toBe(true);
    expect(rows.every((r) => r.status === 'ASSIGNED')).toBe(true);
  });

  it('keeps the good ones when one order fails', async () => {
    const ids = await makeOrders();
    // Push one order past the point where its driver may be changed.
    await prisma.consignment.update({
      where: { id: ids[1] },
      data: { driverId: ref.driverBId, status: 'AT_PICKUP' },
    });

    const res = await bulkAssign(ids);

    // The whole point of the endpoint: 3 of 4 is a useful outcome, not a rollback.
    expect(res.body.counts).toEqual({ requested: 4, assigned: 3, failed: 1 });
    expect(res.body.failed).toHaveLength(1);
    expect(res.body.failed[0].id).toBe(ids[1]);
    // Named by order number, because the operator picked these off a map.
    expect(res.body.failed[0].orderNo).toBeTruthy();
    expect(res.body.failed[0].message).toBeTruthy();
  });

  it('refuses an off-shift driver outright', async () => {
    const ids = await makeOrders(2);
    await prisma.driver.update({ where: { id: ref.driverId }, data: { onShift: false } });

    const res = await bulkAssign(ids);

    // Every order fails for the same reason — the driver, not the orders.
    expect(res.body.counts.assigned).toBe(0);
    expect(res.body.failed).toHaveLength(2);
    expect(res.body.failed[0].message).toMatch(/off shift/i);
  });

  it('counts a duplicated id once', async () => {
    const ids = await makeOrders(2);
    const res = await bulkAssign([ids[0], ids[0], ids[1]]);
    expect(res.body.counts.requested).toBe(2);
  });

  it('rejects an empty selection', async () => {
    const res = await bulkAssign([]);
    expect(res.status).toBe(400);
  });

  it('is operator-only', async () => {
    const ids = await makeOrders(1);
    const res = await api
      .post('/api/consignments/assign-bulk')
      .set(asDriver())
      .send({ consignmentIds: ids, driverId: ref.driverId });
    expect(res.status).toBe(403);
  });
});

/* ------------------------------------------------------------------ */

describe('creating a route', () => {
  it('plans a run and returns it in visiting order', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    expect(res.status).toBe(201);
    expect(res.body.stops).toHaveLength(4);
    // Sequence numbers are 1..n with no gaps — that is what the UI renders.
    expect(res.body.stops.map((s: { seq: number }) => s.seq)).toEqual([1, 2, 3, 4]);
    expect(new Set(res.body.stops.map((s: { consignmentId: string }) => s.consignmentId))).toEqual(
      new Set(ids),
    );
    expect(res.body.sequenceSource).toBe('OPTIMISED');
    expect(res.body.points.length).toBeGreaterThan(1);
    expect(res.body.distanceM).toBeGreaterThan(0);
    // Google Routes runs TRAFFIC_AWARE, so the totals account for live traffic.
    expect(res.body.trafficAware).toBe(true);
  });

  it('changes nothing about the orders themselves', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const before = await prisma.consignment.findMany({
      where: { id: { in: ids } },
      select: { id: true, status: true, driverId: true },
      orderBy: { id: 'asc' },
    });

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    // A route is a PLAN. It gates no status and demands no proof; if planning ever
    // starts moving orders, this is the test that says so.
    const after = await prisma.consignment.findMany({
      where: { id: { in: ids } },
      select: { id: true, status: true, driverId: true },
      orderBy: { id: 'asc' },
    });
    expect(after).toEqual(before);
  });

  it('draws the line through the start, so the depot is where the run begins', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    const [firstLat, firstLng] = res.body.points[0];
    expect(Math.abs(firstLat - START.lat)).toBeLessThan(0.03);
    expect(Math.abs(firstLng - START.lng)).toBeLessThan(0.03);
    // And every point is in Lahore, which catches a lat/lng swap.
    for (const [lat, lng] of res.body.points as [number, number][]) {
      expect(lat).toBeGreaterThan(31);
      expect(lat).toBeLessThan(32);
      expect(lng).toBeGreaterThan(74);
      expect(lng).toBeLessThan(75);
    }
  });

  it('honours an end location when one is given', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const end = { lat: 31.5497, lng: 74.3436, label: 'Yard' };
    const res = await createRoute(ids, { end });
    if (noEngine(res)) return;

    expect(res.body.end).toMatchObject({ label: 'Yard' });
    const [lastLat, lastLng] = res.body.points[res.body.points.length - 1];
    expect(Math.abs(lastLat - end.lat)).toBeLessThan(0.03);
    expect(Math.abs(lastLng - end.lng)).toBeLessThan(0.03);
  });

  it('gives a second route the next number and leaves the first alone', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const first = await createRoute(ids.slice(0, 2));
    if (noEngine(first)) return;
    await send(first.body.id);
    const second = await createRoute(ids.slice(2));
    expect(second.status, JSON.stringify(second.body)).toBe(201);

    const today = businessDate(new Date());
    expect(first.body).toMatchObject({ routeNo: 1, routeDate: today, meetDeadlines: false });
    expect(second.body).toMatchObject({ routeNo: 2, routeDate: today, meetDeadlines: false });
    expect(await saved(first.body.id)).toMatchObject({ status: 'ACTIVE', version: 1 });
    // The driver keeps Route 1, so he is not told that anything was cancelled.
    expect(vi.mocked(sendPush).mock.calls.flatMap(([m]) => m)).not.toContainEqual(
      expect.objectContaining({ data: expect.objectContaining({ kind: 'route-cancelled' }) }),
    );
  });

  it('gives two routes made at the same moment different numbers', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const both = await Promise.all([createRoute(ids.slice(0, 2)), createRoute(ids.slice(2))]);
    if (both.some(noEngine)) return;

    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(both.map((r) => r.body.routeNo).sort()).toEqual([1, 2]);
  });

  // An order is on one unfinished route at most, and this request cannot say "move it".
  it('refuses orders that are already on another route, and names it', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const first = await plannedRoute(ids.slice(0, 3), ref.driverId, {
      routeNo: 1,
      routeDate: businessToday(),
    });

    const res = await createRoute(ids.slice(2));

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.message).toMatch(/^1 order\(s\) are already on Route 1/);
    expect(stopIds(await saved(first))).toEqual(ids.slice(0, 3));
    expect(await prisma.route.count()).toBe(1);
  });

  it('saves the line with the route, in one piece', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    expect(res.body).toMatchObject({ version: 1, accurate: true });
    expect(res.body.durationS).toBeGreaterThan(0);
  });

  // Case 25: nothing is saved when the engine cannot plan, one address included.
  it('makes no route for one address either when the engine is down', async () => {
    const ids = await Promise.all([makeOrder(DROPS[0]), makeOrder(DROPS[0])]);
    await bulkAssign(ids);
    vi.spyOn(optimizer, 'optimiseTour').mockRejectedValue(new Error('down'));

    const res = await createRoute(ids);

    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(await prisma.route.count()).toBe(0);
  });

  it.each([
    ['BUDGET', /daily route planning limit/i],
    ['TIMEOUT', /ran out of time/i],
  ] as const)('says why when planning stops on %s', async (reason, text) => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    vi.spyOn(optimizer, 'optimiseTour').mockRejectedValue(
      new RoutingUnavailableError('no', undefined, reason),
    );

    const res = await createRoute(ids);

    expect(res.status).toBe(503);
    expect(res.body.error.message).toMatch(text);
    expect(res.body.error.message).toMatch(/nothing was saved/i);
  });

  it('is idempotent for a double-tapped Save', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const a = await createRoute(ids, { clientKey: 'tap-once' });
    if (noEngine(a)) return;
    const b = await createRoute(ids, { clientKey: 'tap-once' });

    expect(b.body.id).toBe(a.body.id);
    expect(await prisma.route.count({ where: { driverId: ref.driverId } })).toBe(1);
  });

  it('makes one route of a real double click too', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    const both = await Promise.all([
      createRoute(ids, { clientKey: 'twice' }),
      createRoute(ids, { clientKey: 'twice' }),
    ]);
    if (both.some(noEngine)) return;

    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(both[0].body.id).toBe(both[1].body.id);
    expect(await prisma.route.count()).toBe(1);
  });

  it('answers the second click with the route too when the first is saved just then', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);

    // The worst moment: the second click has just been told that its key is new.
    let first: { body: { id: string } } | undefined;
    const findByClientKey = routesRepo.findByClientKey;
    const lookUp = async (...args: Parameters<typeof findByClientKey>) => {
      const found = await findByClientKey(...args);
      first = await createRoute(ids, { clientKey: 'twice' });
      return found;
    };
    // Prisma's own promise type cannot be made by hand; the service only awaits it.
    vi.spyOn(routesRepo, 'findByClientKey').mockImplementationOnce(lookUp as never);
    const second = await createRoute(ids, { clientKey: 'twice' });
    if (noEngine(second)) return;

    expect(second.status, JSON.stringify(second.body.error)).toBe(201);
    expect(second.body.id).toBe(first!.body.id);
    expect(await prisma.route.count()).toBe(1);
  });

  it('refuses orders with no delivery pin, and names them', async () => {
    const pinned = await makeOrders(2);
    const unpinned = await makeOrder(null);
    await bulkAssign([...pinned, unpinned]);

    const res = await createRoute([...pinned, unpinned]);
    if (noEngine(res)) return;

    expect(res.status).toBe(409);
    // With fifty selected, "some cannot be routed" is useless — it must say which.
    expect(res.body.error.message).toMatch(/no delivery pin/i);
    expect(res.body.error.message).toMatch(/[A-Z]{3}-\d{8}-\d{4}/);
  });

  it('refuses orders belonging to someone else', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids, ref.driverBId);

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not assigned to/i);
  });

  // Plan, Problem 1: a Failed or Cancelled order leaves the route, so none can start on one.
  it.each(['FAILED', 'CANCELLED'] as const)('refuses a %s order, and names it', async (status) => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    // Once keeping its driver, once without one: neither is an "assign it first" matter.
    const kept = await prisma.consignment.update({ where: { id: ids[1] }, data: { status } });
    const bare = await prisma.consignment.update({
      where: { id: ids[2] },
      data: { status, driverId: null },
    });

    const res = await createRoute(ids);

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.message).toMatch(/^2 order\(s\) are marked Failed or Cancelled/);
    expect(res.body.error.message).toContain(kept.orderNo);
    expect(res.body.error.message).toContain(bare.orderNo);
    expect(await prisma.route.count()).toBe(0);
  });

  /** Runs while the engine is working: after the checks and before anything is saved. */
  function whilePlanning(act: () => Promise<unknown>) {
    const real = optimizer.optimiseTour;
    vi.spyOn(optimizer, 'optimiseTour').mockImplementationOnce(async (...args) => {
      await act();
      return real(...args);
    });
  }

  // Plan, Problem 3: "If anything fails or changed meanwhile, nothing is saved."
  it.each([
    ['was cancelled', { status: 'CANCELLED' }],
    ['was delivered', { status: 'DELIVERED' }],
    ['went back to the queue', { status: 'UNASSIGNED', driverId: null }],
    ['got another address', { receiverLat: 31.6 }],
  ] as const)('saves nothing when an order %s while planning', async (_, data) => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    let orderNo = '';
    whilePlanning(async () => {
      ({ orderNo } = await prisma.consignment.update({ where: { id: ids[1] }, data }));
    });

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.message).toContain(orderNo);
    expect(await prisma.route.count()).toBe(0);
  });

  it('saves nothing when a colleague routed one of the orders meanwhile', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    whilePlanning(() => plannedRoute([ids[3]]));

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(await prisma.route.count()).toBe(1);
  });

  it('saves nothing when the driver went home meanwhile', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    whilePlanning(() =>
      prisma.driver.update({ where: { id: ref.driverId }, data: { onShift: false } }),
    );

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/off shift/i);
    expect(await prisma.route.count()).toBe(0);
  });

  it('leaves when the pickup opens, or now when it is open already', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    const opens = new Date(Date.now() + 5 * 3_600_000);
    await prisma.consignment.update({
      where: { id: ids[1] },
      data: { pickupAfter: opens, pickupBefore: opens },
    });
    const spy = vi.spyOn(optimizer, 'optimiseTour');

    const res = await createRoute(ids);
    if (noEngine(res)) return;

    expect(spy.mock.calls[0][3]).toMatchObject({ departAt: opens, deadlines: null });
  });

  it('refuses an off-shift driver', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    await prisma.driver.update({ where: { id: ref.driverId }, data: { onShift: false } });

    const res = await createRoute(ids);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/off shift/i);
  });

  it('rejects a start location that is not a real place', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    // (0,0) is the Gulf of Guinea — what a failed geocode leaves behind.
    const res = await createRoute(ids, { start: { lat: 0, lng: 0 } });
    expect(res.status).toBe(400);
  });

  it('needs at least two stops to be a route', async () => {
    const ids = await makeOrders(1);
    await bulkAssign(ids);
    const res = await createRoute(ids);
    expect(res.status).toBe(400);
  });

  it('is operator-only', async () => {
    const res = await api
      .post('/api/routes')
      .set(asDriver())
      .send({ driverId: ref.driverId, consignmentIds: ['a', 'b'], start: START });
    expect(res.status).toBe(403);
  });
});

/* ------------------------------------------------------------------ */

describe('reading a route', () => {
  it('is what the DRIVERS tab loads', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const created = await createRoute(ids);
    if (noEngine(created)) return;

    const res = await routesOf();

    expect(res.status).toBe(200);
    expect(res.body.routes).toHaveLength(1);
    expect(res.body.routes[0].id).toBe(created.body.id);
    expect(res.body.routes[0].stops).toHaveLength(4);
    expect(res.body.routes[0].points.length).toBeGreaterThan(1);
    expect(res.body.nextRouteNo).toBe(2);
  });

  it('answers an empty list for a driver with no plan, not 404', async () => {
    const res = await routesOf(ref.driverBId);
    // The tab asks this constantly; "no plan" is an answer, not an error.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ routes: [], nextRouteNo: 1 });
  });

  it('lists every unfinished route and those finished today, but no cancelled one', async () => {
    const ids = await makeOrders();
    const today = businessToday();
    const yesterday = dayValue(addDays(dayOf(today), -1));
    const route = (i: number, data: Partial<Prisma.RouteUncheckedCreateInput>) =>
      plannedRoute([ids[i]], ref.driverId, { routeDate: today, ...data });

    const done = await route(0, { routeNo: 1, status: 'COMPLETED' });
    await route(1, { routeNo: 3, status: 'SUPERSEDED' });
    const open = await route(2, { routeNo: 2 });
    const old = await route(3, { routeNo: 7, routeDate: yesterday });
    const finishedBefore = await plannedRoute([], ref.driverId, {
      routeNo: 6,
      routeDate: yesterday,
      status: 'COMPLETED',
    });
    await prisma.$executeRaw`
      UPDATE routes SET "updatedAt" = "updatedAt" - interval '2 days' WHERE id = ${finishedBefore}
    `;

    const res = await routesOf();

    const listed = res.body.routes as { id: string; routeNo: number; routeDate: string }[];
    expect(listed.map((r) => r.id)).toEqual([old, open, done]);
    expect(listed[0]).toMatchObject({ routeNo: 7, routeDate: dayOf(yesterday) });
    // Route 3 was cancelled. Its number stays used, and yesterday's do not count.
    expect(res.body.nextRouteNo).toBe(4);
  });

  it('shows a route from before routes had numbers as Route 1 of the day it was made', async () => {
    const ids = await makeOrders(1);
    await plannedRoute(ids);

    const { body } = await routesOf();

    expect(body.routes[0]).toMatchObject({ routeNo: 1, routeDate: businessDate(new Date()) });
  });

  it('gives each stop the client’s own number', async () => {
    const [id] = await makeOrders(1);
    await prisma.consignment.update({ where: { id }, data: { clientReference: 'EXT-9' } });
    await plannedRoute([id]);

    expect((await routesOf()).body.routes[0].stops[0].clientReference).toBe('EXT-9');
  });

  it('flags a stop whose order was taken by another driver', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const created = await createRoute(ids);
    if (noEngine(created)) return;

    await prisma.consignment.update({
      where: { id: ids[0] },
      data: { driverId: ref.driverBId },
    });

    const res = await routesOf();
    const stop = res.body.routes[0].stops.find(
      (s: { consignmentId: string }) => s.consignmentId === ids[0],
    );

    // Flagged for a human — the route must not silently rewrite itself.
    expect(stop.issues).toContain('reassigned');
    expect(res.body.routes[0].needsReview).toBe(true);
  });

  it('flags a delivery address that moved after planning', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const created = await createRoute(ids);
    if (noEngine(created)) return;

    // Across town — far beyond the drift tolerance.
    await prisma.consignment.update({
      where: { id: ids[0] },
      data: { receiverLat: 31.62, receiverLng: 74.44 },
    });

    const res = await routesOf();
    const stop = res.body.routes[0].stops.find(
      (s: { consignmentId: string }) => s.consignmentId === ids[0],
    );

    // Only the snapshot makes this detectable: the old coordinate exists nowhere
    // else once the consignment is updated.
    expect(stop.issues).toContain('address-moved');
  });

  it('flags a delivered stop without disturbing the rest', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const created = await createRoute(ids);
    if (noEngine(created)) return;

    await prisma.consignment.update({
      where: { id: ids[0] },
      data: { status: 'DELIVERED' },
    });

    const res = await routesOf();
    expect(res.body.routes[0].stops).toHaveLength(4);
    const stop = res.body.routes[0].stops.find(
      (s: { consignmentId: string }) => s.consignmentId === ids[0],
    );
    expect(stop.issues).toContain('delivered');
  });

  it('is operator-only', async () => {
    const res = await api.get(`/api/routes/driver/${ref.driverId}`).set(asDriver());
    expect(res.status).toBe(403);
  });
});

/* ------------------------------------------------------------------ */

describe('reordering', () => {
  async function planned() {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const created = await createRoute(ids);
    return created;
  }

  it('applies the operator’s order exactly', async () => {
    const created = await planned();
    if (noEngine(created)) return;

    const current = created.body.stops.map((s: { consignmentId: string }) => s.consignmentId);
    const reversed = [...current].reverse();

    const res = await api
      .patch(`/api/routes/${created.body.id}/sequence`)
      .set(auth())
      .send({ consignmentIds: reversed, version: created.body.version });

    expect(res.status).toBe(200);
    expect(res.body.stops.map((s: { consignmentId: string }) => s.consignmentId)).toEqual(reversed);
    expect(res.body.stops.map((s: { seq: number }) => s.seq)).toEqual([1, 2, 3, 4]);
    // A hand-made order must never be silently re-optimised later.
    expect(res.body.sequenceSource).toBe('MANUAL');
  });

  it('redraws the line to match the new order', async () => {
    const created = await planned();
    if (noEngine(created)) return;

    const reversed = [...created.body.stops]
      .map((s: { consignmentId: string }) => s.consignmentId)
      .reverse();

    const res = await api
      .patch(`/api/routes/${created.body.id}/sequence`)
      .set(auth())
      .send({ consignmentIds: reversed, version: created.body.version });

    // No engine call without `recalculate`: the line is straight segments through the
    // new order, flagged not `accurate`, and the totals are the last calculation's.
    expect(res.body.accurate).toBe(false);
    expect(res.body.points.length).toBeGreaterThan(1);
    expect(res.body.distanceM).toBeGreaterThan(0);
  });

  it('refuses a list that adds or drops a stop', async () => {
    const created = await planned();
    if (noEngine(created)) return;

    const ids = created.body.stops.map((s: { consignmentId: string }) => s.consignmentId);

    const res = await api
      .patch(`/api/routes/${created.body.id}/sequence`)
      .set(auth())
      .send({ consignmentIds: ids.slice(0, 3), version: created.body.version });

    // Dragging a row must not become a way to change what the driver carries.
    expect(res.status).toBe(400);
  });

  it('refuses a stale version, so two dispatchers cannot both win', async () => {
    const created = await planned();
    if (noEngine(created)) return;

    const ids = created.body.stops.map((s: { consignmentId: string }) => s.consignmentId);
    const first = await api
      .patch(`/api/routes/${created.body.id}/sequence`)
      .set(auth())
      .send({ consignmentIds: [...ids].reverse(), version: created.body.version });
    expect(first.status).toBe(200);

    const second = await api
      .patch(`/api/routes/${created.body.id}/sequence`)
      .set(auth())
      .send({ consignmentIds: ids, version: created.body.version });

    expect(second.status).toBe(409);
    expect(second.body.error.message).toMatch(/changed while you were editing/i);
    // The console reads the route again by itself; a page reload would lose the open window.
    expect(second.body.error.message).not.toMatch(/reload|refresh/i);
  });
});

/* ------------------------------------------------------------------ */

describe('re-optimise', () => {
  it('proposes an order and changes nothing', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const created = await createRoute(ids);
    if (noEngine(created)) return;

    const before = created.body.stops.map((s: { consignmentId: string }) => s.consignmentId);

    const res = await api.post(`/api/routes/${created.body.id}/optimise`).set(auth());

    expect(res.status).toBe(200);
    expect(res.body.consignmentIds).toHaveLength(4);
    expect(res.body.saves).toHaveProperty('durationS');

    // A preview. Accepting it is a separate, deliberate reorder.
    const after = await routesOf();
    expect(after.body.routes[0].stops.map((s: { consignmentId: string }) => s.consignmentId)).toEqual(
      before,
    );
  });

  it('can be accepted by feeding it straight back to the reorder endpoint', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const created = await createRoute(ids);
    if (noEngine(created)) return;

    const preview = await api.post(`/api/routes/${created.body.id}/optimise`).set(auth());

    const applied = await api
      .patch(`/api/routes/${created.body.id}/sequence`)
      .set(auth())
      .send({ consignmentIds: preview.body.consignmentIds, version: preview.body.version });

    expect(applied.status).toBe(200);
    expect(applied.body.stops.map((s: { consignmentId: string }) => s.consignmentId)).toEqual(
      preview.body.consignmentIds,
    );
  });
});

/* ------------------------------------------------------------------ */

/**
 * Plan, Problem 1: a Failed or Cancelled order leaves the route although it keeps its
 * driver for the record; a delivered one stays and counts as done.
 *
 * Plans are written straight into the database, so none of this needs an engine, and
 * statuses are set there too: how an order gets closed off is not this module's rule.
 */
describe('orders closed off under a plan', () => {
  it('drops the Failed and Cancelled stops and closes the numbering', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await setStatus(ids[0], 'FAILED');
    await setStatus(ids[2], 'CANCELLED');

    await dropStopsForOrders([ids[0], ids[2]]);

    expect(await saved(routeId)).toEqual({
      status: 'ACTIVE',
      version: 2,
      stops: [
        { consignmentId: ids[1], seq: 1 },
        { consignmentId: ids[3], seq: 2 },
      ],
    });
    // The plan let go of them; the record of who had them stays.
    const failed = await prisma.consignment.findUniqueOrThrow({ where: { id: ids[0] } });
    expect(failed).toMatchObject({ status: 'FAILED', driverId: ref.driverId });
  });

  it('keeps a delivered stop and counts it as done', async () => {
    const ids = await makeOrders(3);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await setStatus(ids[0], 'DELIVERED');

    await dropStopsForOrders(ids);

    // Nothing qualified, so the plan was not touched at all.
    const after = await saved(routeId);
    expect(after.version).toBe(1);
    expect(after.stops.map((s) => s.consignmentId)).toEqual(ids);

    const res = await routesOf();
    expect(res.body.routes[0].progress).toEqual({ delivered: 1, total: 3, pickedUp: 1 });
    expect(res.body.routes[0].nextSeq).toBe(2);
  });

  it('drops a delivered order that was given to another driver', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await prisma.consignment.update({
      where: { id: ids[0] },
      data: { status: 'DELIVERED', driverId: ref.driverBId },
    });

    await dropStopsForOrders([ids[0]]);

    expect((await saved(routeId)).stops).toEqual([{ consignmentId: ids[1], seq: 1 }]);
  });

  it('retires the plan when its last stop is closed off', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    await setStatus(ids[0], 'FAILED');
    await setStatus(ids[1], 'CANCELLED');

    await dropStopsForOrders(ids);

    expect(await saved(routeId)).toMatchObject({ status: 'SUPERSEDED', stops: [] });
    const phone = await api.get('/api/routes/me').set(asDriver());
    expect(phone.body.data).toBeNull();
  });

  it('leaves other drivers’ plans alone, and never throws for an id it does not know', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids.slice(0, 2));
    await bulkAssign(ids.slice(2), ref.driverBId);
    const mine = await plannedRoute(ids.slice(0, 2));
    const theirs = await plannedRoute(ids.slice(2), ref.driverBId);
    await setStatus(ids[0], 'CANCELLED');

    await expect(dropStopsForOrders([ids[0], ids[0], 'no-such-order'])).resolves.toBeUndefined();

    expect((await saved(mine)).stops).toEqual([{ consignmentId: ids[1], seq: 1 }]);
    expect(await saved(theirs)).toMatchObject({ version: 1, status: 'ACTIVE' });
  });

  it.each(['FAILED', 'CANCELLED'] as const)('never sends the phone a %s order', async (status) => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    await setStatus(ids[0], 'DELIVERED');
    await setStatus(ids[1], status);

    // The stop is still on the plan here, as it would be if dropping it had failed:
    // the phone reads the snapshot, so it must be filtered on its own.
    const read = async () => {
      const res = await api.get('/api/routes/me').set(asDriver());
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const data = res.body.data as {
        progress: unknown;
        nextSeq: number | null;
        stops: { seq: number; consignmentId: string; status: string }[];
      };
      expect(data.stops.map((s) => [s.seq, s.consignmentId, s.status])).toEqual([
        [1, ids[0], 'DELIVERED'],
        [2, ids[2], 'ASSIGNED'],
        [3, ids[3], 'ASSIGNED'],
      ]);
      expect(data.progress).toEqual({ delivered: 1, total: 3, pickedUp: 1 });
      expect(data.nextSeq).toBe(2);
    };
    await read();

    await dropStopsForOrders([ids[1]]);
    await read();
  });

  const onThePhone = async () => {
    const res = await api.get('/api/routes/me').set(asDriver());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return (res.body.data.stops as { consignmentId: string }[]).map((s) => s.consignmentId);
  };

  /** What an operator does with Change status. */
  const override = async (id: string, status: string) => {
    const res = await api
      .post('/api/consignments/override-status')
      .set(auth())
      .send({ consignmentIds: [id], status, reason: 'Corrected', driverId: ref.driverId });
    expect(res.body.updated, JSON.stringify(res.body)).toEqual([id]);
  };

  it.each(['FAILED', 'CANCELLED', 'UNASSIGNED'])(
    'does not put an order back on the phone by itself when it is restarted after %s',
    async (status) => {
      const ids = await makeOrders(3);
      await bulkAssign(ids);
      const routeId = await plannedRoute(ids);
      await send(routeId);

      await override(ids[1], status);
      await override(ids[1], 'ASSIGNED');

      expect(await onThePhone()).toEqual([ids[0], ids[2]]);
      expect((await saved(routeId)).stops.map((s) => s.consignmentId)).toEqual([ids[0], ids[2]]);
    },
  );

  it('nor one that had already been taken off the plan but not off the phone', async () => {
    const ids = await makeOrders(3);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    const removed = await api.delete(`/api/routes/${routeId}/stops/${ids[1]}?version=1`).set(auth());
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    // Until a resend the phone keeps what it was sent.
    expect(await onThePhone()).toEqual(ids);
    const { version } = await saved(routeId);

    await override(ids[1], 'FAILED');
    await override(ids[1], 'ASSIGNED');

    expect(await onThePhone()).toEqual([ids[0], ids[2]]);
    // The plan itself had nothing to drop.
    expect((await saved(routeId)).version).toBe(version);
  });

  /** Orders a customer called off before that was a status, and the one-time file for them. */
  const backfill = async (...ids: string[]) => {
    await prisma.consignmentNote.createMany({
      data: ids.map((consignmentId) => ({
        consignmentId,
        kind: 'CANCELLATION',
        body: 'Called off',
        contactName: 'Sana',
        contactChannel: 'PHONE',
        statusAtWrite: 'ASSIGNED' as const,
        authorUserId: 'someone',
        authorName: 'Dispatch Dana',
        authorRole: 'operator',
      })),
    });
    const sql = readFileSync(new URL('../prisma/sql/backfillCancelled.sql', import.meta.url), 'utf8');
    // Twice: every SQL file must be safe to run again.
    await prisma.$executeRawUnsafe(sql);
    await prisma.$executeRawUnsafe(sql);
  };

  it('is completed by the backfill when the called-off order was all that was left', async () => {
    const ids = await makeOrders(3);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    for (const id of ids.slice(0, 2)) await setStatus(id, 'DELIVERED', { deliveredAt: new Date() });

    await backfill(ids[2]);

    // Nothing replaces a route any more: left open, the phone would list it for ever.
    expect(await saved(routeId)).toMatchObject({ status: 'COMPLETED', version: 2 });
    expect((await phoneRoutes())[0]).toMatchObject({ id: routeId, status: 'COMPLETED', nextSeq: null });
  });

  it('is cleaned up by the one-time backfill of old cancellations', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const mine = await plannedRoute(ids.slice(0, 3));
    await send(mine);
    const only = await plannedRoute(ids.slice(3), ref.driverBId);

    await backfill(ids[1], ids[3]);

    expect(await saved(mine)).toEqual({
      status: 'ACTIVE',
      version: 2,
      stops: [
        { consignmentId: ids[0], seq: 1 },
        { consignmentId: ids[2], seq: 2 },
      ],
    });
    expect(await saved(only)).toMatchObject({ status: 'SUPERSEDED', stops: [] });

    await override(ids[1], 'ASSIGNED');
    expect(await onThePhone()).toEqual([ids[0], ids[2]]);
  });

  it('gives the phone an empty run, not an unknown status, when every order is closed off', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    await send(await plannedRoute(ids));
    await setStatus(ids[0], 'FAILED');
    await setStatus(ids[1], 'CANCELLED');

    const res = await api.get('/api/routes/me').set(asDriver());

    expect(res.status).toBe(200);
    expect(res.body.data.stops).toEqual([]);
    expect(res.body.data.progress).toEqual({ delivered: 0, total: 0, pickedUp: 0 });
    expect(res.body.data.nextSeq).toBeNull();
  });
});

/* ------------------------------------------------------------------ */

describe('clearing by driver', () => {
  // Plan, Problem 3: "Cancel works by route, not by driver."
  it('is gone, because it would take every route the driver has', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);

    const res = await api.delete(`/api/routes/driver/${ref.driverId}`).set(auth());

    expect(res.status).toBe(404);
    expect((await saved(routeId)).status).toBe('ACTIVE');
  });
});

/* ------------------------------------------------------------------ */

describe('stops that go by themselves', () => {
  const changedSinceSent = async (routeId: string) => {
    const routes = (await routesOf()).body.routes as { id: string; changedSinceSent: boolean }[];
    return routes.find((r) => r.id === routeId)!.changedSinceSent;
  };

  const twoRoutes = async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const one = await plannedRoute(ids.slice(0, 2));
    const two = await plannedRoute(ids.slice(2));
    return { ids, one, two };
  };

  const takeOff = (ids: string[], except?: string) =>
    prisma.$transaction((tx) => routesRepo.takeOffRoutesTx(tx, ids, except));

  it('needs no resend when an order goes to another driver', async () => {
    const ids = await makeOrders(3);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    await bulkAssign([ids[1]], ref.driverBId);

    expect((await phoneRoute()).stops.map((s: { consignmentId: string }) => s.consignmentId)).toEqual(
      [ids[0], ids[2]],
    );
    expect((await saved(routeId)).version).toBe(2);
    expect(await changedSinceSent(routeId)).toBe(false);
  });

  it('still asks for a resend when the plan had changed before that', async () => {
    const ids = await makeOrders(3);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    await api
      .patch(`/api/routes/${routeId}/sequence`)
      .set(auth())
      .send({ consignmentIds: [...ids].reverse(), version: 1 })
      .expect(200);

    await bulkAssign([ids[1]], ref.driverBId);

    expect(await changedSinceSent(routeId)).toBe(true);
  });

  it('completes a route when its last open stop goes and the rest is delivered', async () => {
    const ids = await makeOrders(3);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await setStatus(ids[0], 'DELIVERED');
    await setStatus(ids[1], 'DELIVERED');
    await setStatus(ids[2], 'CANCELLED');

    await dropStopsForOrders([ids[2]]);

    expect(await saved(routeId)).toMatchObject({
      status: 'COMPLETED',
      stops: [{ consignmentId: ids[0] }, { consignmentId: ids[1] }],
    });
  });

  it('completes a route on its last delivery, and only that route', async () => {
    const { ids, one, two } = await twoRoutes();
    const before = await prisma.route.findUniqueOrThrow({ where: { id: one } });
    await setStatus(ids[0], 'DELIVERED');
    await dropStopsForOrders([ids[0]]);
    expect(await saved(one)).toMatchObject({ status: 'ACTIVE', version: 1 });

    await setStatus(ids[1], 'DELIVERED');
    await dropStopsForOrders([ids[1]]);

    // The stops stay: they say what was done. When it finished is `updatedAt`.
    expect(await saved(one)).toMatchObject({ status: 'COMPLETED', version: 1 });
    expect((await saved(one)).stops).toHaveLength(2);
    const after = await prisma.route.findUniqueOrThrow({ where: { id: one } });
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(Math.abs(after.updatedAt.getTime() - Date.now())).toBeLessThan(60_000);
    expect((await saved(two)).status).toBe('ACTIVE');
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('never opens a completed route again', async () => {
    const ids = await makeOrders(1);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids, ref.driverId, { status: 'COMPLETED' });

    await dropStopsForOrders(ids);

    expect(await saved(routeId)).toMatchObject({ status: 'COMPLETED', version: 1 });
  });

  it('takes orders off every other route, and out of what the phone was sent', async () => {
    const { ids, one, two } = await twoRoutes();
    await send(one);

    const off = await takeOff([ids[0], ids[2]]);

    expect(off.sort((a, b) => (a.routeId === one ? -1 : 1))).toEqual([
      expect.objectContaining({ routeId: one, driverId: ref.driverId, sent: true, removed: 1 }),
      expect.objectContaining({ routeId: two, driverId: ref.driverId, sent: false, removed: 0 }),
    ]);
    expect(await saved(one)).toMatchObject({
      version: 2,
      stops: [{ consignmentId: ids[1], seq: 1 }],
    });
    expect(await saved(two)).toMatchObject({
      version: 2,
      stops: [{ consignmentId: ids[3], seq: 1 }],
    });
    // The same driver keeps the order, so only the sent copy can say it left Route 1.
    expect(stopIds(await phoneRoute())).toEqual([ids[1]]);
    expect(await changedSinceSent(one)).toBe(false);
  });

  it('leaves the route it is told to leave', async () => {
    const { ids, one, two } = await twoRoutes();

    const off = await takeOff([ids[0], ids[2]], one);

    expect(off.map((r) => r.routeId)).toEqual([two]);
    expect((await saved(one)).stops).toHaveLength(2);
  });

  it('finds an order that is left in the sent copy only', async () => {
    const { ids, one } = await twoRoutes();
    await send(one);
    await api.delete(`/api/routes/${one}/stops/${ids[0]}?version=1`).set(auth()).expect(200);
    expect(stopIds(await phoneRoute())).toEqual([ids[0], ids[1]]);

    const off = await takeOff([ids[0]]);

    expect(off).toEqual([expect.objectContaining({ routeId: one, removed: 1 })]);
    expect(stopIds(await phoneRoute())).toEqual([ids[1]]);
  });

  it('closes a route that is left with nothing', async () => {
    const { ids, one } = await twoRoutes();
    await takeOff(ids.slice(0, 2));
    expect(await saved(one)).toMatchObject({ status: 'SUPERSEDED', stops: [] });
  });
});

/* ------------------------------------------------------------------ */

describe('removing one stop', () => {
  const remove = (routeId: string, id: string, version = 1) =>
    api.delete(`/api/routes/${routeId}/stops/${id}?version=${version}`).set(auth());

  it('closes the numbering and leaves the order with its driver', async () => {
    const ids = await makeOrders();
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);

    const res = await remove(routeId, ids[1]);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await saved(routeId)).toMatchObject({
      version: 2,
      stops: [
        { consignmentId: ids[0], seq: 1 },
        { consignmentId: ids[2], seq: 2 },
        { consignmentId: ids[3], seq: 3 },
      ],
    });
    const order = await prisma.consignment.findUniqueOrThrow({ where: { id: ids[1] } });
    expect(order).toMatchObject({ driverId: ref.driverId, status: 'ASSIGNED' });
  });

  it('refuses a stale version, an order that is not there, and the last stop', async () => {
    const ids = await makeOrders(3);
    const routeId = await plannedRoute(ids.slice(0, 2));

    expect((await remove(routeId, ids[0], 9)).status).toBe(409);
    expect((await remove(routeId, ids[2])).status).toBe(404);
    // Neither of those counted as a change.
    expect((await saved(routeId)).version).toBe(1);

    await remove(routeId, ids[0]).expect(200);
    const last = await remove(routeId, ids[1], 2);
    expect(last.status).toBe(409);
    expect(last.body.error.message).toMatch(/cancel the route instead/i);
  });

  it('completes the route when only delivered stops are left', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    await setStatus(ids[0], 'DELIVERED');

    const res = await remove(routeId, ids[1]);

    expect(res.body.status, JSON.stringify(res.body)).toBe('COMPLETED');
    // It cannot be sent again, so the phone drops the stop here. It is a normal job now.
    expect((await phoneRoutes()).map(stopIds)).toEqual([[ids[0]]]);
  });
});

/* ------------------------------------------------------------------ */

describe('sending', () => {
  const TOKEN = 'ExponentPushToken[routes-test]';
  beforeEach(() =>
    prisma.user.updateMany({ where: { driverId: ref.driverId }, data: { pushToken: TOKEN } }),
  );

  /** Route messages only: assigning the orders announced them as jobs. */
  const told = () =>
    vi
      .mocked(sendPush)
      .mock.calls.flatMap(([messages]) => messages)
      .filter((m) => m.data?.kind.startsWith('route-'));

  it('tells the driver once, however often Send is pressed', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids, ref.driverId, {
      routeNo: 2,
      routeDate: businessToday(),
    });

    const [a, b] = await Promise.all([send(routeId), send(routeId)]);
    const again = await send(routeId);

    await vi.waitFor(() => expect(told()).not.toHaveLength(0));
    // Pushes are detached, so give a second one the time to arrive.
    await new Promise((done) => setTimeout(done, 200));
    expect(told()).toHaveLength(1);
    expect(told()[0]).toMatchObject({
      title: 'Route 2: 2 stops',
      body: 'Pickup at Sundar Depot',
      data: { kind: 'route-assigned', routeId },
    });
    // The second one changed nothing, not even the time of sending.
    expect(a.body.route.sent).toEqual(b.body.route.sent);
    expect(again.body.route.sent).toEqual(a.body.route.sent);
  });

  it('tells him again after a change, and remembers when he first had it', async () => {
    const ids = await makeOrders(3);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    const first = await prisma.route.findUniqueOrThrow({ where: { id: routeId } });
    await api
      .patch(`/api/routes/${routeId}/sequence`)
      .set(auth())
      .send({ consignmentIds: [...ids].reverse(), version: 1 })
      .expect(200);

    await send(routeId);

    await vi.waitFor(() => expect(told()).toHaveLength(2));
    expect(told()[1]).toMatchObject({
      title: 'Route 1 updated',
      data: { kind: 'route-updated', routeId },
    });
    const after = await prisma.route.findUniqueOrThrow({ where: { id: routeId } });
    expect(first.firstSentAt).toEqual(first.sentAt);
    expect(after.firstSentAt).toEqual(first.firstSentAt);
    expect(after.sentAt!.getTime()).toBeGreaterThan(first.sentAt!.getTime());
  });

  it('refuses a route that is closed', async () => {
    const ids = await makeOrders(1);
    const routeId = await plannedRoute(ids, ref.driverId, { status: 'COMPLETED' });
    const res = await api.post(`/api/routes/${routeId}/send`).set(auth());
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/already closed/i);
  });
});

/* ------------------------------------------------------------------ */

describe('delivery times', () => {
  const HOUR = 3_600_000;
  /** An engine that visits in the order given and reaches stop n after n hours. */
  function engine(name: 'optimiseTour' | 'fixedTour', unplaced: number[] = []) {
    return vi
      .spyOn(optimizer, name)
      .mockImplementation(async (start: LatLng, stops: LatLng[]) => ({
        order: stops.map((_, i) => i),
        points: [start, ...stops].map((p): [number, number] => [p.lat, p.lng]),
        distanceM: 5000,
        durationS: 600,
        arrivals: stops.map((_, i) =>
          unplaced.includes(i) ? null : new Date(Date.now() + (i + 1) * HOUR),
        ),
        unplaced,
      }));
  }
  const optionsOf = (spy: ReturnType<typeof engine>, call = 0) =>
    spy.mock.calls[call][3] as optimizer.TourOptions;

  const due = (id: string, inHours: number, data: Prisma.ConsignmentUpdateInput = {}) =>
    prisma.consignment.update({
      where: { id },
      data: {
        // The four times have to stay in order.
        pickupAfter: new Date(Date.now() - HOUR),
        pickupBefore: new Date(Date.now() - HOUR),
        deliverAfter: new Date(Date.now() - HOUR),
        deliverBefore: new Date(Date.now() + inHours * HOUR),
        ...data,
      },
    });

  const planned = async (n = 3, data: Partial<Prisma.RouteUncheckedCreateInput> = {}) => {
    const ids = await makeOrders(n);
    await bulkAssign(ids);
    await prisma.consignment.updateMany({ data: { pickupAfter: new Date(Date.now() - HOUR) } });
    return { ids, routeId: await plannedRoute(ids, ref.driverId, data) };
  };

  /** A route whose saved line and totals belong to the order it has. */
  const calculated = {
    plannedLine: [[START.lat, START.lng], [DROPS[0].lat, DROPS[0].lng]],
    plannedDistanceM: 9000,
    plannedDurationS: 900,
    calculatedVersion: 1,
    calculatedAt: new Date(Date.now() - HOUR),
  };

  const optimise = (routeId: string, body?: object) =>
    api.post(`/api/routes/${routeId}/optimise`).set(auth()).send(body);
  const recalculate = (routeId: string, version = 1) =>
    api.post(`/api/routes/${routeId}/recalculate`).set(auth()).send({ version });

  it('gives the optimiser the deadlines only when asked to meet them', async () => {
    const { ids, routeId } = await planned(3, { meetDeadlines: true });
    const { deliverBefore } = await due(ids[1], 6);
    const spy = engine('optimiseTour');

    const own = await optimise(routeId);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.meetDeadlines).toBe(true);
    expect(optionsOf(spy).deadlines![1]).toEqual(deliverBefore);
    expect(optionsOf(spy).departAt).toBeNull();

    const fastest = await optimise(routeId, { meetDeadlines: false });
    expect(fastest.body.meetDeadlines).toBe(false);
    expect(optionsOf(spy, 1).deadlines).toBeNull();
    // A preview: the route keeps its own choice.
    expect((await routesOf()).body.routes[0].meetDeadlines).toBe(true);
  });

  it('uses the earliest deadline at an address, and judges each order by its own', async () => {
    const ids = await Promise.all([makeOrder(DROPS[0]), makeOrder(DROPS[0]), makeOrder(DROPS[1])]);
    await bulkAssign(ids);
    const route = await prisma.route.create({
      data: {
        driverId: ref.driverId,
        startLat: START.lat,
        startLng: START.lng,
        stops: {
          create: [0, 0, 1].map((d, i) => ({
            consignmentId: ids[i],
            seq: i + 1,
            plannedLat: DROPS[d].lat,
            plannedLng: DROPS[d].lng,
          })),
        },
      },
    });
    await due(ids[0], 20);
    const early = await due(ids[1], 0.5, { clientReference: 'EXT-1' });
    const spy = engine('optimiseTour');

    const res = await optimise(route.id, { meetDeadlines: true });

    expect(spy.mock.calls[0][1]).toHaveLength(2);
    expect(optionsOf(spy).deadlines![0]).toEqual(early.deliverBefore);
    expect(res.body.late).toEqual([
      {
        consignmentId: ids[1],
        orderNo: early.orderNo,
        clientReference: 'EXT-1',
        arrivesAt: expect.any(String),
        dueAt: early.deliverBefore.toISOString(),
      },
    ]);
  });

  it('names the stops the optimiser could not place, and keeps them', async () => {
    const { ids, routeId } = await planned();
    engine('optimiseTour', [2]);

    const res = await optimise(routeId);

    expect(res.body.consignmentIds).toEqual(ids);
    expect(res.body.unplaced).toEqual([expect.objectContaining({ consignmentId: ids[2] })]);
  });

  it('plans only the work ahead of a route already begun', async () => {
    const { ids, routeId } = await planned(4, calculated);
    for (const id of [ids[0], ids[2], ids[3]]) await setStatus(id, 'PICKED_UP');
    const spy = engine('optimiseTour');
    expect((await optimise(routeId)).body.saves).toEqual({ distanceM: 4000, durationS: 300 });
    spy.mockClear();

    await setStatus(ids[1], 'DELIVERED', { deliveredAt: new Date() });
    const res = await optimise(routeId);

    // On from the door delivered to last, and the finished stop is not sent again.
    expect(spy.mock.calls[0][0]).toEqual(DROPS[1]);
    expect(spy.mock.calls[0][1]).toEqual([DROPS[0], DROPS[2], DROPS[3]]);
    // It keeps the rest as it is, so there is nothing to move.
    expect(res.body).toMatchObject({ unchanged: true, consignmentIds: ids });
    // The saved km and time are those of the whole route, so there is no saving to name.
    expect(res.body.current).toEqual({ distanceM: null, durationS: null });
    expect(res.body.saves).toEqual({ distanceM: null, durationS: null });

    // After a Recalculate they are those of the work ahead again.
    engine('fixedTour');
    expect((await recalculate(routeId)).status).toBe(200);
    expect((await optimise(routeId)).body.saves).toEqual({ distanceM: 0, durationS: 0 });
  });

  // Case 10 makes this an everyday case: stops move to another route, and the totals that
  // are left behind include the drive to them.
  it.each<[string, (routeId: string, ids: string[]) => Promise<unknown>]>([
    ['moved to another route', async (_, ids) => {
      await prisma.$transaction((tx) => routesRepo.takeOffRoutesTx(tx, [ids[3]]));
    }],
    ['taken off by hand', (routeId, ids) =>
      api.delete(`/api/routes/${routeId}/stops/${ids[3]}?version=1`).set(auth()).expect(200)],
    ['put in another order', (routeId, ids) =>
      api
        .patch(`/api/routes/${routeId}/sequence`)
        .set(auth())
        .send({ consignmentIds: [...ids].reverse(), version: 1 })
        .expect(200)],
  ])('names no saving once stops were %s, until a Recalculate', async (_, change) => {
    const { ids, routeId } = await planned(4, calculated);
    engine('optimiseTour');
    engine('fixedTour');
    await change(routeId, ids);

    const res = await optimise(routeId);
    expect(res.body.current).toEqual({ distanceM: null, durationS: null });
    expect(res.body.saves).toEqual({ distanceM: null, durationS: null });

    expect((await recalculate(routeId, 2)).status).toBe(200);
    expect((await optimise(routeId)).body).toMatchObject({
      current: { distanceM: 5000, durationS: 600 },
      saves: { distanceM: 0, durationS: 0 },
    });
  });

  it('says the order is the best one although a stop was delivered out of turn', async () => {
    const { ids, routeId } = await planned(4);
    await send(routeId);
    for (const id of [ids[0], ids[1], ids[3]]) await setStatus(id, 'PICKED_UP');
    await setStatus(ids[2], 'DELIVERED', { deliveredAt: new Date() });
    const spy = engine('optimiseTour');
    engine('fixedTour');

    const { unchanged, consignmentIds, version } = (await optimise(routeId)).body;
    expect({ unchanged, consignmentIds }).toEqual({ unchanged: true, consignmentIds: ids });
    // Applied for the other choice only, there is nothing to send the driver again.
    const res = await api
      .patch(`/api/routes/${routeId}/sequence`)
      .set(auth())
      .send({ consignmentIds, version, recalculate: true, meetDeadlines: true });
    expect(res.body).toMatchObject({ version: 1, meetDeadlines: true, changedSinceSent: false });

    // Another order for the work ahead still is one, with the finished stop in front.
    const plan = await spy.getMockImplementation()!(START, DROPS.slice(1), null);
    spy.mockResolvedValueOnce({ ...plan!, order: [2, 0, 1] });
    expect((await optimise(routeId)).body).toMatchObject({
      unchanged: false,
      consignmentIds: [ids[2], ids[3], ids[0], ids[1]],
    });
  });

  it('goes back to the pickup when something still has to be collected', async () => {
    const { ids, routeId } = await planned();
    await setStatus(ids[0], 'DELIVERED', { deliveredAt: new Date() });
    await setStatus(ids[1], 'PICKED_UP');
    const spy = engine('fixedTour');

    const res = await recalculate(routeId);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(spy.mock.calls[0][0]).toEqual({ lat: START.lat, lng: START.lng });
    expect(spy.mock.calls[0][1]).toEqual([DROPS[1], DROPS[2]]);
    expect(res.body).toMatchObject({ accurate: true, distanceM: 5000, durationS: 600 });
  });

  it('has nothing to plan once every stop is delivered', async () => {
    const { ids, routeId } = await planned(2);
    for (const id of ids) await setStatus(id, 'DELIVERED', { deliveredAt: new Date() });
    const spies = [engine('optimiseTour'), engine('fixedTour')];

    expect((await optimise(routeId)).status).toBe(409);
    expect((await recalculate(routeId)).status).toBe(409);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('names the late stops on Recalculate, and never on a hand reorder or a read', async () => {
    const { ids, routeId } = await planned();
    await due(ids[2], 1);
    const spy = engine('fixedTour');

    const fresh = await recalculate(routeId);
    expect(fresh.body.late.map((l: { consignmentId: string }) => l.consignmentId)).toEqual([ids[2]]);
    expect(fresh.body.unplaced).toEqual([]);
    // Recalculate never moves a stop.
    expect(stopIds(fresh.body)).toEqual(ids);

    const byHand = await api
      .patch(`/api/routes/${routeId}/sequence`)
      .set(auth())
      .send({ consignmentIds: [...ids].reverse(), version: 1 });
    expect(byHand.body).not.toHaveProperty('late');
    expect((await routesOf()).body.routes[0]).not.toHaveProperty('late');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('saves the choice with an applied proposal, and answers with the late stops', async () => {
    const { ids, routeId } = await planned();
    await due(ids[0], 1);
    engine('fixedTour');

    const res = await api
      .patch(`/api/routes/${routeId}/sequence`)
      .set(auth())
      .send({
        consignmentIds: [...ids].reverse(),
        version: 1,
        recalculate: true,
        meetDeadlines: true,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      version: 2,
      meetDeadlines: true,
      sequenceSource: 'OPTIMISED',
      accurate: true,
    });
    expect(res.body.late).toHaveLength(1);
  });

  it('saves the other choice for the same order without a new version', async () => {
    const { ids, routeId } = await planned();
    await send(routeId);
    engine('fixedTour');

    const res = await api
      .patch(`/api/routes/${routeId}/sequence`)
      .set(auth())
      .send({ consignmentIds: ids, version: 1, recalculate: true, meetDeadlines: true });

    // The phone already has this order, so there is nothing to send again.
    expect(res.body).toMatchObject({
      version: 1,
      meetDeadlines: true,
      changedSinceSent: false,
      accurate: true,
    });
  });

  it('takes the proposal for a route that is down to one stop', async () => {
    const { ids, routeId } = await planned(1);
    engine('optimiseTour');
    engine('fixedTour');

    const { consignmentIds, version, meetDeadlines } = (
      await optimise(routeId, { meetDeadlines: true })
    ).body;
    const res = await api
      .patch(`/api/routes/${routeId}/sequence`)
      .set(auth())
      .send({ consignmentIds, version, meetDeadlines, recalculate: true });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ meetDeadlines: true, stops: [{ consignmentId: ids[0] }] });
  });

  // Case 29. One write per stop would run out of time here.
  it('plans, sends and reorders a route of 300 stops', async () => {
    const [first] = await makeOrders(1);
    await bulkAssign([first]);
    const { id: _, orderNo, ...order } = await prisma.consignment.findUniqueOrThrow({
      where: { id: first },
    });
    const ids = Array.from({ length: 300 }, (_unused, i) => `big-${i}`);
    await prisma.consignment.createMany({
      data: ids.map((id, i) => ({
        ...order,
        clientReference: null,
        id,
        orderNo: `${orderNo}-${i}`,
        receiverLat: 31.4 + i / 1000,
      })),
    });
    engine('optimiseTour');

    const res = await createRoute(ids);
    expect(res.status, JSON.stringify(res.body.error)).toBe(201);
    expect(stopIds(res.body)).toEqual(ids);

    await send(res.body.id);
    const reversed = [...ids].reverse();
    const moved = await api
      .patch(`/api/routes/${res.body.id}/sequence`)
      .set(auth())
      .send({ consignmentIds: reversed, version: 1 });
    expect(stopIds(moved.body)).toEqual(reversed);
    expect(moved.body.stops.map((s: { seq: number }) => s.seq)).toEqual(ids.map((_id, i) => i + 1));
  });

  it('says why Recalculate could not be done, and leaves the route as it was', async () => {
    const { routeId } = await planned();
    vi.spyOn(optimizer, 'fixedTour').mockRejectedValue(
      new RoutingUnavailableError('no', undefined, 'BUDGET'),
    );

    const res = await recalculate(routeId);

    expect(res.status).toBe(503);
    expect(res.body.error.message).toMatch(/daily route planning limit/i);
    expect(await saved(routeId)).toMatchObject({ version: 1, status: 'ACTIVE' });
  });
});

/* ------------------------------------------------------------------ */

describe('what the phone sees with several routes', () => {
  /** Three routes with one order each; Route 3 is not sent. */
  async function day() {
    const ids = await makeOrders(4);
    await bulkAssign(ids);
    const route = (i: number, routeNo: number) =>
      plannedRoute([ids[i]], ref.driverId, { routeNo, routeDate: businessToday() });
    const [one, two, three] = [await route(0, 1), await route(1, 2), await route(2, 3)];
    await send(two);
    await send(one);
    return { ids, one, two, three };
  }

  const finish = async (id: string) => {
    await setStatus(id, 'DELIVERED', { deliveredAt: new Date() });
    await dropStopsForOrders([id]);
  };

  it('lists every sent route, unfinished first and today’s finished ones last', async () => {
    const { ids, one, two } = await day();

    let routes = await phoneRoutes();
    expect(routes.map((r: { id: string }) => r.id)).toEqual([one, two]);
    expect(routes[0]).toMatchObject({
      routeNo: 1,
      routeDate: businessDate(new Date()),
      status: 'ACTIVE',
      version: 1,
    });
    expect(routes[0].stops[0]).toMatchObject({
      consignmentId: ids[0],
      clientName: 'Test Client A',
      pin: DROPS[0],
    });

    await finish(ids[0]);
    routes = await phoneRoutes();
    expect(routes.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([
      [two, 'ACTIVE'],
      [one, 'COMPLETED'],
    ]);
    expect(routes[1]).toMatchObject({ line: null, progress: { delivered: 1, total: 1 } });
  });

  it('leaves an order that is put back to work out of a finished route', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    for (const id of ids) await finish(id);
    expect((await saved(routeId)).status).toBe('COMPLETED');

    // An override. It is a job on its own again, so the route must not show it as open.
    await setStatus(ids[0], 'AT_DELIVERY');

    expect((await phoneRoutes()).map(stopIds)).toEqual([[ids[1]]]);
    // Nor on the driver's Complete tab in the console.
    expect((await routesOf()).body.routes).toMatchObject([
      {
        id: routeId,
        status: 'COMPLETED',
        stops: [{ consignmentId: ids[1], seq: 1, issues: ['delivered'] }],
        progress: { delivered: 1, total: 1 },
        nextSeq: null,
        needsReview: false,
      },
    ]);
  });

  it('leaves out a route with nothing left for him', async () => {
    const { ids, two } = await day();
    await setStatus(ids[0], 'CANCELLED');
    expect((await phoneRoutes()).map((r: { id: string }) => r.id)).toEqual([two]);
  });

  it('is for drivers only', async () => {
    expect((await api.get('/api/routes/mine').set(auth())).status).toBe(403);
    expect((await api.get('/api/routes/mine')).status).toBe(401);
  });

  it('keeps the old app on the route sent first, whatever is sent again', async () => {
    const { ids, one, two } = await day();
    expect((await phoneRoute()).id).toBe(two);

    await prisma.route.update({ where: { id: two }, data: { version: { increment: 1 } } });
    await send(two);
    expect((await phoneRoute()).id).toBe(two);

    // One he has begun goes before one that was sent earlier.
    await setStatus(ids[0], 'EN_ROUTE_TO_PICKUP');
    expect((await phoneRoute()).id).toBe(one);
  });

  it('moves the old app on when the route is done, and shows the last one until midnight', async () => {
    const { ids, one, two } = await day();

    await finish(ids[1]);
    expect((await phoneRoute()).id).toBe(one);

    await finish(ids[0]);
    expect(await phoneRoute()).toMatchObject({
      id: one,
      status: 'COMPLETED',
      nextSeq: null,
      progress: { delivered: 1, total: 1 },
    });

    await prisma.$executeRaw`UPDATE routes SET "updatedAt" = "updatedAt" - interval '2 days'`;
    expect(await phoneRoute()).toBeNull();
    expect(two).not.toBe(one);
  });

  it('hides the orders of a route that was not sent, and those added since', async () => {
    const { ids, one, three } = await day();
    // ids[3] is a loose job. Then it is added to Route 1.
    expect(await hiddenFromDriver(ref.driverId, true)).toEqual([ids[2]]);

    await prisma.routeStop.create({
      data: { routeId: one, consignmentId: ids[3], seq: 2, plannedLat: 31.48, plannedLng: 74.26 },
    });
    expect((await hiddenFromDriver(ref.driverId, true)).sort()).toEqual([ids[2], ids[3]].sort());

    await send(three);
    expect(await hiddenFromDriver(ref.driverId, true)).toEqual([ids[3]]);
    expect(await hiddenFromDriver(ref.driverBId, true)).toEqual([]);
  });

  it('hides the waiting routes from the old app, which shows one', async () => {
    const { ids } = await day();
    // It shows Route 2, which was sent first.
    expect((await hiddenFromDriver(ref.driverId, false)).sort()).toEqual([ids[0], ids[2]].sort());

    await finish(ids[1]);
    expect(await hiddenFromDriver(ref.driverId, false)).toEqual([ids[2]]);
  });
});

/* ------------------------------------------------------------------ */

describe('a corrected delivery address', () => {
  const MOVED = { lat: 31.6, lng: 74.4 };

  it('moves the stop, and asks for a resend', async () => {
    const ids = await makeOrders(2);
    await bulkAssign(ids);
    const routeId = await plannedRoute(ids);
    await send(routeId);
    await prisma.consignment.update({
      where: { id: ids[0] },
      data: { receiverLat: MOVED.lat, receiverLng: MOVED.lng },
    });

    await moveStopPin(ids[0]);

    const [route] = (await routesOf()).body.routes;
    expect(route).toMatchObject({ version: 2, changedSinceSent: true, needsReview: false });
    expect(route.stops[0]).toMatchObject(MOVED);
    // Navigate has the new address at once; the plan's own pin follows the resend.
    expect((await phoneRoute()).stops[0]).toMatchObject({ ...DROPS[0], pin: MOVED });
    await send(routeId);
    expect((await phoneRoute()).stops[0]).toMatchObject({ ...MOVED, pin: MOVED });
  });

  it('changes nothing for the same pin, no pin, a closed route or an unknown order', async () => {
    const ids = await makeOrders(2);
    const routeId = await plannedRoute([ids[0]]);
    const closed = await plannedRoute([ids[1]], ref.driverId, { status: 'COMPLETED' });
    await prisma.consignment.update({
      where: { id: ids[1] },
      data: { receiverLat: MOVED.lat, receiverLng: MOVED.lng },
    });

    await moveStopPin(ids[0]);
    await moveStopPin(ids[1]);
    await prisma.consignment.update({
      where: { id: ids[0] },
      data: { receiverLat: null, receiverLng: null },
    });
    await moveStopPin(ids[0]);
    await expect(moveStopPin('no-such-order')).resolves.toBeUndefined();

    expect((await saved(routeId)).version).toBe(1);
    expect((await saved(closed)).version).toBe(1);
  });
});

/* ------------------------------------------------------------------ */

describe('what a request may say', () => {
  const NEW = { driverId: 'd', consignmentIds: ['a', 'b'], start: START, clientKey: 'k' };
  const ADD = { driverId: 'd', consignmentIds: ['a'], routeId: 'r', version: 3, clientKey: 'k' };
  const plan = (body: object) => planRouteSchema.safeParse(body);

  it('plans a new route from two orders and a start, or adds one to a route', () => {
    expect(plan(NEW).data).toMatchObject({ moveIds: [] });
    expect(plan(ADD).success).toBe(true);
    // No stop limit of our own.
    expect(plan({ ...NEW, consignmentIds: Array.from({ length: 900 }, (_, i) => `o${i}`) }).success).toBe(true);
  });

  it.each([
    ['one order for a new route', { ...NEW, consignmentIds: ['a'] }],
    ['the same order twice', { ...NEW, consignmentIds: ['a', 'a'] }],
    ['a new route without a start', { ...NEW, start: undefined }],
    ['a version without a route', { ...NEW, version: 1 }],
    ['an Add without the version', { ...ADD, version: undefined }],
    ['an Add with a start of its own', { ...ADD, start: START }],
    ['an Add with an end of its own', { ...ADD, end: START }],
    ['no key', { ...NEW, clientKey: undefined }],
    ['an unknown field', { ...NEW, force: true }],
  ])('refuses %s', (_, body) => {
    expect(plan(body).success).toBe(false);
  });

  it('needs a reason to cancel the orders, not to give them back', () => {
    const ok = (body: object) => cancelRouteSchema.safeParse(body).success;
    expect(ok({ version: 1, orders: 'unassign' })).toBe(true);
    expect(ok({ version: 1, orders: 'cancel', reason: 'Client called it off' })).toBe(true);
    expect(ok({ version: 1, orders: 'cancel' })).toBe(false);
    expect(ok({ version: 1, orders: 'cancel', reason: '  ' })).toBe(false);
    expect(ok({ orders: 'unassign' })).toBe(false);
  });

  it('takes the choice of an optimise, or none', () => {
    expect(optimiseSchema.safeParse({}).success).toBe(true);
    expect(optimiseSchema.safeParse(undefined).success).toBe(true);
    expect(optimiseSchema.safeParse({ meetDeadlines: true }).success).toBe(true);
    expect(optimiseSchema.safeParse({ meetDeadlines: 'yes' }).success).toBe(false);
  });
});
