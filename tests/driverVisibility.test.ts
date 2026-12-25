import { describe, it, expect, afterAll, beforeAll, beforeEach } from 'vitest';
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

/*
 * Which of a driver's orders his phone may list as jobs.
 *
 * An order on a planned route is his from the moment it is planned, but he must not see
 * it before the route is Sent. An app from before several routes (it sends no
 * X-App-Version) shows one route at a time, so there the other sent routes wait too: their
 * orders would look like loose jobs.
 *
 * Routes are written straight into the database, so no routing engine is needed.
 */

let ref: Reference;
let token: string;
let driverToken: string;

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();
  driverToken = await getDriverToken(ref.driverId);
});

beforeEach(async () => {
  await cleanConsignments();
  await prisma.route.deleteMany({});
});

afterAll(async () => {
  await prisma.route.deleteMany({});
});

const auth = () => authHeader(token);
/** The build that lists several routes. */
const newApp = () => ({ ...authHeader(driverToken), 'X-App-Version': '1.2.0' });
/** The build on phones today. */
const oldApp = () => authHeader(driverToken);

async function assignedOrder(driverId = ref.driverId): Promise<string> {
  const created = await api
    .post('/api/consignments')
    .set(auth())
    .send(buildConsignment(ref.clientId));
  const id = created.body.id as string;
  const assigned = await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId });
  expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
  return id;
}

const orders = (n: number) => Promise.all(Array.from({ length: n }, () => assignedOrder()));

interface Plan {
  /** What the plan holds now. */
  stops: string[];
  /** What the last Send gave the phone. Left out: never Sent. Null: Sent before copies were kept. */
  sent?: string[] | null;
  /** Hours ago of the first Send; the last one is always just now. */
  firstSentHoursAgo?: number;
  driverId?: string;
  status?: 'ACTIVE' | 'SUPERSEDED' | 'COMPLETED';
}

async function route(plan: Plan): Promise<string> {
  const now = new Date();
  const created = await prisma.route.create({
    data: {
      driverId: plan.driverId ?? ref.driverId,
      status: plan.status ?? 'ACTIVE',
      startLat: 43.6,
      startLng: -79.6,
      ...(plan.sent === undefined
        ? {}
        : {
            sentAt: now,
            sentVersion: 1,
            firstSentAt: new Date(now.getTime() - (plan.firstSentHoursAgo ?? 0) * 3_600_000),
            ...(plan.sent
              ? {
                  sentStops: plan.sent.map((consignmentId) => ({
                    consignmentId,
                    lat: 43.7,
                    lng: -79.4,
                  })),
                }
              : {}),
          }),
      stops: {
        create: plan.stops.map((consignmentId, i) => ({
          consignmentId,
          seq: i + 1,
          plannedLat: 43.7,
          plannedLng: -79.4,
        })),
      },
    },
  });
  return created.id;
}

const setStatus = (id: string, status: 'EN_ROUTE_TO_PICKUP' | 'DELIVERED' | 'CANCELLED') =>
  prisma.consignment.update({
    where: { id },
    data: { status, ...(status === 'DELIVERED' ? { deliveredAt: new Date() } : {}) },
  });

async function listed(as: Record<string, string>, query: Record<string, string> = {}) {
  const res = await api.get('/api/drivers/me/consignments').query(query).set(as);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return {
    ids: new Set((res.body.data as { id: string }[]).map((o) => o.id)),
    total: res.body.meta?.total as number | undefined,
  };
}

describe('a route that was not Sent', () => {
  it('keeps its orders off the phone, on both apps, and the loose jobs stay', async () => {
    const [planned, loose] = await orders(2);
    await route({ stops: [planned] });

    expect((await listed(newApp())).ids).toEqual(new Set([loose]));
    expect((await listed(oldApp())).ids).toEqual(new Set([loose]));
  });

  it('leaves them out of the count and of every slice too', async () => {
    const [planned, loose] = await orders(2);
    await route({ stops: [planned] });

    const page = await listed(newApp(), { scope: 'live', page: '1', pageSize: '20' });
    expect(page).toEqual({ ids: new Set([loose]), total: 1 });
    expect((await listed(newApp(), { includeDelivered: 'true' })).ids).toEqual(new Set([loose]));
  });

  it('never hides an order that was started or delivered', async () => {
    const [started, done, waiting] = await orders(3);
    await setStatus(started, 'EN_ROUTE_TO_PICKUP');
    await setStatus(done, 'DELIVERED');
    await route({ stops: [started, done, waiting] });

    expect((await listed(newApp())).ids).toEqual(new Set([started]));
    expect((await listed(newApp(), { scope: 'delivered' })).ids).toEqual(new Set([done]));
    expect((await listed(newApp(), { includeDelivered: 'true' })).ids).toEqual(
      new Set([started, done]),
    );
  });

  it('still answers for the order itself: the driver holds it', async () => {
    const [planned] = await orders(1);
    await route({ stops: [planned] });

    const res = await api.get(`/api/consignments/${planned}`).set(newApp());
    expect(res.status).toBe(200);
  });

  it('shows them once it is Sent', async () => {
    const [a, b] = await orders(2);
    const id = await route({ stops: [a, b] });
    expect((await listed(newApp())).ids).toEqual(new Set());

    const sent = await api.post(`/api/routes/${id}/send`).set(auth());
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);

    expect((await listed(newApp())).ids).toEqual(new Set([a, b]));
    expect((await listed(oldApp())).ids).toEqual(new Set([a, b]));
  });
});

describe('a route that changed since it was Sent', () => {
  it('hides what was added until the Resend', async () => {
    const [sent, added] = await orders(2);
    await route({ stops: [sent, added], sent: [sent] });

    expect((await listed(newApp())).ids).toEqual(new Set([sent]));
    expect((await listed(oldApp())).ids).toEqual(new Set([sent]));
  });

  it('keeps an order that was taken off by hand, because the phone keeps that stop', async () => {
    const [kept, removed] = await orders(2);
    await route({ stops: [kept], sent: [kept, removed] });

    expect((await listed(newApp())).ids).toEqual(new Set([kept, removed]));
    expect((await listed(oldApp())).ids).toEqual(new Set([kept, removed]));
  });

  it('reads the live stops of a route Sent before copies were kept', async () => {
    const [a, b] = await orders(2);
    await route({ stops: [a, b], sent: null });

    expect((await listed(newApp())).ids).toEqual(new Set([a, b]));
  });
});

describe('several Sent routes', () => {
  it('are all listed by the new app, and one at a time by the old one', async () => {
    const [first, second, loose] = await orders(3);
    // Route 1 was Resent after Route 2: only the first Send counts, or the screens would
    // change route in the middle of loading.
    await route({ stops: [second], sent: [second], firstSentHoursAgo: 1 });
    await route({ stops: [first], sent: [first], firstSentHoursAgo: 2 });

    expect((await listed(newApp())).ids).toEqual(new Set([first, second, loose]));
    expect((await listed(oldApp())).ids).toEqual(new Set([first, loose]));
    // 1.1.0 says its version, but it shows one route like the builds before it.
    const app110 = { ...oldApp(), 'X-App-Version': '1.1.0' };
    expect((await listed(app110)).ids).toEqual(new Set([first, loose]));
    const page = await listed(oldApp(), { scope: 'live', page: '1', pageSize: '20' });
    expect(page.total).toBe(2);
  });

  it('move on to the next one when the first has nothing left to do', async () => {
    const [done, cancelled, next, later] = await orders(4);
    await setStatus(done, 'DELIVERED');
    await setStatus(cancelled, 'CANCELLED');
    await route({ stops: [done], sent: [done, cancelled], firstSentHoursAgo: 3 });
    await route({ stops: [next], sent: [next], firstSentHoursAgo: 2 });
    await route({ stops: [later], sent: [later], firstSentHoursAgo: 1 });

    expect((await listed(oldApp())).ids).toEqual(new Set([next]));
  });

  it('stay on the one the driver has begun', async () => {
    const [first, begun, rest] = await orders(3);
    await setStatus(begun, 'EN_ROUTE_TO_PICKUP');
    await route({ stops: [first], sent: [first], firstSentHoursAgo: 2 });
    await route({ stops: [begun, rest], sent: [begun, rest], firstSentHoursAgo: 1 });

    expect((await listed(oldApp())).ids).toEqual(new Set([begun, rest]));
  });

  it('stay on the one he is loading when the finished one is sent again with a new stop', async () => {
    const [done, added, loading, rest] = await orders(4);
    await setStatus(done, 'DELIVERED');
    await setStatus(loading, 'EN_ROUTE_TO_PICKUP');
    await setStatus(rest, 'EN_ROUTE_TO_PICKUP');
    await route({ stops: [done, added], sent: [done, added], firstSentHoursAgo: 2 });
    const second = await route({ stops: [loading, rest], sent: [loading, rest], firstSentHoursAgo: 1 });

    expect((await listed(oldApp())).ids).toEqual(new Set([loading, rest]));
    expect((await api.get('/api/routes/me').set(oldApp())).body.data.id).toBe(second);
  });

  it('are not held back by an order that went to another driver or was cancelled', async () => {
    const [gone, cancelled, mine] = await orders(3);
    await prisma.consignment.update({
      where: { id: gone },
      data: { driverId: ref.driverBId, status: 'EN_ROUTE_TO_PICKUP' },
    });
    await setStatus(cancelled, 'CANCELLED');
    await route({ stops: [], sent: [gone, cancelled], firstSentHoursAgo: 2 });
    await route({ stops: [mine], sent: [mine], firstSentHoursAgo: 1 });

    expect((await listed(oldApp())).ids).toEqual(new Set([mine]));
  });

  it('are one at a time for a version the server cannot read', async () => {
    const [first, second] = await orders(2);
    await route({ stops: [first], sent: [first], firstSentHoursAgo: 2 });
    await route({ stops: [second], sent: [second], firstSentHoursAgo: 1 });

    const ids = (await listed({ ...oldApp(), 'X-App-Version': 'dev' })).ids;
    expect(ids).toEqual(new Set([first]));
  });

  it('match the route /api/routes/me answers with', async () => {
    const [first, second] = await orders(2);
    await route({ stops: [second], sent: [second], firstSentHoursAgo: 1 });
    await route({ stops: [first], sent: [first], firstSentHoursAgo: 2 });

    const me = await api.get('/api/routes/me').set(oldApp());
    const stops = (me.body.data.stops as { consignmentId: string }[]).map((s) => s.consignmentId);
    expect((await listed(oldApp())).ids).toEqual(new Set(stops));
  });
});

describe('routes that hide nothing', () => {
  it('are the closed ones and those of another driver', async () => {
    const [cancelledRoute, finishedRoute, other] = await orders(3);
    await route({ stops: [cancelledRoute], status: 'SUPERSEDED' });
    await route({ stops: [finishedRoute], sent: [finishedRoute], status: 'COMPLETED' });
    await route({ stops: [other], driverId: ref.driverBId });

    const all = new Set([cancelledRoute, finishedRoute, other]);
    expect((await listed(newApp())).ids).toEqual(all);
    expect((await listed(oldApp())).ids).toEqual(all);
  });
});
