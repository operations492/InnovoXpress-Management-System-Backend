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
import { sendPush, type PushMessage } from '../src/utils/push.js';

// The call is what we check; no test may reach a real push service.
vi.mock('../src/utils/push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => undefined),
}));

/*
 * DELETE /api/routes/:id: cancelling one route, with what happens to its orders. The
 * numbers in the names are the cases of the plan's table.
 *
 * Routes are written straight into the database: how they are planned is
 * routePlanRequest.test.ts, and nothing here needs the planner.
 */

const HOUR = 3_600_000;
const TOKEN = 'ExponentPushToken[cancel-ali]';
const REASON = 'Customer closed for the day';

let ref: Reference;
let token: string;
let ali: string;
let aliToken: string;

const auth = () => authHeader(token);

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();
  ali = ref.driverId;
  aliToken = await getDriverToken(ali);
  await prisma.user.update({ where: { driverId: ali }, data: { pushToken: TOKEN } });
});

beforeEach(async () => {
  await settle();
  await prisma.route.deleteMany({});
  await cleanConsignments();
  await prisma.driver.update({ where: { id: ali }, data: { active: true, onShift: true } });
  vi.mocked(sendPush).mockClear();
});

/* ------------------------------------------------------------- helpers */

/** Pushes run detached from the request; give the token lookup time to finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

async function pushes(): Promise<PushMessage[]> {
  await settle();
  return vi.mocked(sendPush).mock.calls.flatMap(([batch]) => batch);
}

let n = 0;

async function orders(...statuses: ConsignmentStatus[]): Promise<string[]> {
  const now = Date.now();
  const rows = statuses.map((status) => {
    n += 1;
    return {
      id: `cancel-${String(n).padStart(4, '0')}`,
      orderNo: `CXL-${String(n).padStart(4, '0')}`,
      clientId: ref.clientId,
      driverId: status === 'UNASSIGNED' ? null : ali,
      status,
      assignedAt: new Date(now - HOUR),
      senderName: 'Depot',
      senderLine1: '1 Kennedy Rd',
      senderCity: 'Mississauga',
      receiverName: 'Sana',
      receiverLine1: '2 Main St',
      receiverCity: 'Toronto',
      receiverLat: 43.6 + n * 0.01,
      receiverLng: -79.6,
      pickupAfter: new Date(now - HOUR),
      pickupBefore: new Date(now + 2 * HOUR),
      deliverAfter: new Date(now),
      deliverBefore: new Date(now + 9 * HOUR),
      ...(status === 'DELIVERED' ? { deliveredAt: new Date() } : {}),
    } satisfies Prisma.ConsignmentCreateManyInput;
  });
  await prisma.consignment.createMany({ data: rows });
  return rows.map((r) => r.id);
}

/** An ACTIVE route over these orders. `sent` = the ids the phone was given with it. */
async function route(routeNo: number, ids: string[], sent: string[] | null = ids): Promise<string> {
  const now = new Date();
  const created = await prisma.route.create({
    data: {
      driverId: ali,
      routeNo,
      routeDate: new Date('2026-08-14'),
      startLat: 43.6,
      startLng: -79.6,
      ...(sent
        ? {
            sentAt: now,
            firstSentAt: now,
            sentVersion: 1,
            sentStops: sent.map((consignmentId) => ({ consignmentId, lat: 43.6, lng: -79.6 })),
          }
        : {}),
      stops: {
        createMany: {
          data: ids.map((consignmentId, i) => ({
            consignmentId,
            seq: i + 1,
            plannedLat: 43.6,
            plannedLng: -79.6,
          })),
        },
      },
    },
  });
  return created.id;
}

const cancel = (routeId: string, body: Record<string, unknown> = {}) =>
  api
    .delete(`/api/routes/${routeId}`)
    .set(auth())
    .send({ version: 1, orders: 'unassign', ...body });

const order = (id: string) => prisma.consignment.findUniqueOrThrow({ where: { id } });
const statusOf = async (id: string) => (await order(id)).status;
const routeStatus = async (id: string) =>
  (await prisma.route.findUniqueOrThrow({ where: { id } })).status;
const events = (id: string) =>
  prisma.trackingEvent.findMany({ where: { consignmentId: id }, orderBy: { recordedAt: 'asc' } });

/* ---------------------------------------------------- 14: orders go back */

describe('14: cancelling a route, the orders go back to the queue', () => {
  it('frees what is not collected, leaves the van and the delivered ones, and tells him once', async () => {
    const [waiting, onTheWay, atPickup, onVan, atDoor, delivered] = await orders(
      'ASSIGNED',
      'EN_ROUTE_TO_PICKUP',
      'AT_PICKUP',
      'PICKED_UP',
      'AT_DELIVERY',
      'DELIVERED',
    );
    const one = await route(1, await orders('ASSIGNED', 'ASSIGNED'));
    const two = await route(2, [waiting!, onTheWay!, atPickup!, onVan!, atDoor!, delivered!]);
    const three = await route(3, await orders('ASSIGNED', 'ASSIGNED'));

    const res = await cancel(two);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ routeId: two, routeNo: 2, unassigned: 3, cancelled: 0, kept: 2 });

    for (const id of [waiting!, onTheWay!, atPickup!]) {
      expect(await order(id)).toMatchObject({ status: 'UNASSIGNED', driverId: null, assignedAt: null });
      const [event, ...rest] = await events(id);
      expect(rest).toEqual([]);
      expect(event).toMatchObject({
        toStatus: 'UNASSIGNED',
        driverId: ali,
        note: 'Route 2 cancelled',
        isOverride: id !== waiting,
      });
    }
    expect(await order(onVan!)).toMatchObject({ status: 'PICKED_UP', driverId: ali });
    expect(await order(atDoor!)).toMatchObject({ status: 'AT_DELIVERY', driverId: ali });
    expect(await statusOf(delivered!)).toBe('DELIVERED');
    expect(await prisma.trackingEvent.count()).toBe(3);

    // Only this one, and the others keep their numbers.
    expect(await routeStatus(two)).toBe('SUPERSEDED');
    const left = await prisma.route.findMany({
      where: { status: 'ACTIVE' },
      orderBy: { routeNo: 'asc' },
      select: { id: true, routeNo: true, version: true },
    });
    expect(left).toEqual([
      { id: one, routeNo: 1, version: 1 },
      { id: three, routeNo: 3, version: 1 },
    ]);

    expect(await pushes()).toEqual([
      expect.objectContaining({
        to: TOKEN,
        title: 'Route 2 cancelled',
        body: '3 jobs removed, 2 parcels still with you',
        data: { kind: 'route-cancelled', routeId: two },
      }),
    ]);
  });

  it('says nothing about a route he was never sent', async () => {
    const ids = await orders('ASSIGNED', 'ASSIGNED');
    const res = await cancel(await route(1, ids, null));

    expect(res.body).toMatchObject({ unassigned: 2, kept: 0 });
    expect(await statusOf(ids[0]!)).toBe('UNASSIGNED');
    expect(await pushes()).toEqual([]);
  });

  it('counts only the jobs his phone listed', async () => {
    const ids = await orders('ASSIGNED', 'ASSIGNED', 'ASSIGNED');
    // The third was added after the last Send.
    const res = await cancel(await route(1, ids, ids.slice(0, 2)));

    expect(res.body).toMatchObject({ unassigned: 3 });
    expect((await pushes()).map((m) => m.body)).toEqual(['2 jobs removed']);
  });

  it('says nothing when all he had seen is delivered', async () => {
    const ids = await orders('DELIVERED', 'ASSIGNED');
    await cancel(await route(1, ids, ids.slice(0, 1)));
    expect(await statusOf(ids[1]!)).toBe('UNASSIGNED');
    expect(await pushes()).toEqual([]);
  });

  it('tells him about a job he had begun before it went on an unsent route', async () => {
    const [begun, waiting] = await orders('EN_ROUTE_TO_PICKUP', 'ASSIGNED');
    await cancel(await route(1, [begun!, waiting!], null));

    expect(await statusOf(begun!)).toBe('UNASSIGNED');
    expect(await pushes()).toEqual([
      expect.objectContaining({
        title: 'Job removed from your run',
        data: { kind: 'task-removed', taskIds: [begun] },
      }),
    ]);
  });

  it('leaves alone an order that is no longer this driver’s or is closed off', async () => {
    const [mine, his, failed] = await orders('ASSIGNED', 'ASSIGNED', 'FAILED');
    await prisma.consignment.update({ where: { id: his }, data: { driverId: ref.driverBId } });

    const res = await cancel(await route(1, [mine!, his!, failed!]));

    expect(res.body).toMatchObject({ unassigned: 1, kept: 0 });
    expect(await order(his!)).toMatchObject({ driverId: ref.driverBId, status: 'ASSIGNED' });
    expect(await statusOf(failed!)).toBe('FAILED');
  });
});

/* ------------------------------------------- 15: the orders are cancelled */

describe('15: cancelling a route and its orders', () => {
  it('cancels all that is not delivered, with the reason, and asks for the parcels back', async () => {
    const [waiting, atPickup, onVan, delivered] = await orders(
      'ASSIGNED',
      'AT_PICKUP',
      'EN_ROUTE_TO_DELIVERY',
      'DELIVERED',
    );
    const other = await orders('ASSIGNED', 'ASSIGNED');
    await route(1, other);
    const two = await route(2, [waiting!, atPickup!, onVan!, delivered!]);

    const res = await cancel(two, { orders: 'cancel', reason: REASON });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ routeId: two, routeNo: 2, unassigned: 0, cancelled: 3, kept: 0 });
    for (const id of [waiting!, atPickup!, onVan!]) {
      // The driver stays on the order, as the record of who had it.
      expect(await order(id)).toMatchObject({ status: 'CANCELLED', driverId: ali });
      expect(await events(id)).toEqual([
        expect.objectContaining({ toStatus: 'CANCELLED', driverId: ali, note: REASON, isOverride: true }),
      ]);
    }
    expect(await statusOf(delivered!)).toBe('DELIVERED');
    expect(await statusOf(other[0]!)).toBe('ASSIGNED');
    expect(await routeStatus(two)).toBe('SUPERSEDED');
    expect((await pushes()).map((m) => [m.title, m.body])).toEqual([
      ['Route 2 cancelled', '2 jobs removed. Return 1 parcel to dispatch.'],
    ]);
  });

  it('asks why', async () => {
    const ids = await orders('ASSIGNED');
    const id = await route(1, ids);
    expect((await cancel(id, { orders: 'cancel' })).status).toBe(400);
    expect(await statusOf(ids[0]!)).toBe('ASSIGNED');
    expect(await routeStatus(id)).toBe('ACTIVE');
  });
});

/* --------------------------------------------------------- what can go wrong */

describe('one cancel, once', () => {
  it('27: a double click cancels once and sends one message', async () => {
    const ids = await orders('ASSIGNED', 'ASSIGNED');
    const id = await route(1, ids);

    const answers = await Promise.all([cancel(id), cancel(id)]);

    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)!.body.error.code).toBe('ROUTE_CHANGED');
    expect(await events(ids[0]!)).toHaveLength(1);
    expect(await pushes()).toHaveLength(1);
  });

  it('28: is done although the message never reaches him; his next refresh shows it', async () => {
    const id = await route(1, await orders('ASSIGNED', 'ASSIGNED'));
    const onHisPhone = async () =>
      (await api.get('/api/routes/mine').set(authHeader(aliToken))).body.data.map(
        (r: { id: string }) => r.id,
      );
    expect(await onHisPhone()).toEqual([id]);

    vi.mocked(sendPush).mockRejectedValueOnce(new Error('no signal'));
    expect((await cancel(id)).status).toBe(200);
    expect(await pushes()).toHaveLength(1);

    expect(await onHisPhone()).toEqual([]);
  });

  it('26: is refused when a colleague changed the route meanwhile', async () => {
    const ids = await orders('ASSIGNED', 'ASSIGNED');
    const id = await route(1, ids);
    await prisma.route.update({ where: { id }, data: { version: 2 } });

    const res = await cancel(id);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ROUTE_CHANGED');
    expect(await statusOf(ids[0]!)).toBe('ASSIGNED');
    expect(await routeStatus(id)).toBe('ACTIVE');
    expect(await pushes()).toEqual([]);
  });

  it('a parcel signed for at that very moment stays with the driver', async () => {
    const ids = await orders('ASSIGNED', 'AT_PICKUP');
    const id = await route(1, ids);

    let answer: Promise<{ body: unknown }> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.consignment.update({ where: { id: ids[1] }, data: { status: 'PICKED_UP' } });
      answer = cancel(id).then((res) => res);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    expect((await answer!).body).toMatchObject({ unassigned: 1, kept: 1 });
    expect(await order(ids[1]!)).toMatchObject({ status: 'PICKED_UP', driverId: ali });
  });

  it('answers 404 for a route that does not exist and 403 for a driver', async () => {
    expect((await cancel('nope')).status).toBe(404);
    const id = await route(1, await orders('ASSIGNED'));
    const asDriver = await api
      .delete(`/api/routes/${id}`)
      .set(authHeader(aliToken))
      .send({ version: 1, orders: 'unassign' });
    expect(asDriver.status).toBe(403);
    expect(await routeStatus(id)).toBe('ACTIVE');
  });

  it('works on a route from before numbers', async () => {
    const id = await route(1, await orders('ASSIGNED'));
    await prisma.route.update({ where: { id }, data: { routeNo: null, routeDate: null } });
    const res = await cancel(id);
    expect(res.body).toMatchObject({ routeNo: 1, unassigned: 1 });
    expect((await pushes()).map((m) => m.title)).toEqual(['Route 1 cancelled']);
  });

  it('handles a large route in one go', async () => {
    const ids = await orders(...Array.from({ length: 300 }, () => 'ASSIGNED' as const));
    const res = await cancel(await route(1, ids));
    expect(res.body).toMatchObject({ unassigned: 300 });
    expect(await prisma.consignment.count({ where: { status: 'UNASSIGNED' } })).toBe(300);
    expect((await pushes()).map((m) => m.body)).toEqual(['300 jobs removed']);
  });
});

/* ------------------------------------------- 19: the last order leaves */

describe('19: a route closes itself when nothing is left to do', () => {
  const unassign = (consignmentIds: string[]) =>
    api.post('/api/consignments/unassign-bulk').set(auth()).send({ consignmentIds });

  it('with the job message only, and the other routes stay', async () => {
    const last = await orders('ASSIGNED');
    const id = await route(1, last);
    const other = await route(2, await orders('ASSIGNED', 'ASSIGNED'));

    expect((await unassign(last)).status).toBe(200);

    expect(await routeStatus(id)).toBe('SUPERSEDED');
    expect(await routeStatus(other)).toBe('ACTIVE');
    expect((await pushes()).map((m) => m.title)).toEqual(['Job removed from your run']);
  });

  it('as Completed when the rest was delivered', async () => {
    const [delivered, last] = await orders('DELIVERED', 'ASSIGNED');
    const id = await route(1, [delivered!, last!]);

    await unassign([last!]);
    expect(await routeStatus(id)).toBe('COMPLETED');
  });
});
