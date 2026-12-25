import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

/** Every push the backend would have sent; nothing leaves the test. */
const pushes = vi.hoisted(
  () => [] as { to: string; title: string; body: string; data?: Record<string, unknown> }[],
);
vi.mock('../src/utils/push.js', async (original) => ({
  ...(await original<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async (messages: typeof pushes) => {
    pushes.push(...messages);
  }),
}));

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

let ref: Reference;
let token: string;
let secondDriverId: string;

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();

  const second = await prisma.driver.upsert({
    where: { code: 'test-driver-2' },
    update: { name: 'Second Driver', active: true, onShift: true },
    create: { name: 'Second Driver', code: 'test-driver-2', active: true, onShift: true },
  });
  secondDriverId = second.id;

  for (const id of [ref.driverId, ref.driverBId]) {
    await prisma.user.update({ where: { driverId: id }, data: { pushToken: phoneOf(id) } });
  }
});

beforeEach(async () => {
  await prisma.route.deleteMany({});
  await cleanConsignments();
  await settle();
  pushes.length = 0;
});

const auth = () => authHeader(token);

async function newOrder(overrides: Record<string, unknown> = {}) {
  const res = await api
    .post('/api/consignments')
    .set(auth())
    .send(buildConsignment(ref.clientId, overrides));
  return res.body.id as string;
}

const phoneOf = (driverId: string) => `ExponentPushToken[${driverId}]`;
/** Pushes go out after the response, so let anything in flight land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

async function pushesTo(driverId: string) {
  await settle();
  return pushes.filter((m) => m.to === phoneOf(driverId));
}

describe('POST /api/consignments/:id/assign', () => {
  it('attaches a driver and moves the order to assigned', async () => {
    const id = await newOrder();

    const res = await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: ref.driverId });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ASSIGNED');
    expect(res.body.statusLabel).toBe('Assigned');
    expect(res.body.driver.id).toBe(ref.driverId);
    expect(res.body.assignedAt).not.toBeNull();
  });

  it('records the assignment in the timeline', async () => {
    const id = await newOrder();
    const res = await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: ref.driverId });

    // Newest first: the assignment, then the original logging event.
    expect(res.body.timeline).toHaveLength(2);
    expect(res.body.timeline[0].fromStatus).toBe('UNASSIGNED');
    expect(res.body.timeline[0].toStatus).toBe('ASSIGNED');
    expect(res.body.timeline[0].driver.id).toBe(ref.driverId);
    expect(res.body.timeline[0].note).toContain('Assigned to');
  });

  it('swaps the driver while the run has not started', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId: ref.driverId });

    const res = await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: secondDriverId });

    expect(res.status).toBe(200);
    expect(res.body.driver.id).toBe(secondDriverId);
    expect(res.body.status).toBe('ASSIGNED');
    expect(res.body.timeline[0].note).toContain('Reassigned from');
  });

  it('refuses to reassign the same driver', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId: ref.driverId });

    const res = await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: ref.driverId });

    expect(res.status).toBe(409);
  });

  it('refuses once the driver is already on the road', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId: ref.driverId });
    await prisma.consignment.update({
      where: { id },
      data: { status: 'EN_ROUTE_TO_PICKUP' },
    });

    const res = await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: secondDriverId });

    expect(res.status).toBe(409);
  });

  it('rejects an unknown driver', async () => {
    const id = await newOrder();
    const res = await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: 'drv_nope' });

    expect(res.status).toBe(400);
  });

  it('rejects an inactive driver', async () => {
    const inactive = await prisma.driver.upsert({
      where: { code: 'test-driver-off' },
      update: { active: false },
      create: { name: 'Retired Driver', code: 'test-driver-off', active: false },
    });
    const id = await newOrder();

    const res = await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: inactive.id });

    expect(res.status).toBe(400);
  });

  it('404s for an unknown consignment', async () => {
    const res = await api
      .post('/api/consignments/cl_nope/assign')
      .set(auth())
      .send({ driverId: ref.driverId });

    expect(res.status).toBe(404);
  });

  it('requires a token', async () => {
    const id = await newOrder();
    const res = await api
      .post(`/api/consignments/${id}/assign`)
      .send({ driverId: ref.driverId });

    expect(res.status).toBe(401);
  });
});

describe('DELETE /api/consignments/:id/assign', () => {
  it('returns the order to the unassigned queue', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId: ref.driverId });

    const res = await api.delete(`/api/consignments/${id}/assign`).set(auth());

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('UNASSIGNED');
    expect(res.body.driver).toBeNull();
    expect(res.body.assignedAt).toBeNull();
    expect(res.body.timeline[0].toStatus).toBe('UNASSIGNED');
  });

  it('refuses when no driver is attached', async () => {
    const id = await newOrder();
    const res = await api.delete(`/api/consignments/${id}/assign`).set(auth());
    expect(res.status).toBe(409);
  });

  it('refuses once the run has started', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId: ref.driverId });
    await prisma.consignment.update({
      where: { id },
      data: { status: 'AT_PICKUP' },
    });

    const res = await api.delete(`/api/consignments/${id}/assign`).set(auth());
    expect(res.status).toBe(409);
  });
});

describe('failed and cancelled orders', () => {
  /** Closed off by dispatch, still carrying the driver who had it unless `driverId` is null. */
  async function closedOrder(status: 'FAILED' | 'CANCELLED', driverId: string | null = ref.driverId) {
    const id = await newOrder();
    await prisma.consignment.update({ where: { id }, data: { status, driverId } });
    return id;
  }
  const assign = (id: string, driverId: string) =>
    api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId });
  const rowOf = (id: string) =>
    prisma.consignment.findUniqueOrThrow({ where: { id }, select: { status: true, driverId: true } });

  it('answers an assign with CANCELLATION_ON_FILE when the status alone says cancelled', async () => {
    const id = await closedOrder('CANCELLED', null);

    const res = await assign(id, ref.driverId);

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'CANCELLATION_ON_FILE',
      message: 'This order is cancelled. Reinstate it to assign a driver.',
    });
    expect(await rowOf(id)).toEqual({ status: 'CANCELLED', driverId: null });
  });

  it("names who cancelled when the customer's cancellation is on file", async () => {
    const id = await closedOrder('CANCELLED');
    await prisma.consignmentNote.create({
      data: {
        consignmentId: id,
        kind: 'CANCELLATION',
        body: 'No longer needed',
        contactName: 'Sana Yousaf',
        contactChannel: 'PHONE',
        statusAtWrite: 'ASSIGNED',
        authorUserId: 'someone',
        authorName: 'Dispatch Dana',
        authorRole: 'operator',
      },
    });

    const res = await assign(id, ref.driverBId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CANCELLATION_ON_FILE');
    expect(res.body.error.message).toMatch(/^Cancelled by customer .*\(Dispatch Dana\)\. Reinstate it in the Ops Log/);
  });

  it('refuses to assign a failed order, with a driver on it or not', async () => {
    const withDriver = await closedOrder('FAILED');
    const without = await closedOrder('FAILED', null);

    for (const id of [withDriver, without]) {
      const res = await assign(id, ref.driverBId);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe('This order is marked Failed. Restart it to assign a driver.');
    }
  });

  it('lists both in failed[] of a bulk assign and still assigns the rest', async () => {
    const cancelled = await closedOrder('CANCELLED');
    const failed = await closedOrder('FAILED');
    const fine = await newOrder();

    const res = await api
      .post('/api/consignments/assign-bulk')
      .set(auth())
      .send({ consignmentIds: [cancelled, failed, fine], driverId: ref.driverId });

    expect(res.status).toBe(200);
    expect(res.body.assigned).toEqual([fine]);
    expect(res.body.failed).toEqual([
      expect.objectContaining({ id: cancelled, code: 'CANCELLATION_ON_FILE' }),
      expect.objectContaining({ id: failed, code: 'CONFLICT' }),
    ]);
  });

  it('refuses to unassign them, alone or in bulk: the driver stays on record', async () => {
    const cancelled = await closedOrder('CANCELLED');
    const failed = await closedOrder('FAILED');

    for (const id of [cancelled, failed]) {
      const res = await api.delete(`/api/consignments/${id}/assign`).set(auth());
      expect(res.status).toBe(409);
    }
    const bulk = await api
      .post('/api/consignments/unassign-bulk')
      .set(auth())
      .send({ consignmentIds: [cancelled, failed] });

    expect(bulk.status).toBe(200);
    expect(bulk.body.counts).toEqual({ requested: 2, unassigned: 0, failed: 2 });
    expect(await rowOf(cancelled)).toEqual({ status: 'CANCELLED', driverId: ref.driverId });
    expect(await rowOf(failed)).toEqual({ status: 'FAILED', driverId: ref.driverId });
  });

  it('answers a driver moving one in bulk exactly as if it were not theirs', async () => {
    const cancelled = await closedOrder('CANCELLED');
    const someoneElses = await newOrder();
    const driver = await getDriverToken(ref.driverId);

    const res = await api
      .post('/api/consignments/status-bulk')
      .set(authHeader(driver))
      .send({ consignmentIds: [cancelled, someoneElses], status: 'EN_ROUTE_TO_PICKUP' });

    expect(res.status).toBe(200);
    const answer = {
      orderNo: null,
      clientReference: null,
      code: 'FORBIDDEN',
      message: 'This consignment is not assigned to you',
    };
    expect(res.body.failed).toEqual([
      { id: cancelled, ...answer },
      { id: someoneElses, ...answer },
    ]);
  });

  it('never lets a manual step move one, whoever asks', async () => {
    const id = await closedOrder('FAILED');

    const res = await api
      .patch(`/api/consignments/${id}/status`)
      .set(auth())
      .send({ status: 'EN_ROUTE_TO_PICKUP' });

    expect(res.status).toBe(409);
    expect((await rowOf(id)).status).toBe('FAILED');
  });
});

describe('many orders at once', () => {
  const bulk = (path: 'assign-bulk' | 'unassign-bulk' | 'status-bulk', body: object) =>
    api.post(`/api/consignments/${path}`).set(auth()).send(body);
  const eventsOf = (ids: string[]) =>
    prisma.trackingEvent.findMany({ where: { consignmentId: { in: ids }, fromStatus: { not: null } } });

  /** `n` orders, already with a driver when one is named. */
  async function orders(n: number, driverId?: string, status = 'ASSIGNED') {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) ids.push(await newOrder());
    if (driverId) {
      await prisma.consignment.updateMany({
        where: { id: { in: ids } },
        data: { driverId, status: status as 'ASSIGNED', assignedAt: EARLIER },
      });
    }
    return ids;
  }
  const EARLIER = new Date('2026-03-02T12:00:00.001Z');

  it('assigns the ones it can in one step, answers in the order asked and tells each driver once', async () => {
    const [free, swapped] = [await orders(6), await orders(5, ref.driverBId)];
    const [started] = await orders(1, ref.driverBId, 'AT_PICKUP');
    const [already] = await orders(1, ref.driverId);
    // As an operator's selection comes: every kind mixed, and one of them twice.
    const good = free.flatMap((id, i) => [id, swapped[i]].filter((x): x is string => Boolean(x)));
    const asked = [started!, ...good.slice(0, 4), already!, ...good.slice(4), 'cl_nope', good[0]!];

    const res = await bulk('assign-bulk', { consignmentIds: asked, driverId: ref.driverId });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.driverId).toBe(ref.driverId);
    expect(res.body.assigned).toEqual(good);
    expect(res.body.failed.map((f: { id: string }) => f.id)).toEqual([started, already, 'cl_nope']);
    expect(res.body.counts).toEqual({ requested: 14, assigned: 11, failed: 3 });

    const rows = await prisma.consignment.findMany({ where: { id: { in: good } } });
    expect(rows.every((r) => r.status === 'ASSIGNED' && r.driverId === ref.driverId)).toBe(true);
    // Only an order that had no driver is assigned from now.
    for (const row of rows) {
      const kept = row.assignedAt?.getTime() === EARLIER.getTime();
      expect(kept, row.id).toBe(swapped.includes(row.id));
    }

    const events = await eventsOf(good);
    expect(events).toHaveLength(11);
    expect(new Set(events.map((e) => e.recordedAt.getTime())).size).toBe(1);
    expect(new Set(events.map((e) => e.note))).toEqual(
      new Set(['Assigned to Test Driver', 'Reassigned from Test Driver B to Test Driver']),
    );
    expect(events.every((e) => !e.isOverride && e.driverId === ref.driverId)).toBe(true);

    expect(await pushesTo(ref.driverId)).toMatchObject([{ title: '11 new jobs assigned' }]);
    expect(await pushesTo(ref.driverBId)).toMatchObject([
      { title: '5 jobs removed from your run', data: { kind: 'task-removed', taskIds: swapped } },
    ]);
  });

  it('names a refused order by both numbers, and a missing one by neither', async () => {
    const id = await newOrder({ clientReference: 'PO-1001' });
    const { orderNo } = await prisma.consignment.findUniqueOrThrow({ where: { id } });

    const res = await bulk('unassign-bulk', { consignmentIds: [id, 'cl_nope'] });

    expect(res.body.unassigned).toEqual([]);
    expect(res.body.failed).toEqual([
      {
        id,
        orderNo,
        clientReference: 'PO-1001',
        code: 'CONFLICT',
        message: 'No driver is assigned to this order',
      },
      {
        id: 'cl_nope',
        orderNo: null,
        clientReference: null,
        code: 'NOT_FOUND',
        message: 'Consignment not found',
      },
    ]);
  });

  it('unassigns from several drivers in one step, one message each', async () => {
    const [mine, theirs] = [await orders(3, ref.driverId), await orders(2, ref.driverBId)];
    const asked = [theirs[0]!, ...mine, theirs[1]!];

    const res = await bulk('unassign-bulk', { consignmentIds: asked });

    expect(res.body.unassigned).toEqual(asked);
    expect(res.body.counts).toEqual({ requested: 5, unassigned: 5, failed: 0 });
    const rows = await prisma.consignment.findMany({ where: { id: { in: asked } } });
    expect(rows.every((r) => r.status === 'UNASSIGNED' && !r.driverId && !r.assignedAt)).toBe(true);
    const events = await eventsOf(asked);
    expect(new Set(events.map((e) => e.recordedAt.getTime())).size).toBe(1);
    // On the timeline it is the driver who lost it.
    expect(events.filter((e) => e.driverId === ref.driverBId).map((e) => e.note)).toEqual([
      'Unassigned from Test Driver B',
      'Unassigned from Test Driver B',
    ]);

    expect(await pushesTo(ref.driverId)).toMatchObject([{ title: '3 jobs removed from your run' }]);
    expect(await pushesTo(ref.driverBId)).toMatchObject([{ title: '2 jobs removed from your run' }]);
  });

  it('two dispatchers taking the same orders at the same moment wait for each other', async () => {
    const ids = await orders(12);

    const [a, b] = await Promise.all([
      bulk('assign-bulk', { consignmentIds: ids, driverId: ref.driverId }),
      bulk('assign-bulk', { consignmentIds: [...ids].reverse(), driverId: ref.driverBId }),
    ]);

    expect([a.status, b.status]).toEqual([200, 200]);
    const rows = await prisma.consignment.findMany({ where: { id: { in: ids } } });
    // One step after the other, never half of each.
    expect(new Set(rows.map((r) => r.driverId)).size).toBe(1);
    const loser = rows[0]!.driverId === ref.driverId ? ref.driverBId : ref.driverId;
    expect((await pushesTo(loser)).map((m) => m.title).sort()).toEqual([
      '12 jobs removed from your run',
      '12 new jobs assigned',
    ]);
  });

  it('decides on what an order is once it gets hold of it, not on what it was', async () => {
    const [collected, fine] = await orders(2, ref.driverBId);
    let answer!: Promise<{ status: number; body: { assigned: string[]; failed: { id: string; message: string }[] } }>;

    await prisma.$transaction(
      async (tx) => {
        await tx.consignment.update({ where: { id: collected! }, data: { status: 'PICKED_UP' } });
        answer = bulk('assign-bulk', { consignmentIds: [collected, fine], driverId: ref.driverId }).then(
          ({ status, body }) => ({ status, body }),
        );
        await vi.waitFor(
          async () => {
            const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            expect(row!.waiting).toBeGreaterThan(0);
          },
          { timeout: 8_000, interval: 50 },
        );
      },
      { timeout: 15_000 },
    );

    const res = await answer;
    expect(res.status).toBe(200);
    expect(res.body.assigned).toEqual([fine]);
    expect(res.body.failed).toMatchObject([
      { id: collected, message: 'The driver can no longer be changed once the order is Picked Up' },
    ]);
    const row = await prisma.consignment.findUniqueOrThrow({ where: { id: collected! } });
    expect(row).toMatchObject({ status: 'PICKED_UP', driverId: ref.driverBId });
  });
});

describe('what the phones are told about one order', () => {
  const assign = (id: string, driverId: string) =>
    api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId }).expect(200);

  it('names it by the External ID when it has one, and once per driver', async () => {
    const id = await newOrder({ clientReference: ' PO-1001 ' });

    await assign(id, ref.driverId);
    expect(await pushesTo(ref.driverId)).toMatchObject([
      {
        title: 'New job assigned',
        body: 'PO-1001 is on your run. Open the app to see the pickup.',
        data: { kind: 'task-assigned', taskId: id },
      },
    ]);

    pushes.length = 0;
    await assign(id, ref.driverBId);
    expect(await pushesTo(ref.driverId)).toMatchObject([
      {
        title: 'Job removed from your run',
        body: 'PO-1001 is no longer yours. Check your jobs before you set off.',
        data: { kind: 'task-removed', taskIds: [id] },
      },
    ]);
    expect(await pushesTo(ref.driverBId)).toMatchObject([{ title: 'New job assigned' }]);

    pushes.length = 0;
    await api.delete(`/api/consignments/${id}/assign`).set(auth()).expect(200);
    expect(await pushesTo(ref.driverId)).toEqual([]);
    expect(await pushesTo(ref.driverBId)).toMatchObject([{ title: 'Job removed from your run' }]);
  });

  it('uses our number when none was typed', async () => {
    const id = await newOrder();
    const { orderNo } = await prisma.consignment.findUniqueOrThrow({ where: { id } });
    await assign(id, ref.driverId);
    expect((await pushesTo(ref.driverId))[0]!.body).toBe(
      `${orderNo} is on your run. Open the app to see the pickup.`,
    );
  });
});

describe('orders on a planned route', () => {
  /** A route of these orders, Sent when `sentIds` says what the phone was given. */
  async function routeOf(driverId: string, ids: string[], sentIds: string[] | null) {
    await prisma.consignment.updateMany({
      where: { id: { in: ids } },
      data: { driverId, status: 'ASSIGNED' },
    });
    const pin = { lat: 43.6, lng: -79.6 };
    return prisma.route.create({
      data: {
        driverId,
        startLat: pin.lat,
        startLng: pin.lng,
        ...(sentIds
          ? {
              sentAt: new Date(),
              sentVersion: 1,
              sentStops: sentIds.map((consignmentId) => ({ consignmentId, ...pin })),
            }
          : {}),
        stops: {
          create: ids.map((consignmentId, i) => ({
            consignmentId,
            seq: i + 1,
            plannedLat: pin.lat,
            plannedLng: pin.lng,
          })),
        },
      },
    });
  }
  const load = (routeId: string) =>
    prisma.route.findUniqueOrThrow({
      where: { id: routeId },
      include: { stops: { orderBy: { seq: 'asc' } } },
    });
  const unassign = (consignmentIds: string[]) =>
    api.post('/api/consignments/unassign-bulk').set(auth()).send({ consignmentIds }).expect(200);

  it('says nothing about jobs the phone never listed: a route not sent, or added since', async () => {
    const [draftA, draftB, sent, added] = [
      await newOrder(), await newOrder(), await newOrder(), await newOrder(),
    ];
    await routeOf(ref.driverBId, [draftA, draftB], null);
    await routeOf(ref.driverBId, [sent, added], [sent]);

    await unassign([draftA, added]);
    expect(await pushesTo(ref.driverBId)).toEqual([]);

    await api
      .post(`/api/consignments/${draftB}/assign`)
      .set(auth())
      .send({ driverId: ref.driverId })
      .expect(200);
    expect(await pushesTo(ref.driverBId)).toEqual([]);
    expect(await pushesTo(ref.driverId)).toMatchObject([{ title: 'New job assigned' }]);

    await unassign([sent]);
    expect(await pushesTo(ref.driverBId)).toMatchObject([
      { title: 'Job removed from your run', data: { taskIds: [sent] } },
    ]);
  });

  it('take a swapped order off at once, and the route closes with its last open order', async () => {
    const [delivered, first, last] = [await newOrder(), await newOrder(), await newOrder()];
    const ids = [delivered, first, last];
    const route = await routeOf(ref.driverId, ids, ids);
    await prisma.consignment.update({ where: { id: delivered }, data: { status: 'DELIVERED' } });

    await api
      .post('/api/consignments/assign-bulk')
      .set(auth())
      .send({ consignmentIds: [first], driverId: ref.driverBId })
      .expect(200);
    const open = await load(route.id);
    expect(open.status).toBe('ACTIVE');
    expect(open.stops.map((s) => [s.seq, s.consignmentId])).toEqual([[1, delivered], [2, last]]);

    await api.delete(`/api/consignments/${last}/assign`).set(auth()).expect(200);
    const closed = await load(route.id);
    expect(closed.status).toBe('COMPLETED');
    expect(closed.stops.map((s) => s.consignmentId)).toEqual([delivered]);
    // "Job removed" only: a route that closes itself is never announced as cancelled.
    expect((await pushesTo(ref.driverId)).map((m) => m.title)).toEqual([
      'Job removed from your run',
      'Job removed from your run',
    ]);
  });
});

describe('assignment keeps the database invariant', () => {
  it('never leaves a driver attached to an unassigned order', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId: ref.driverId });
    await api.delete(`/api/consignments/${id}/assign`).set(auth());

    // The CHECK constraint makes "assigned but driverless" unrepresentable, so
    // a mismatch here would have failed at the database, not just in a test.
    const rows = await prisma.consignment.findMany({
      where: {
        OR: [
          { status: 'UNASSIGNED', driverId: { not: null } },
          { status: { not: 'UNASSIGNED' }, driverId: null },
        ],
      },
      select: { id: true },
    });

    expect(rows).toEqual([]);
  });
});

describe('GET /api/drivers', () => {
  it('lists active drivers with their current load', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId: ref.driverId });

    const res = await api.get('/api/drivers').set(auth());

    expect(res.status).toBe(200);
    const driver = res.body.data.find((d: { id: string }) => d.id === ref.driverId);
    expect(driver.activeLoad).toBe(1);

    const idle = res.body.data.find((d: { id: string }) => d.id === secondDriverId);
    expect(idle.activeLoad).toBe(0);
  });

  it('stops counting an order once it is delivered', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(auth()).send({ driverId: ref.driverId });
    await prisma.consignment.update({ where: { id }, data: { status: 'DELIVERED' } });

    const res = await api.get('/api/drivers').set(auth());
    const driver = res.body.data.find((d: { id: string }) => d.id === ref.driverId);

    expect(driver.activeLoad).toBe(0);
  });

  it('hides inactive drivers unless asked', async () => {
    await prisma.driver.upsert({
      where: { code: 'test-driver-off' },
      update: { active: false },
      create: { name: 'Retired Driver', code: 'test-driver-off', active: false },
    });

    const hidden = await api.get('/api/drivers').set(auth());
    const shown = await api.get('/api/drivers').query({ includeInactive: 'true' }).set(auth());

    const codes = (r: { body: { data: Array<{ code: string }> } }) =>
      r.body.data.map((d) => d.code);

    expect(codes(hidden)).not.toContain('test-driver-off');
    expect(codes(shown)).toContain('test-driver-off');
  });

  it('searches by name', async () => {
    const res = await api.get('/api/drivers').query({ q: 'Second' }).set(auth());
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(secondDriverId);
  });

  it('requires a token', async () => {
    const res = await api.get('/api/drivers');
    expect(res.status).toBe(401);
  });
});
