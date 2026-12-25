import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsignmentStatus, Prisma } from '@prisma/client';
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
import * as routesRepo from '../src/modules/routes/routes.repository.js';
import { RoutingUnavailableError } from '../src/modules/routing/routing.google.js';
import { optimiseTour, type TourPlan } from '../src/modules/routing/routing.optimization.js';
import { sendPush, type PushMessage } from '../src/utils/push.js';

// The call is what we check; no test may reach a real push service.
vi.mock('../src/utils/push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => undefined),
}));

// Real unless a test stubs it, so what is not about the planner runs the whole way.
vi.mock('../src/modules/routing/routing.optimization.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/routing/routing.optimization.js')>();
  return { ...actual, optimiseTour: vi.fn(actual.optimiseTour) };
});

/*
 * POST /api/routes/plan: assign and route in one step. The numbers in the names are
 * the cases of the plan's table. "Ali" is driver 1, "Bilal" driver B.
 */

const START = { lat: 43.6, lng: -79.6, label: 'Kennedy Rd' };
const HOUR = 3_600_000;
const TOKEN = { ali: 'ExponentPushToken[plan-ali]', bilal: 'ExponentPushToken[plan-bilal]' };

let ref: Reference;
let token: string;
let ali: string;
let bilal: string;
let aliToken: string;
let clean: typeof optimiseTour;

const auth = () => authHeader(token);

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();
  ali = ref.driverId;
  bilal = ref.driverBId;
  aliToken = await getDriverToken(ali);
  await prisma.driver.update({ where: { id: ali }, data: { name: 'Ali' } });
  await prisma.driver.update({ where: { id: bilal }, data: { name: 'Bilal' } });
  await prisma.user.update({ where: { driverId: ali }, data: { pushToken: TOKEN.ali } });
  await prisma.user.update({ where: { driverId: bilal }, data: { pushToken: TOKEN.bilal } });
  clean = (
    await vi.importActual<typeof import('../src/modules/routing/routing.optimization.js')>(
      '../src/modules/routing/routing.optimization.js',
    )
  ).optimiseTour;
});

beforeEach(async () => {
  await settle();
  await prisma.route.deleteMany({});
  await cleanConsignments();
  await prisma.driver.updateMany({
    where: { id: { in: [ali, bilal] } },
    data: { active: true, onShift: true },
  });
  vi.mocked(sendPush).mockClear();
  vi.mocked(optimiseTour).mockReset().mockImplementation(clean);
});

/* ------------------------------------------------------------- helpers */

/** Pushes run detached from the request; give the token lookup time to finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

/** Every message sent since the last `forget`, once things are quiet. */
async function pushes(): Promise<PushMessage[]> {
  await settle();
  return vi.mocked(sendPush).mock.calls.flatMap(([batch]) => batch);
}
const forget = async () => {
  await settle();
  vi.mocked(sendPush).mockClear();
};

let n = 0;

/** `count` orders in one state, each with its own pin about 1.4 km from the last. */
async function orders(
  count: number,
  data: Partial<Prisma.ConsignmentUncheckedCreateInput> = {},
): Promise<string[]> {
  const now = Date.now();
  const rows = Array.from({ length: count }, () => {
    n += 1;
    return {
      id: `plan-${String(n).padStart(5, '0')}`,
      orderNo: `PLN-${String(n).padStart(5, '0')}`,
      clientId: ref.clientId,
      status: (data.driverId ? 'ASSIGNED' : 'UNASSIGNED') as ConsignmentStatus,
      senderName: 'Depot',
      senderLine1: '1 Kennedy Rd',
      senderCity: 'Mississauga',
      receiverName: 'Sana',
      receiverLine1: '2 Main St',
      receiverCity: 'Toronto',
      receiverLat: 43.6 + (n % 40) * 0.0125,
      receiverLng: -79.6 + (Math.floor(n / 40) % 40) * 0.0125,
      pickupAfter: new Date(now - HOUR),
      pickupBefore: new Date(now + 2 * HOUR),
      deliverAfter: new Date(now),
      deliverBefore: new Date(now + 40 * HOUR),
      ...data,
    };
  });
  await prisma.consignment.createMany({ data: rows });
  return rows.map((r) => r.id);
}

const plan = (body: Record<string, unknown>) =>
  api
    .post('/api/routes/plan')
    .set(auth())
    .send({ driverId: ali, ...(body.routeId ? {} : { start: START }), clientKey: `k-${(n += 1)}`, ...body });

/** Plan and insist that it worked. */
async function planned(body: Record<string, unknown>) {
  const res = await plan(body);
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
}

const send = async (routeId: string) => {
  const res = await api.post(`/api/routes/${routeId}/send`).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await settle();
  return res.body;
};

const order = (id: string) => prisma.consignment.findUniqueOrThrow({ where: { id } });
const set = (ids: string[], data: Prisma.ConsignmentUncheckedUpdateManyInput) =>
  prisma.consignment.updateMany({ where: { id: { in: ids } }, data });
const route = (id: string) =>
  prisma.route.findUniqueOrThrow({
    where: { id },
    include: { stops: { orderBy: { seq: 'asc' } } },
  });
const stopIds = async (id: string) => (await route(id)).stops.map((s) => s.consignmentId);
const sentIds = async (id: string) =>
  ((await route(id)).sentStops as { consignmentId: string }[]).map((s) => s.consignmentId);
const liveRoutes = () => prisma.route.count({ where: { status: 'ACTIVE' } });
const events = (id: string) =>
  prisma.trackingEvent.findMany({ where: { consignmentId: id }, orderBy: { recordedAt: 'asc' } });
const refusals = (res: { body: { error: { details: { orders: { id: string; reason: string }[] } } } }) =>
  Object.fromEntries(res.body.error.details.orders.map((o) => [o.id, o.reason]));

/** The customer's cancellation in the Ops Log, without the status that goes with it. */
const cancellationNote = (consignmentId: string) =>
  prisma.consignmentNote.create({
    data: {
      consignmentId,
      kind: 'CANCELLATION',
      body: 'No longer needed',
      contactName: 'Sana',
      contactChannel: 'PHONE',
      statusAtWrite: 'ASSIGNED',
      authorUserId: 'op-1',
      authorName: 'Op',
      authorRole: 'operator',
    },
  });

/** What Google was asked: the start, how many stops, the options. */
const asked = (call = 0) => {
  const [start, stops, end, options] = vi.mocked(optimiseTour).mock.calls[call]!;
  return { start, stops, end, options: options ?? {} };
};

/** A planner answer that keeps the stops as given, or in `sequence`. */
function tour(count: number, over: Partial<TourPlan> = {}): TourPlan {
  return {
    order: Array.from({ length: count }, (_, i) => i),
    points: [
      [43.6, -79.6],
      [43.7, -79.5],
    ],
    distanceM: 12_000,
    durationS: 1_800,
    arrivals: Array.from({ length: count }, () => new Date(Date.now() + HOUR)),
    unplaced: [],
    ...over,
  };
}

/** Which of these orders Ali's phone lists as jobs. */
const jobsOf = async (ids: string[]) => {
  const res = await api
    .get('/api/drivers/me/consignments')
    .set({ ...authHeader(aliToken), 'X-App-Version': '1.2.0' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const listed = new Set((res.body.data as { id: string }[]).map((j) => j.id));
  return ids.filter((id) => listed.has(id));
};

/** Let `during` happen while Google is thinking. */
const whileGoogleThinks = (during: () => Promise<unknown>) =>
  vi.mocked(optimiseTour).mockImplementationOnce(async (_start, stops) => {
    await during();
    return tour(stops.length);
  });

/* --------------------------------------------- 1 to 4: whose orders they are */

describe('which orders go on the route', () => {
  it('1: orders already with the driver are routed as they are; he hears of it on Send', async () => {
    const ids = await orders(4, { driverId: ali });

    const res = await plan({ consignmentIds: ids });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ routeNo: 1, status: 'ACTIVE', version: 1, sent: null, accurate: true });
    expect(res.body.stops.map((s: { seq: number }) => s.seq)).toEqual([1, 2, 3, 4]);
    expect((await stopIds(res.body.id)).sort()).toEqual([...ids].sort());
    // Nothing happened to the orders themselves.
    expect(await prisma.trackingEvent.count()).toBe(0);
    expect(await pushes()).toEqual([]);

    await send(res.body.id);
    expect(await pushes()).toEqual([
      expect.objectContaining({ to: TOKEN.ali, title: 'Route 1: 4 stops', body: 'Pickup at Kennedy Rd' }),
    ]);
  });

  it('2: orders of another driver move over, start again at Assigned, and he gets one message', async () => {
    const waiting = await orders(3, { driverId: bilal });
    const [atPickup] = await orders(1, { driverId: bilal, status: 'AT_PICKUP' });
    const ids = [...waiting, atPickup!];

    const body = await planned({ consignmentIds: ids, moveIds: ids });

    for (const id of ids) {
      expect(await order(id)).toMatchObject({ driverId: ali, status: 'ASSIGNED' });
      const [event, ...rest] = await events(id);
      expect(rest).toEqual([]);
      expect(event).toMatchObject({
        toStatus: 'ASSIGNED',
        driverId: ali,
        note: 'Reassigned from Bilal to Ali',
        // Only where work had begun: it is what a proof still on Bilal's phone is judged by.
        isOverride: id === atPickup,
      });
    }
    expect(await pushes()).toEqual([
      expect.objectContaining({
        to: TOKEN.bilal,
        title: '4 jobs removed from your run',
        data: expect.objectContaining({ kind: 'task-removed' }),
      }),
    ]);

    await forget();
    await send(body.id);
    expect((await pushes()).map((m) => [m.to, m.title])).toEqual([[TOKEN.ali, 'Route 1: 4 stops']]);
  });

  it('2: takes nothing from another driver that the operator did not agree to', async () => {
    const free = await orders(1);
    const his = await orders(2, { driverId: bilal });
    await set([his[1]!], { clientReference: '' });

    const res = await plan({ consignmentIds: [...free, ...his], moveIds: [his[0]] });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ORDERS_CHANGED');
    expect(refusals(res)).toEqual({ [his[1]!]: 'Now with Bilal' });
    expect(res.body.error.message).toContain((await order(his[1]!)).orderNo);
    expect(await order(free[0]!)).toMatchObject({ status: 'UNASSIGNED', driverId: null });
    expect(await order(his[0]!)).toMatchObject({ driverId: bilal });
    expect(await liveRoutes()).toBe(0);
    expect(optimiseTour).not.toHaveBeenCalled();
    expect(await pushes()).toEqual([]);
  });

  it('3: a mix all ends with the chosen driver, on one route', async () => {
    const free = await orders(2);
    const mine = await orders(2, { driverId: ali });
    const his = await orders(2, { driverId: bilal });
    const ids = [...free, ...mine, ...his];

    const body = await planned({ consignmentIds: ids, moveIds: his });

    expect(body.stops).toHaveLength(6);
    expect(await prisma.consignment.count({ where: { driverId: ali, status: 'ASSIGNED' } })).toBe(6);
    expect((await events(free[0]!))[0]).toMatchObject({ note: 'Assigned to Ali', isOverride: false });
    expect((await order(free[0]!)).assignedAt).not.toBeNull();
    expect((await pushes()).map((m) => [m.to, m.title])).toEqual([
      [TOKEN.bilal, '2 jobs removed from your run'],
    ]);
  });

  it('keeps the status of a job the driver had begun on his own', async () => {
    const [begun, other] = await orders(2, { driverId: ali });
    await set([begun!], { status: 'EN_ROUTE_TO_PICKUP' });

    await planned({ consignmentIds: [begun, other] });

    expect(await order(begun!)).toMatchObject({ status: 'EN_ROUTE_TO_PICKUP', driverId: ali });
    expect(await events(begun!)).toEqual([]);
  });

  it('4: never takes a parcel out of another van, and says whose it is', async () => {
    const [collected] = await orders(1, { driverId: bilal, status: 'PICKED_UP' });
    const free = await orders(2);

    const res = await plan({ consignmentIds: [...free, collected], moveIds: [collected] });
    expect(res.status).toBe(409);
    expect(refusals(res)).toEqual({ [collected!]: 'Already picked up by Bilal' });
    expect(await liveRoutes()).toBe(0);

    await planned({ consignmentIds: free });
    expect(await order(collected!)).toMatchObject({ driverId: bilal, status: 'PICKED_UP' });
    expect(await pushes()).toEqual([]);
  });

  it('names every order that cannot go, with its own reason', async () => {
    const [good, delivered, failed, noPin, cancelledByCustomer] = await orders(5, { driverId: ali });
    await set([delivered!], { status: 'DELIVERED' });
    await set([failed!], { status: 'FAILED' });
    await set([noPin!], { receiverLat: null, receiverLng: null });
    await set([cancelledByCustomer!], { clientReference: 'EXT-9' });
    // As cancellations were kept before Cancelled was a status.
    await cancellationNote(cancelledByCustomer!);

    const res = await plan({
      consignmentIds: [good, delivered, failed, noPin, cancelledByCustomer, 'gone'],
    });

    expect(res.status).toBe(409);
    expect(refusals(res)).toEqual({
      [delivered!]: 'Already delivered',
      [failed!]: 'Marked Failed',
      [noPin!]: 'No delivery pin',
      [cancelledByCustomer!]: 'Cancelled by the customer',
      gone: 'This order no longer exists',
    });
    expect(res.body.error.details.orders.at(-2)).toMatchObject({ clientReference: 'EXT-9' });
    expect(res.body.error.message).toContain('EXT-9');
  });
});

/* ------------------------------------------------- 5 and 6: several routes */

describe('several routes for one driver', () => {
  it('5 and 6: each gets the next number and leaves the others alone', async () => {
    const first = await planned({ consignmentIds: await orders(2, { driverId: ali }) });
    await send(first.id);
    const before = await route(first.id);
    await forget();

    const second = await planned({
      consignmentIds: await orders(3),
      start: { lat: 43.8, lng: -79.3, label: 'Airport' },
    });
    const third = await planned({ consignmentIds: await orders(2) });

    expect([first.routeNo, second.routeNo, third.routeNo]).toEqual([1, 2, 3]);
    expect(second.start.label).toBe('Airport');
    expect(await route(first.id)).toEqual(before);
    expect(await liveRoutes()).toBe(3);
    expect(await pushes()).toEqual([]);

    await send(second.id);
    expect((await pushes()).map((m) => [m.title, m.body])).toEqual([['Route 2: 3 stops', 'Pickup at Airport']]);
  });

  it('never gives a number twice', async () => {
    const first = await planned({ consignmentIds: await orders(2) });
    const second = await planned({ consignmentIds: await orders(2) });
    await prisma.route.update({ where: { id: second.id }, data: { status: 'SUPERSEDED' } });

    const next = await planned({ consignmentIds: await orders(2) });
    expect([first.routeNo, second.routeNo, next.routeNo]).toEqual([1, 2, 3]);
  });

  it('numbers each driver on his own', async () => {
    await planned({ consignmentIds: await orders(2) });
    const his = await planned({ driverId: bilal, consignmentIds: await orders(2) });
    expect(his.routeNo).toBe(1);
    expect(his.driver.id).toBe(bilal);
  });

  it('10: an order moves from Route 1 to Route 2; Route 1 loses it at once and says so', async () => {
    const ids = await orders(5, { driverId: ali });
    const first = await planned({ consignmentIds: ids });
    await send(first.id);
    await forget();
    const moved = ids.slice(0, 2);

    const second = await planned({ consignmentIds: moved, moveIds: moved });

    expect(second.routeNo).toBe(2);
    expect((await stopIds(first.id)).sort()).toEqual(ids.slice(2));
    expect((await sentIds(first.id)).sort()).toEqual(ids.slice(2));
    expect((await route(first.id)).stops.map((s) => s.seq)).toEqual([1, 2, 3]);
    // Not "Changed since sent": the phone has lost them already.
    const kept = await route(first.id);
    expect(kept.sentVersion).toBe(kept.version);
    // Only Assigned, so nothing about the orders changed.
    expect(await prisma.trackingEvent.count()).toBe(0);
    expect(await pushes()).toEqual([
      expect.objectContaining({
        to: TOKEN.ali,
        title: 'Route 1 updated',
        body: '2 stops removed',
        data: { kind: 'route-updated', routeId: first.id },
      }),
    ]);
  });

  it('10: says nothing about a route the driver was never sent', async () => {
    const ids = await orders(4, { driverId: ali });
    await planned({ consignmentIds: ids });

    await planned({ consignmentIds: ids.slice(0, 2), moveIds: ids.slice(0, 2) });
    expect(await pushes()).toEqual([]);
  });

  it('10: an order he had started begins again, so the old arrival is not billed', async () => {
    const ids = await orders(3, { driverId: ali });
    const first = await planned({ consignmentIds: ids });
    await set([ids[0]!], { status: 'AT_PICKUP' });
    await set([ids[1]!], { status: 'PICKED_UP' });

    const refused = await plan({
      consignmentIds: [ids[0], ids[1]],
      moveIds: [ids[0], ids[1]],
    });
    expect(refused.status).toBe(409);
    expect(refusals(refused)).toEqual({ [ids[1]!]: 'Already picked up on Route 1' });

    const [extra] = await orders(1);
    await planned({ consignmentIds: [ids[0], extra], moveIds: [ids[0]] });
    expect(await order(ids[0]!)).toMatchObject({ status: 'ASSIGNED', driverId: ali });
    expect(await events(ids[0]!)).toEqual([
      expect.objectContaining({ fromStatus: 'AT_PICKUP', toStatus: 'ASSIGNED', isOverride: true }),
    ]);
    expect(await stopIds(first.id)).not.toContain(ids[0]);
  });

  it('10: a job he had begun does not leave his phone without a word', async () => {
    // Begun as loose jobs, then put on a route that was not sent: they stayed on his phone.
    const ids = await orders(4, { driverId: ali, status: 'EN_ROUTE_TO_PICKUP' });
    const first = await planned({ consignmentIds: ids });
    expect(await jobsOf(ids)).toEqual(ids);
    const [moved, another, ...rest] = ids as [string, string, ...string[]];
    const [extra] = await orders(1);

    await planned({ consignmentIds: [moved, extra], moveIds: [moved] });

    // They start again at Assigned on a route he does not see yet.
    expect(await jobsOf(ids)).toEqual([another, ...rest]);
    expect(await pushes()).toEqual([
      expect.objectContaining({
        to: TOKEN.ali,
        title: 'Job removed from your run',
        data: { kind: 'task-removed', taskIds: [moved] },
      }),
    ]);

    // On a sent route it is gone from until a Resend, that is one message with the rest.
    await send(first.id);
    const [added] = await orders(1, { driverId: ali, status: 'AT_PICKUP' });
    const { version } = await planned({ routeId: first.id, version: 2, consignmentIds: [added] });
    expect(version).toBe(3);
    await forget();
    const both = [another, added!];
    await planned({ consignmentIds: both, moveIds: both });
    expect(await jobsOf([...both, ...rest])).toEqual(rest);
    expect(await pushes()).toEqual([
      expect.objectContaining({ title: 'Route 1 updated', body: '1 stop and 1 more job removed' }),
    ]);
  });

  it('10: asks before it moves anything between routes', async () => {
    const ids = await orders(3, { driverId: ali });
    await planned({ consignmentIds: ids });

    const res = await plan({ consignmentIds: ids.slice(0, 2) });
    expect(res.status).toBe(409);
    expect(refusals(res)).toEqual({ [ids[0]!]: 'Now on Route 1', [ids[1]!]: 'Now on Route 1' });
    expect(await liveRoutes()).toBe(1);
  });

  it('19: a route closes itself when its last orders move to another', async () => {
    const ids = await orders(2, { driverId: ali });
    const first = await planned({ consignmentIds: ids });

    const second = await planned({ consignmentIds: ids, moveIds: ids });
    expect((await route(first.id)).status).toBe('SUPERSEDED');
    expect((await route(second.id)).status).toBe('ACTIVE');
    expect(await prisma.routeStop.count({ where: { consignmentId: ids[0], route: { status: 'ACTIVE' } } })).toBe(1);
  });

  it('takes an order that × left in the sent copy off the old route as well', async () => {
    const ids = await orders(4, { driverId: ali });
    const first = await planned({ consignmentIds: ids });
    await send(first.id);
    const off = await api.delete(`/api/routes/${first.id}/stops/${ids[0]}?version=1`).set(auth());
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(await sentIds(first.id)).toContain(ids[0]);

    const [extra] = await orders(1);
    await planned({ consignmentIds: [ids[0], extra] });
    expect(await sentIds(first.id)).not.toContain(ids[0]);
  });

  it('moves an order from a route of another driver with one message to him', async () => {
    const his = await orders(3, { driverId: bilal });
    const theirs = await planned({ driverId: bilal, consignmentIds: his });
    await send(theirs.id);
    await orders(1);
    await forget();
    const [added] = await orders(1);
    // On his route, but he was never told of it.
    await planned({
      driverId: bilal,
      routeId: theirs.id,
      version: 1,
      consignmentIds: [added],
    });

    const taken = [his[0]!, his[1]!, added!];
    await planned({ consignmentIds: taken, moveIds: taken });

    expect(await stopIds(theirs.id)).toEqual([his[2]]);
    const [message, ...rest] = await pushes();
    expect(rest).toEqual([]);
    expect(message).toMatchObject({ to: TOKEN.bilal, title: '2 jobs removed from your run' });
    expect((message!.data as unknown as { taskIds: string[] }).taskIds.sort()).toEqual([his[0], his[1]]);
  });

  it('11: both stay open and count apart when he starts Route 2 first', async () => {
    const first = await planned({ consignmentIds: await orders(2) });
    const secondIds = await orders(3);
    const second = await planned({ consignmentIds: secondIds });
    await send(first.id);
    await send(second.id);

    const started = await api
      .post('/api/consignments/status-bulk')
      .set(authHeader(aliToken))
      .send({ consignmentIds: secondIds, status: 'EN_ROUTE_TO_PICKUP' });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    await set([secondIds[0]!], { status: 'PICKED_UP' });

    const list = await api.get(`/api/routes/driver/${ali}`).set(auth());
    expect(
      list.body.routes.map((r: { routeNo: number; status: string; progress: { pickedUp: number } }) => [
        r.routeNo,
        r.status,
        r.progress.pickedUp,
      ]),
    ).toEqual([
      [1, 'ACTIVE', 0],
      [2, 'ACTIVE', 1],
    ]);
    expect(list.body.nextRouteNo).toBe(3);
  });
});

/* ---------------------------------------------------- 7 to 9: adding stops */

describe('adding to a route', () => {
  it('7: one more order on a route not sent yet, re-ordered, with nothing said', async () => {
    const made = await planned({
      consignmentIds: await orders(3),
      end: { lat: 43.9, lng: -79.2, label: 'Yard' },
    });
    const [added] = await orders(1);

    const res = await plan({ routeId: made.id, version: 1, consignmentIds: [added] });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      id: made.id,
      routeNo: 1,
      version: 2,
      accurate: true,
      start: { label: 'Kennedy Rd' },
      end: { label: 'Yard' },
    });
    expect(res.body.stops).toHaveLength(4);
    expect(res.body.stops.map((s: { seq: number }) => s.seq)).toEqual([1, 2, 3, 4]);
    expect(asked(1)).toMatchObject({ start: { lat: START.lat, lng: START.lng }, end: { lat: 43.9, lng: -79.2 } });
    expect(asked(1).stops).toHaveLength(4);
    expect(await order(added!)).toMatchObject({ driverId: ali, status: 'ASSIGNED' });
    expect(await pushes()).toEqual([]);
  });

  it('8: on a sent route the finished stops stay first and the phone keeps what it has', async () => {
    const ids = await orders(4, { driverId: ali });
    const made = await planned({ consignmentIds: ids });
    await send(made.id);
    await forget();
    const sequence = await stopIds(made.id);
    await set(sequence, { status: 'PICKED_UP' });
    await set([sequence[1]!], { status: 'DELIVERED', deliveredAt: new Date() });
    const [added] = await orders(1, { driverId: ali, status: 'PICKED_UP' });

    const res = await plan({ routeId: made.id, version: 1, consignmentIds: [added] });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ version: 2, changedSinceSent: true });
    expect((await stopIds(made.id))[0]).toBe(sequence[1]);
    expect(await sentIds(made.id)).toEqual(sequence);
    // Only what is still to drive goes to Google, on from the last door.
    const door = await order(sequence[1]!);
    expect(asked(1).stops).toHaveLength(4);
    expect(asked(1).start).toEqual({ lat: door.receiverLat, lng: door.receiverLng });
    expect(await pushes()).toEqual([]);

    await send(made.id);
    expect((await pushes()).map((m) => m.title)).toEqual(['Route 1 updated']);
  });

  it('9: goes back to the pickup when an added order still has to be collected', async () => {
    const ids = await orders(3, { driverId: ali });
    const made = await planned({ consignmentIds: ids });
    await set(ids, { status: 'PICKED_UP' });
    await set([ids[0]!], { status: 'DELIVERED', deliveredAt: new Date() });

    await planned({ routeId: made.id, version: 1, consignmentIds: await orders(1) });
    expect(asked(1).start).toEqual({ lat: START.lat, lng: START.lng });
  });

  it('keeps the choice of the route unless a new one is given', async () => {
    const made = await planned({ consignmentIds: await orders(2), meetDeadlines: false });
    expect(made.meetDeadlines).toBe(false);

    const kept = await planned({ routeId: made.id, version: 1, consignmentIds: await orders(1) });
    expect(kept.meetDeadlines).toBe(false);
    expect(asked(1).options.deadlines ?? null).toBeNull();

    const changed = await planned({
      routeId: made.id,
      version: 2,
      consignmentIds: await orders(1),
      meetDeadlines: true,
    });
    expect(changed.meetDeadlines).toBe(true);
    expect(asked(2).options.deadlines).toHaveLength(4);
  });

  it('is refused on an old version, on a closed route and on another driver’s', async () => {
    const made = await planned({ consignmentIds: await orders(2) });
    const [added] = await orders(1);
    const add = { routeId: made.id, version: 1, consignmentIds: [added] };

    expect((await plan({ ...add, driverId: bilal })).status).toBe(404);

    await prisma.route.update({ where: { id: made.id }, data: { version: 2 } });
    const stale = await plan(add);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('ROUTE_CHANGED');

    await prisma.route.update({ where: { id: made.id }, data: { version: 1, status: 'COMPLETED' } });
    const closed = await plan(add);
    expect(closed.status).toBe(409);
    expect(closed.body.error.code).toBe('ROUTE_CHANGED');
    // The console reads the routes again by itself; a page reload would lose the ticked orders.
    expect(closed.body.error.message).not.toMatch(/reload|refresh/i);

    expect(await order(added!)).toMatchObject({ status: 'UNASSIGNED', driverId: null });
    expect(optimiseTour).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------- 25 to 30: what can go wrong */

describe('when something goes wrong, nothing is saved', () => {
  it.each([
    ['the engine is down', new RoutingUnavailableError('down')],
    ['the daily limit is reached', new RoutingUnavailableError('spent', undefined, 'BUDGET')],
    ['planning runs out of time', new RoutingUnavailableError('slow', undefined, 'TIMEOUT')],
  ])('25: %s', async (_name, err) => {
    const free = await orders(2);
    const his = await orders(1, { driverId: bilal });
    vi.mocked(optimiseTour).mockRejectedValueOnce(err);

    const res = await plan({ consignmentIds: [...free, ...his], moveIds: his });

    expect(res.status).toBe(503);
    expect(res.body.error.message).toMatch(/nothing was saved/i);
    expect(await order(free[0]!)).toMatchObject({ status: 'UNASSIGNED', driverId: null });
    expect(await order(his[0]!)).toMatchObject({ driverId: bilal });
    expect(await prisma.route.count()).toBe(0);
    expect(await pushes()).toEqual([]);
  });

  it('25: also for a route to a single address', async () => {
    const pin = { receiverLat: 43.7, receiverLng: -79.4 };
    const ids = await orders(2, pin);
    vi.mocked(optimiseTour).mockRejectedValueOnce(new RoutingUnavailableError('down'));
    expect((await plan({ consignmentIds: ids })).status).toBe(503);
    expect(await prisma.route.count()).toBe(0);
  });

  it('26: two operators routing the same orders get one route between them', async () => {
    const ids = await orders(3, { driverId: ali });

    const answers = await Promise.all([plan({ consignmentIds: ids }), plan({ consignmentIds: ids })]);

    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(answers.find((a) => a.status === 409)!.body.error.code).toBe('ORDERS_CHANGED');
    expect(await liveRoutes()).toBe(1);
  });

  it('26: two operators giving one driver different orders get two numbers', async () => {
    const [a, b] = [await orders(2), await orders(2)];
    const answers = await Promise.all([plan({ consignmentIds: a }), plan({ consignmentIds: b })]);
    expect(answers.map((r) => r.status)).toEqual([201, 201]);
    expect(answers.map((r) => r.body.routeNo).sort()).toEqual([1, 2]);
  });

  it('26: two drivers cannot both get an order', async () => {
    const ids = await orders(3);
    const answers = await Promise.all([
      plan({ consignmentIds: ids }),
      plan({ consignmentIds: ids, driverId: bilal }),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    const won = answers.find((a) => a.status === 201)!;
    expect(await prisma.consignment.count({ where: { driverId: won.body.driver.id } })).toBe(3);
  });

  it('26: the second of two operators adding to the same route is refused', async () => {
    const made = await planned({ consignmentIds: await orders(2) });
    const [a, b] = [await orders(1), await orders(1)];
    const add = (consignmentIds: string[]) => plan({ routeId: made.id, version: 1, consignmentIds });

    const answers = await Promise.all([add(a), add(b)]);

    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const lost = answers.findIndex((r) => r.status === 409);
    expect(answers[lost]!.body.error.code).toBe('ROUTE_CHANGED');
    expect(await order([a, b][lost]![0]!)).toMatchObject({ status: 'UNASSIGNED', driverId: null });
    expect((await stopIds(made.id)).length).toBe(3);
  });

  it('26: routes of two drivers can swap orders at the same moment', async () => {
    const mine = await orders(3, { driverId: ali });
    const his = await orders(3, { driverId: bilal });
    const r1 = await planned({ consignmentIds: mine });
    const r2 = await planned({ driverId: bilal, consignmentIds: his });

    const answers = await Promise.all([
      plan({ routeId: r1.id, version: 1, consignmentIds: [his[0]], moveIds: [his[0]] }),
      plan({ driverId: bilal, routeId: r2.id, version: 1, consignmentIds: [mine[0]], moveIds: [mine[0]] }),
    ]);

    // Taking an order raises the version of the route it leaves, so one may be told to refresh.
    expect(answers.every((a) => a.status === 200 || a.body.error.code === 'ROUTE_CHANGED')).toBe(true);
    expect(answers.some((a) => a.status === 200)).toBe(true);
  });

  it('27: a double click makes one route', async () => {
    const free = await orders(2);
    const his = await orders(1, { driverId: bilal });
    const body = { consignmentIds: [...free, ...his], moveIds: his, clientKey: 'double-click' };

    const answers = await Promise.all([plan(body), plan(body)]);

    expect(answers.map((a) => a.status).sort()).toEqual([200, 201]);
    expect(answers[0]!.body.id).toBe(answers[1]!.body.id);
    expect(await prisma.route.count()).toBe(1);
    expect(await events(his[0]!)).toHaveLength(1);
    expect(await pushes()).toHaveLength(1);
  });

  it('27: Google is asked, and paid, once for two clicks', async () => {
    const google = vi.spyOn(globalThis, 'fetch');
    const asks = () =>
      google.mock.calls.filter(([url]) => String(url).endsWith(':optimizeTours')).length;

    const body = { consignmentIds: await orders(3), clientKey: 'paid-once' };
    const [one, two] = await Promise.all([plan(body), plan(body)]);
    expect(one.body.id).toBe(two.body.id);
    expect(asks()).toBe(1);

    const more = await orders(2);
    const add = { routeId: one.body.id, version: 1, consignmentIds: more, clientKey: 'added-once' };
    await Promise.all([plan(add), plan(add)]);
    expect(asks()).toBe(2);
    google.mockRestore();
  });

  it('27: the same request sent again after a lost answer finds its route, whatever has happened since', async () => {
    const ids = await orders(2);
    const body = { consignmentIds: ids, clientKey: 'lost-answer' };
    const first = await planned(body);
    await set([ids[0]!], { status: 'DELIVERED' });
    await prisma.driver.update({ where: { id: ali }, data: { onShift: false } });

    const again = await plan(body);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.id).toBe(first.id);
    expect(optimiseTour).toHaveBeenCalledTimes(1);
  });

  it('27: an Add sent again, or clicked twice, adds once', async () => {
    const made = await planned({ consignmentIds: await orders(2) });
    const body = { routeId: made.id, version: 1, consignmentIds: await orders(2) };

    const both = await Promise.all([plan(body), plan(body)]);
    expect(both.map((a) => a.status)).toEqual([200, 200]);

    const again = await plan(body);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ id: made.id, version: 2 });
    expect(await stopIds(made.id)).toHaveLength(4);
    expect(optimiseTour).toHaveBeenCalledTimes(3);
  });

  it('27: the second click finds the route although the first was saved just as it asked', async () => {
    const ids = await orders(2);
    const body = { consignmentIds: ids, clientKey: 'just-then' };
    const findByClientKey = routesRepo.findByClientKey;
    let first: { id: string } | undefined;
    const lookUp = async (...args: Parameters<typeof findByClientKey>) => {
      const found = await findByClientKey(...args);
      // Not word for word the same, or it would wait for the one it is called from. As
      // when the two clicks reach two servers.
      first = await planned({ ...body, meetDeadlines: true });
      return found;
    };
    // Prisma's own promise type cannot be made by hand; the service only awaits it.
    vi.spyOn(routesRepo, 'findByClientKey').mockImplementationOnce(lookUp as never);

    const second = await plan(body);
    expect(second.status, JSON.stringify(second.body.error)).toBe(200);
    expect(second.body.id).toBe(first!.id);
    expect(await prisma.route.count()).toBe(1);
  });

  it('27: an Add repeated at that same moment answers with the stops it added', async () => {
    const made = await planned({ consignmentIds: await orders(2) });
    const body = { routeId: made.id, version: 1, consignmentIds: await orders(2) };
    const findById = routesRepo.findById;
    const lookUp = async (id: string) => {
      const found = await findById(id);
      await planned({ ...body, meetDeadlines: true });
      return found;
    };
    vi.spyOn(routesRepo, 'findById').mockImplementationOnce(lookUp as never);

    const second = await plan(body);
    expect(second.status, JSON.stringify(second.body.error)).toBe(200);
    expect(second.body).toMatchObject({ id: made.id, version: 2 });
    expect(second.body.stops).toHaveLength(4);
  });

  it.each([
    ['30: a driver off shift is refused, also when he goes home while Google is working', null],
    ['30: also when the orders were his already', 'ali'],
  ])('%s', async (_name, whose) => {
    const was = whose ? { status: 'ASSIGNED', driverId: ali } : { status: 'UNASSIGNED', driverId: null };
    const ids = await orders(2, whose ? { driverId: ali } : {});
    const shift = (onShift: boolean) => prisma.driver.update({ where: { id: ali }, data: { onShift } });

    await shift(false);
    const before = await plan({ consignmentIds: ids });
    expect(before.status).toBe(409);
    expect(before.body.error.message).toMatch(/off shift/i);
    expect(optimiseTour).not.toHaveBeenCalled();

    await shift(true);
    whileGoogleThinks(() => shift(false));
    const during = await plan({ consignmentIds: ids });
    expect(during.status).toBe(409);
    expect(during.body.error.message).toMatch(/off shift/i);
    expect(await order(ids[0]!)).toMatchObject(was);
    expect(await prisma.route.count()).toBe(0);
  });

  it('a parcel signed for while Google is working never loses its driver', async () => {
    const free = await orders(2);
    const [his] = await orders(1, { driverId: bilal, status: 'AT_PICKUP' });
    whileGoogleThinks(() => set([his!], { status: 'PICKED_UP', pickedUpAt: new Date() }));

    const res = await plan({ consignmentIds: [...free, his], moveIds: [his] });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ORDERS_CHANGED');
    expect(refusals(res)).toEqual({ [his!]: 'Changed while the route was being planned' });
    expect(await order(his!)).toMatchObject({ driverId: bilal, status: 'PICKED_UP' });
    expect(await order(free[0]!)).toMatchObject({ status: 'UNASSIGNED', driverId: null });
    expect(await prisma.route.count()).toBe(0);
    expect(await pushes()).toEqual([]);
  });

  it('an address corrected, or an order cancelled by the customer, while Google is working', async () => {
    const ids = await orders(2);
    whileGoogleThinks(() => set([ids[1]!], { receiverLat: 43.95 }));
    const moved = await plan({ consignmentIds: ids });
    expect(moved.status).toBe(409);
    expect(Object.keys(refusals(moved))).toEqual([ids[1]]);

    whileGoogleThinks(() => cancellationNote(ids[0]!));
    const cancelled = await plan({ consignmentIds: ids });
    expect(cancelled.status).toBe(409);
    expect(Object.keys(refusals(cancelled))).toEqual([ids[0]]);
    expect(await prisma.route.count()).toBe(0);
  });

  it('the route being added to changed while Google was working', async () => {
    const made = await planned({ consignmentIds: await orders(2) });
    const [added] = await orders(1);
    whileGoogleThinks(() => prisma.route.update({ where: { id: made.id }, data: { version: 2 } }));

    const res = await plan({ routeId: made.id, version: 1, consignmentIds: [added] });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ROUTE_CHANGED');
    expect(await order(added!)).toMatchObject({ status: 'UNASSIGNED', driverId: null });
  });

  it('asks for two different orders on a new route, for real places, and for an operator', async () => {
    const [id, other] = await orders(2);
    expect((await plan({ consignmentIds: [id, id] })).status).toBe(400);
    expect((await plan({ consignmentIds: [id, other], start: { lat: 0, lng: 0 } })).status).toBe(400);
    expect((await plan({ consignmentIds: [id, other], end: { lat: 0, lng: 0 } })).status).toBe(400);
    expect((await plan({ consignmentIds: [id, other], driverId: 'nobody' })).status).toBe(404);
    const asDriver = await api
      .post('/api/routes/plan')
      .set(authHeader(aliToken))
      .send({ driverId: ali, consignmentIds: [id, other], start: START, clientKey: 'x' });
    expect(asDriver.status).toBe(403);
    expect(optimiseTour).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------ 29: 300 stops */

it('29: a route of 300 orders is created and every order assigned', async () => {
  const free = await orders(200);
  const his = await orders(100, { driverId: bilal });
  const ids = [...free, ...his];
  vi.mocked(optimiseTour).mockImplementationOnce(async (_s, stops) =>
    tour(stops.length, { order: stops.map((_, i) => stops.length - 1 - i) }),
  );

  const from = Date.now();
  const res = await plan({ consignmentIds: ids, moveIds: his });
  const ms = Date.now() - from;

  expect(res.status, JSON.stringify(res.body).slice(0, 500)).toBe(201);
  expect(res.body.stops).toHaveLength(300);
  expect(await stopIds(res.body.id)).toEqual([...ids].reverse());
  expect(await prisma.consignment.count({ where: { driverId: ali, status: 'ASSIGNED' } })).toBe(300);
  expect(await prisma.trackingEvent.count()).toBe(300);
  expect((await pushes()).map((m) => m.title)).toEqual(['100 jobs removed from your run']);
  // Far below the 30 s the transaction may take, also on a slow database.
  expect(ms).toBeLessThan(10_000);

  await forget();
  await send(res.body.id);
  expect((await pushes()).map((m) => m.title)).toEqual(['Route 1: 300 stops']);
});

/* ----------------------------------------------- 32 and 33: delivery times */

describe('delivery times', () => {
  const at = (hours: number) => new Date(Date.now() + hours * HOUR);

  it('32: sends every deadline by default, the earliest one at an address', async () => {
    const [early] = await orders(1, { deliverBefore: at(2) });
    const pin = { receiverLat: 43.71, receiverLng: -79.41 };
    const [later] = await orders(1, { deliverBefore: at(12), ...pin });
    const [sooner] = await orders(1, { deliverBefore: at(5), ...pin });
    // The 2-hour stop first, as Google would answer.
    vi.mocked(optimiseTour).mockImplementationOnce(async (_s, stops) => tour(stops.length));

    const body = await planned({ consignmentIds: [early, later, sooner] });

    expect(body.meetDeadlines).toBe(true);
    const { stops, options } = asked();
    expect(stops).toHaveLength(2);
    expect(options.deadlines).toEqual([
      (await order(early!)).deliverBefore,
      (await order(sooner!)).deliverBefore,
    ]);
    expect(await stopIds(body.id)).toEqual([early, later, sooner]);
    expect(body.late).toEqual([]);
    expect(body.unplaced).toEqual([]);
  });

  it('leaves when the pickup opens, if that is later than now', async () => {
    const opens = at(6);
    const [a] = await orders(1, { pickupAfter: at(3), pickupBefore: at(8) });
    const [b] = await orders(1, { pickupAfter: opens, pickupBefore: at(8) });
    await planned({ consignmentIds: [a, b] });
    expect(asked().options.departAt).toEqual(opens);

    await planned({ consignmentIds: await orders(2) });
    expect(asked(1).options.departAt ?? null).toBeNull();
  });

  it.each([
    ['33: with every stop on the route when the deadlines cannot all be met', true],
    ['with the fastest route too', false],
  ])('names the late stops %s', async (_name, meetDeadlines) => {
    const [onTime] = await orders(1, { deliverBefore: at(3) });
    const [late] = await orders(1, { deliverBefore: at(1), clientReference: `EXT-${n}` });
    const [left] = await orders(1, { deliverBefore: at(9) });
    const arrives = at(2);
    vi.mocked(optimiseTour).mockImplementationOnce(async (_s, stops) =>
      tour(stops.length, { arrivals: [at(1), arrives, null], unplaced: [2] }),
    );

    const body = await planned({ consignmentIds: [onTime, late, left], meetDeadlines });

    expect(asked().options.deadlines?.length ?? 0).toBe(meetDeadlines ? 3 : 0);
    expect(body.stops).toHaveLength(3);
    const row = await order(late!);
    expect(body.late).toEqual([
      {
        consignmentId: late,
        orderNo: row.orderNo,
        clientReference: row.clientReference,
        arrivesAt: arrives.toISOString(),
        dueAt: row.deliverBefore.toISOString(),
      },
    ]);
    expect(body.unplaced).toEqual([
      { consignmentId: left, orderNo: (await order(left!)).orderNo, clientReference: null },
    ]);
  });
});

/* ------------------------------------------------------- 36: the old app */

it('36: an app that shows one route stays on Route 1 until it is finished, and hides the rest', async () => {
  const one = await orders(2);
  const two = await orders(2);
  const [loose] = await orders(1, { driverId: ali });
  const first = await planned({ consignmentIds: one });
  const second = await planned({ consignmentIds: two });
  const me = async () => (await api.get('/api/routes/me').set(authHeader(aliToken))).body.data?.id ?? null;
  const jobs = async () => {
    const res = await api.get('/api/drivers/me/consignments').set(authHeader(aliToken));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return (res.body.data as { id: string }[]).map((j) => j.id).sort();
  };

  // Neither is sent: no route, and none of their orders as loose jobs.
  expect(await me()).toBeNull();
  expect(await jobs()).toEqual([loose]);

  await send(first.id);
  await send(second.id);
  expect(await me()).toBe(first.id);
  expect(await jobs()).toEqual([...one, loose!].sort());

  await set(one, { status: 'DELIVERED', deliveredAt: new Date() });
  expect(await me()).toBe(second.id);
  expect(await jobs()).toEqual(expect.arrayContaining(two));
});
