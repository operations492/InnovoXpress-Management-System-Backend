import { Prisma, type ConsignmentStatus, type PodLeg } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanConsignments, prisma, seedReference, TEST_ADMIN_EMAIL, type Reference } from './helpers/api.js';
import { CLOSED_OFF_STATUSES, STATUS_ORDER } from '../src/constants/statusFlow.js';
import { businessDate } from '../src/utils/businessTime.js';
import { AppError } from '../src/utils/httpError.js';
import {
  assignNote,
  assignRefusal,
  driverRefusal,
  isStartedNotCollected,
  sortOrders,
  unassignNote,
  unassignRefusal,
  type AssignableDriver,
} from '../src/modules/consignments/consignments.assign.rules.js';
import * as repo from '../src/modules/consignments/consignments.repository.js';
import { archiveProofsTx } from '../src/modules/consignments/consignments.override.repository.js';
import { bulkAssignSchema, MAX_BULK_ASSIGN, MAX_ROUTE_BATCH } from '../src/schemas/bulkAssign.schema.js';
import { bulkUnassignSchema, statusBulkSchema } from '../src/schemas/consignment.schema.js';

/*
 * Who may be given which order, and the one database step that does it for any
 * number of them. Single assign, bulk assign, route planning and route cancelling
 * all stand on these.
 */

const ALL: ConsignmentStatus[] = [...STATUS_ORDER, ...CLOSED_OFF_STATUSES];

/* ================================================================ the rules */

const ali: AssignableDriver = { id: 'ali', name: 'Ali', active: true, onShift: true };
const bilal = { id: 'bilal', name: 'Bilal' };
const standing = { createdAt: new Date('2026-03-02T14:05:00Z'), authorName: 'Sara' };

const held = (status: ConsignmentStatus, driverId: string | null = 'bilal') => ({
  status,
  driverId: status === 'UNASSIGNED' ? null : driverId,
});

/** Everything a caller sees of a refusal, or null. */
const said = (e: { status: number; code: string; message: string } | null) =>
  e && { status: e.status, code: e.code, message: e.message };

describe('driverRefusal', () => {
  it('is null for a driver at work', () => {
    expect(driverRefusal(ali)).toBeNull();
  });

  it('refuses an unknown, an inactive and an off-shift driver, in the words of a single assignment', () => {
    expect(said(driverRefusal(null))).toEqual({ status: 400, code: 'BAD_REQUEST', message: 'Unknown driver' });
    expect(said(driverRefusal({ ...ali, active: false, onShift: false }))).toEqual({
      status: 400,
      code: 'BAD_REQUEST',
      message: 'Driver "Ali" is inactive',
    });
    expect(said(driverRefusal({ ...ali, onShift: false }))).toEqual({
      status: 409,
      code: 'CONFLICT',
      message: 'Driver "Ali" is off shift — they must clock on before taking new work',
    });
  });
});

describe('assignRefusal', () => {
  const allowed = (opts?: { startedToo?: boolean }) =>
    ALL.filter((status) => assignRefusal(held(status), ali, null, opts) === null);

  it('lets a plain assignment take only orders nobody has started', () => {
    expect(allowed()).toEqual(['UNASSIGNED', 'ASSIGNED']);
  });

  it('lets a route take started orders too, but never one that was collected', () => {
    expect(allowed({ startedToo: true })).toEqual([
      'UNASSIGNED',
      'ASSIGNED',
      'EN_ROUTE_TO_PICKUP',
      'AT_PICKUP',
    ]);
  });

  it('names the status that stands in the way', () => {
    expect(said(assignRefusal(held('EN_ROUTE_TO_PICKUP'), ali, null))).toEqual({
      status: 409,
      code: 'CONFLICT',
      message: 'The driver can no longer be changed once the order is En Route to Pickup',
    });
    expect(assignRefusal(held('PICKED_UP'), ali, null, { startedToo: true })?.message).toMatch(
      /^The driver can no longer be changed once the order is /,
    );
  });

  it('refuses an order the driver already has, unless it goes back to the start', () => {
    expect(said(assignRefusal(held('ASSIGNED', 'ali'), ali, null))).toEqual({
      status: 409,
      code: 'CONFLICT',
      message: 'Already assigned to Ali',
    });
    expect(assignRefusal(held('ASSIGNED', 'ali'), ali, null, { startedToo: true })).not.toBeNull();
    expect(assignRefusal(held('AT_PICKUP', 'ali'), ali, null, { startedToo: true })).toBeNull();
  });

  it('answers for a closed-off order before it looks at the driver', () => {
    expect(said(assignRefusal(held('CANCELLED'), null, null))).toEqual({
      status: 409,
      code: 'CANCELLATION_ON_FILE',
      message: 'This order is cancelled. Reinstate it to assign a driver.',
    });
    expect(said(assignRefusal(held('CANCELLED'), null, standing))).toEqual({
      status: 409,
      code: 'CANCELLATION_ON_FILE',
      message: `Cancelled by customer ${businessDate(standing.createdAt)} 09:05 (Sara). Reinstate it in the Ops Log before assigning.`,
    });
    expect(said(assignRefusal(held('FAILED'), null, null))).toEqual({
      status: 409,
      code: 'CONFLICT',
      message: 'This order is marked Failed. Restart it to assign a driver.',
    });
  });

  it('names a standing cancellation only when nothing else is in the way', () => {
    const free = held('UNASSIGNED');
    expect(assignRefusal(free, ali, standing)?.code).toBe('CANCELLATION_ON_FILE');
    expect(assignRefusal(free, null, standing)?.message).toBe('Unknown driver');
    expect(assignRefusal(held('PICKED_UP'), ali, standing)?.code).toBe('CONFLICT');
    expect(assignRefusal(held('ASSIGNED', 'ali'), ali, standing)?.message).toBe('Already assigned to Ali');
  });
});

describe('unassignRefusal', () => {
  const allowed = (opts?: { startedToo?: boolean }) =>
    ALL.filter((status) => unassignRefusal(held(status), opts) === null);

  it('takes only an assigned order off its driver', () => {
    expect(allowed()).toEqual(['ASSIGNED']);
  });

  it('takes started orders too when a route is cancelled, but never a collected or closed one', () => {
    expect(allowed({ startedToo: true })).toEqual(['ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'AT_PICKUP']);
  });

  it('answers as a single unassign does', () => {
    expect(said(unassignRefusal(held('UNASSIGNED')))).toEqual({
      status: 409,
      code: 'CONFLICT',
      message: 'No driver is assigned to this order',
    });
    expect(unassignRefusal(held('DELIVERED'))?.message).toBe(
      'The driver cannot be removed once the order is Delivered',
    );
  });
});

describe('the notes on the timeline', () => {
  it('says who has the order now and who had it', () => {
    expect(assignNote(null, ali)).toBe('Assigned to Ali');
    expect(assignNote(bilal, ali)).toBe('Reassigned from Bilal to Ali');
    expect(assignNote(ali, ali)).toBe('Restarted with Ali');
    expect(unassignNote(bilal)).toBe('Unassigned from Bilal');
    expect(unassignNote(null)).toBe('Driver removed');
  });

  it("keeps the operator's own words", () => {
    expect(assignNote(bilal, ali, 'Bilal has a flat tyre')).toBe('Bilal has a flat tyre');
    expect(unassignNote(bilal, 'Route 2 cancelled')).toBe('Route 2 cancelled');
  });
});

describe('sortOrders', () => {
  it('answers in the order asked, once per order, and names an unknown id by its id alone', () => {
    const order = (id: string) => ({ id, orderNo: `TCA-${id}`, clientReference: id === 'b' ? 'EXT-b' : null });
    const found = [order('a'), order('b'), order('c')];

    const { accepted, refused } = sortOrders(['c', 'nope', 'b', 'a', 'c'], found, (o) =>
      o.id === 'b' ? AppError.conflict('not this one') : null,
    );

    expect(accepted.map((o) => o.id)).toEqual(['c', 'a']);
    expect(refused).toEqual([
      { id: 'nope', orderNo: null, clientReference: null, code: 'NOT_FOUND', message: 'Consignment not found' },
      { id: 'b', orderNo: 'TCA-b', clientReference: 'EXT-b', code: 'CONFLICT', message: 'not this one' },
    ]);
  });
});

it('knows which orders are begun but not collected', () => {
  expect(ALL.filter(isStartedNotCollected)).toEqual(['EN_ROUTE_TO_PICKUP', 'AT_PICKUP']);
});

describe('how many orders one request may carry', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
  const step = (n: number) =>
    statusBulkSchema.safeParse({ consignmentIds: ids(n), status: 'EN_ROUTE_TO_PICKUP' }).success;

  it('lets a driver step a whole route of 1,000', () => {
    expect(MAX_ROUTE_BATCH).toBe(1_000);
    expect(step(MAX_ROUTE_BATCH)).toBe(true);
    expect(step(MAX_ROUTE_BATCH + 1)).toBe(false);
  });

  it('takes 500 in a bulk assign or unassign', () => {
    const over = ids(MAX_BULK_ASSIGN + 1);
    expect(MAX_BULK_ASSIGN).toBe(500);
    expect(bulkAssignSchema.safeParse({ consignmentIds: over, driverId: 'd' }).success).toBe(false);
    expect(bulkUnassignSchema.safeParse({ consignmentIds: over }).success).toBe(false);
  });
});

/* ========================================================= the database step */

let ref: Reference;
let actor: { actorId: string; actorEmail: string };

const ASSIGNED_AT = new Date('2026-03-02T12:00:00.001Z');

beforeAll(async () => {
  ref = await seedReference();
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: TEST_ADMIN_EMAIL } });
  actor = { actorId: admin.id, actorEmail: admin.email };
});

beforeEach(async () => {
  await prisma.route.deleteMany({});
  await cleanConsignments();
  await prisma.driver.updateMany({
    where: { id: { in: [ref.driverId, ref.driverBId] } },
    data: { active: true, onShift: true },
  });
});

let made = 0;

/** An order as its run would have left it. `driverId` defaults to the first test driver. */
async function placed(status: ConsignmentStatus, driverId: string = ref.driverId): Promise<string> {
  const n = ++made;
  const day = (h: number) => new Date(Date.UTC(2026, 2, 2, h));
  const { id } = await prisma.consignment.create({
    data: {
      orderNo: `TCA-RULES-${String(n).padStart(4, '0')}`,
      clientReference: `REF-${n}`,
      clientId: ref.clientId,
      status,
      driverId: status === 'UNASSIGNED' ? null : driverId,
      assignedAt: status === 'UNASSIGNED' ? null : ASSIGNED_AT,
      senderName: 'Depot',
      senderLine1: '1 Depot Rd',
      senderCity: 'Mississauga',
      senderLat: 43.6,
      senderLng: -79.6,
      receiverName: 'Home',
      receiverLine1: `${n} Home St`,
      receiverCity: 'Toronto',
      receiverLat: 43.7,
      receiverLng: -79.4,
      pickupAfter: day(9),
      pickupBefore: day(10),
      deliverAfter: day(11),
      deliverBefore: day(21),
    },
    select: { id: true },
  });
  return id;
}

const load = (id: string) =>
  prisma.consignment.findUniqueOrThrow({
    where: { id },
    include: { trackingEvents: { orderBy: { recordedAt: 'asc' } } },
  });

const orderNoOf = async (id: string) => (await load(id)).orderNo;

/** A bill of lading signed at the stop, and the proof captured with it. */
async function signedAt(consignmentId: string, leg: PodLeg) {
  await prisma.orderDocument.create({
    data: {
      consignmentId,
      kind: 'BILL_OF_LADING',
      path: `${consignmentId}/bol.pdf`,
      mime: 'application/pdf',
      bytes: 1,
      signatures: {
        create: {
          leg,
          signerName: 'Shipper',
          signaturePath: 'sig.png',
          signatureMime: 'image/png',
          signatureBytes: 1,
        },
      },
    },
  });
  await prisma.proofOfDelivery.create({
    data: {
      consignmentId,
      leg,
      photoPath: 'photo.png',
      photoMime: 'image/png',
      photoBytes: 1,
      signaturePath: 'signature.png',
      signatureMime: 'image/png',
      signatureBytes: 1,
    },
  });
}

const signaturesOf = (consignmentId: string) =>
  prisma.orderDocumentSignature.findMany({ where: { document: { consignmentId } } });

const cancelledByCustomer = (consignmentId: string) =>
  prisma.consignmentNote.create({
    data: {
      consignmentId,
      kind: 'CANCELLATION',
      body: 'Customer called',
      contactName: 'Hina',
      contactChannel: 'PHONE',
      authorUserId: actor.actorId,
      authorName: 'Sara',
      authorRole: 'operator',
      statusAtWrite: 'UNASSIGNED',
    },
  });

const assign = (ids: string[], driverId: string, note?: string) =>
  repo.assignOrders({ ids, driverId, note, ...actor });

const assignStarted = (ids: string[], driverId: string) =>
  prisma.$transaction(async (tx) =>
    repo.assignOrdersTx(tx, {
      ids,
      driver: await repo.lockDriverTx(tx, driverId),
      startedToo: true,
      ...actor,
    }),
  );

describe('lockOrdersTx', () => {
  it('reads the orders in id order, however they were named, and leaves out what does not exist', async () => {
    const ids = [await placed('ASSIGNED'), await placed('UNASSIGNED'), await placed('AT_PICKUP')];
    const rows = await prisma.$transaction((tx) =>
      repo.lockOrdersTx(tx, [ids[2]!, 'nope', ids[0]!, ids[1]!]),
    );
    expect(rows.map((r) => r.id)).toEqual([...ids].sort());
    expect(rows.find((r) => r.id === ids[0])).toEqual({
      id: ids[0],
      orderNo: await orderNoOf(ids[0]!),
      clientReference: (await load(ids[0]!)).clientReference,
      status: 'ASSIGNED',
      driverId: ref.driverId,
      pickedUpAt: null,
      deliveredAt: null,
      assignedAt: ASSIGNED_AT,
    });
  });

  it('takes an empty list', async () => {
    expect(await prisma.$transaction((tx) => repo.lockOrdersTx(tx, []))).toEqual([]);
  });

  // An invoice inserts a line per order in its own order, in one transaction. Each insert
  // share-locks the order it refers to, and against a full lock on many orders the two
  // would wait for each other until Postgres kills one.
  it('keeps every other writer out, but not a row that only refers to the order', async () => {
    const id = await placed('DELIVERED');
    const tryLock = (strength: Prisma.Sql) =>
      prisma.$queryRaw`SELECT 1 FROM consignments WHERE id = ${id} ${strength} NOWAIT`.then(
        () => 'free',
        () => 'locked',
      );
    const seen = await prisma.$transaction(async (tx) => {
      await repo.lockOrdersTx(tx, [id]);
      return {
        writer: await tryLock(Prisma.sql`FOR NO KEY UPDATE`),
        invoiceLine: await tryLock(Prisma.sql`FOR KEY SHARE`),
      };
    });
    expect(seen).toEqual({ writer: 'locked', invoiceLine: 'free' });
  });
});

describe('changeStatusManyTx', () => {
  it('gives every order its own time, note, driver and mark, in one step', async () => {
    const a = await placed('EN_ROUTE_TO_PICKUP');
    const b = await placed('EN_ROUTE_TO_PICKUP', ref.driverBId);
    const early = new Date('2026-03-02T14:00:00.123Z');
    const late = new Date('2026-03-02T14:30:00.456Z');

    await prisma.$transaction(async (tx) => {
      await repo.lockOrdersTx(tx, [a, b]);
      await repo.changeStatusManyTx(tx, {
        next: 'AT_PICKUP',
        rows: [
          { id: a, from: 'EN_ROUTE_TO_PICKUP', driverId: ref.driverId, at: early, note: 'Arrived 12 m' },
          { id: b, from: 'EN_ROUTE_TO_PICKUP', driverId: ref.driverBId, at: late, isOverride: true },
        ],
        ...actor,
      });
    });

    const [first, second] = [await load(a), await load(b)];
    expect(first).toMatchObject({ status: 'AT_PICKUP', lastUpdatedByUserId: actor.actorId });
    expect(first.trackingEvents).toMatchObject([
      {
        fromStatus: 'EN_ROUTE_TO_PICKUP',
        toStatus: 'AT_PICKUP',
        driverId: ref.driverId,
        actorUserId: actor.actorId,
        actorEmail: actor.actorEmail,
        note: 'Arrived 12 m',
        isOverride: false,
        recordedAt: early,
      },
    ]);
    expect(second.trackingEvents).toMatchObject([
      { driverId: ref.driverBId, note: null, isOverride: true, recordedAt: late },
    ]);
  });

  it('does nothing for no orders, and saves nothing when one of them is gone', async () => {
    const a = await placed('PICKED_UP');
    const row = { from: 'PICKED_UP' as const, driverId: ref.driverId, at: new Date() };

    await prisma.$transaction((tx) =>
      repo.changeStatusManyTx(tx, { next: 'EN_ROUTE_TO_DELIVERY', rows: [], ...actor }),
    );
    await expect(
      prisma.$transaction((tx) =>
        repo.changeStatusManyTx(tx, {
          next: 'EN_ROUTE_TO_DELIVERY',
          rows: [
            { id: a, ...row },
            { id: 'gone', ...row },
          ],
          ...actor,
        }),
      ),
    ).rejects.toThrow();

    expect(await load(a)).toMatchObject({ status: 'PICKED_UP', trackingEvents: [] });
  });
});

describe('assignOrders', () => {
  it('assigns what it can and says why not for the rest, both in the order asked', async () => {
    const free = await placed('UNASSIGNED');
    const bilals = await placed('ASSIGNED', ref.driverBId);
    const mine = await placed('ASSIGNED');
    const started = await placed('AT_PICKUP', ref.driverBId);
    const failed = await placed('FAILED');
    const cancelled = await placed('UNASSIGNED');
    await cancelledByCustomer(cancelled);

    const result = await assign([started, free, 'nope', cancelled, bilals, mine, failed, free], ref.driverId);

    expect(result.assigned).toEqual([
      {
        id: free,
        orderNo: await orderNoOf(free),
        clientReference: (await load(free)).clientReference,
        previousDriverId: null,
      },
      {
        id: bilals,
        orderNo: await orderNoOf(bilals),
        clientReference: (await load(bilals)).clientReference,
        previousDriverId: ref.driverBId,
      },
    ]);
    expect(result.refused).toMatchObject([
      { id: started, orderNo: await orderNoOf(started), code: 'CONFLICT' },
      { id: 'nope', orderNo: null, clientReference: null, code: 'NOT_FOUND', message: 'Consignment not found' },
      { id: cancelled, code: 'CANCELLATION_ON_FILE' },
      { id: mine, code: 'CONFLICT', message: 'Already assigned to Test Driver' },
      { id: failed, code: 'CONFLICT' },
    ]);

    // As a single assignment records them: the time only on a fresh one.
    const [fresh, swapped] = [await load(free), await load(bilals)];
    expect(fresh).toMatchObject({ status: 'ASSIGNED', driverId: ref.driverId });
    expect(fresh.assignedAt!.getTime()).toBeGreaterThan(ASSIGNED_AT.getTime());
    expect(fresh.trackingEvents).toMatchObject([
      { fromStatus: 'UNASSIGNED', toStatus: 'ASSIGNED', driverId: ref.driverId, note: 'Assigned to Test Driver', isOverride: false },
    ]);
    expect(swapped).toMatchObject({ status: 'ASSIGNED', driverId: ref.driverId, assignedAt: ASSIGNED_AT });
    expect(swapped.trackingEvents).toMatchObject([
      { fromStatus: 'ASSIGNED', toStatus: 'ASSIGNED', note: 'Reassigned from Test Driver B to Test Driver', isOverride: false },
    ]);
    // The refused ones were not touched.
    expect(await load(started)).toMatchObject({ status: 'AT_PICKUP', trackingEvents: [] });
  });

  it('refuses every order for a driver who is off shift or unknown, and does not throw', async () => {
    const id = await placed('UNASSIGNED');
    await prisma.driver.update({ where: { id: ref.driverId }, data: { onShift: false } });

    expect(await assign([id], ref.driverId)).toMatchObject({ assigned: [], refused: [{ id, code: 'CONFLICT' }] });
    expect(await assign([id], 'nobody')).toMatchObject({
      assigned: [],
      refused: [{ id, code: 'BAD_REQUEST', message: 'Unknown driver' }],
    });
    expect((await load(id)).status).toBe('UNASSIGNED');
  });

  it("records the operator's note instead of the usual one", async () => {
    const id = await placed('UNASSIGNED');
    await assign([id], ref.driverId, 'Closest van');
    expect((await load(id)).trackingEvents.map((e) => e.note)).toEqual(['Closest van']);
  });

  it('restarts a started order that a route moves to another driver', async () => {
    const id = await placed('AT_PICKUP', ref.driverBId);
    await signedAt(id, 'PICKUP');

    const result = await assignStarted([id], ref.driverId);
    expect(result).toMatchObject({ assigned: [{ id, previousDriverId: ref.driverBId }], refused: [] });

    const order = await load(id);
    expect(order).toMatchObject({ status: 'ASSIGNED', driverId: ref.driverId, pickedUpAt: null, deliveredAt: null });
    expect(order.trackingEvents).toMatchObject([
      { fromStatus: 'AT_PICKUP', toStatus: 'ASSIGNED', driverId: ref.driverId, isOverride: true },
    ]);
    // Paper Bilal's shipper signed must not let Ali past the pickup.
    const at = order.trackingEvents[0]!.recordedAt;
    expect((await signaturesOf(id)).map((s) => s.supersededAt)).toEqual([at]);
    expect(await prisma.proofOfDelivery.findMany({ where: { consignmentId: id } })).toMatchObject([
      { supersededAt: at },
    ]);
  });

  it('restarts a started order of the same driver, and only moves the one not started', async () => {
    const started = await placed('EN_ROUTE_TO_PICKUP');
    const waiting = await placed('ASSIGNED', ref.driverBId);
    await signedAt(waiting, 'PICKUP');

    await assignStarted([started, waiting], ref.driverId);

    expect((await load(started)).trackingEvents).toMatchObject([
      { toStatus: 'ASSIGNED', note: 'Restarted with Test Driver', isOverride: true },
    ]);
    expect((await load(waiting)).trackingEvents).toMatchObject([{ toStatus: 'ASSIGNED', isOverride: false }]);
    expect((await signaturesOf(waiting)).map((s) => s.supersededAt)).toEqual([null]);
  });

  it('never takes a collected order from its driver, even for a route', async () => {
    const id = await placed('PICKED_UP', ref.driverBId);
    expect(await assignStarted([id], ref.driverId)).toMatchObject({ assigned: [], refused: [{ id }] });
    expect(await load(id)).toMatchObject({ status: 'PICKED_UP', driverId: ref.driverBId });
  });

  it('settles two operators assigning the same orders in opposite order, without a deadlock', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => placed('UNASSIGNED')));

    const [toA, toB] = await Promise.all([
      assign(ids, ref.driverId),
      assign([...ids].reverse(), ref.driverBId),
    ]);

    // Whoever came second swapped them, and knows whose they were.
    expect([toA.refused, toB.refused]).toEqual([[], []]);
    const second = toA.assigned.every((o) => o.previousDriverId === null) ? toB : toA;
    const [winner, loser] = second === toB ? [ref.driverBId, ref.driverId] : [ref.driverId, ref.driverBId];
    expect(new Set(second.assigned.map((o) => o.previousDriverId))).toEqual(new Set([loser]));
    expect(await prisma.consignment.count({ where: { id: { in: ids }, driverId: winner } })).toBe(20);
  });

  it('decides on what an order is once it has the lock, not on what it was before', async () => {
    const [moving, other] = [await placed('ASSIGNED', ref.driverBId), await placed('UNASSIGNED')];
    let bulk!: ReturnType<typeof assign>;

    // Bilal starts his run while the bulk assign is waiting for the row.
    await prisma.$transaction(async (tx) => {
      await tx.consignment.update({ where: { id: moving }, data: { status: 'EN_ROUTE_TO_PICKUP' } });
      bulk = assign([moving, other], ref.driverId);
      await new Promise((resolve) => setTimeout(resolve, 150));
    });

    expect(await bulk).toMatchObject({
      assigned: [{ id: other }],
      refused: [{ id: moving, code: 'CONFLICT' }],
    });
    expect(await load(moving)).toMatchObject({ status: 'EN_ROUTE_TO_PICKUP', driverId: ref.driverBId });
  });
});

describe('unassignOrders', () => {
  it('returns assigned orders to the queue and refuses the rest, in the order asked', async () => {
    const mine = await placed('ASSIGNED');
    const bilals = await placed('ASSIGNED', ref.driverBId);
    const started = await placed('AT_PICKUP');
    const free = await placed('UNASSIGNED');

    const result = await repo.unassignOrders({ ids: [started, bilals, free, 'nope', mine], ...actor });

    expect(result.unassigned).toMatchObject([
      { id: bilals, orderNo: await orderNoOf(bilals), previousDriverId: ref.driverBId },
      { id: mine, orderNo: await orderNoOf(mine), previousDriverId: ref.driverId },
    ]);
    expect(result.refused).toMatchObject([
      { id: started, code: 'CONFLICT' },
      { id: free, code: 'CONFLICT', message: 'No driver is assigned to this order' },
      { id: 'nope', orderNo: null, code: 'NOT_FOUND' },
    ]);

    const order = await load(mine);
    expect(order).toMatchObject({ status: 'UNASSIGNED', driverId: null, assignedAt: null });
    // The event names the driver who lost it.
    expect(order.trackingEvents).toMatchObject([
      {
        fromStatus: 'ASSIGNED',
        toStatus: 'UNASSIGNED',
        driverId: ref.driverId,
        note: 'Unassigned from Test Driver',
        isOverride: false,
      },
    ]);
  });

  it('takes started orders back too when a route is cancelled, with their signatures', async () => {
    const started = await placed('AT_PICKUP');
    const waiting = await placed('ASSIGNED');
    const collected = await placed('PICKED_UP');
    await signedAt(started, 'PICKUP');

    const result = await prisma.$transaction((tx) =>
      repo.unassignOrdersTx(tx, {
        ids: [started, waiting, collected],
        startedToo: true,
        note: 'Route 2 cancelled',
        ...actor,
      }),
    );

    expect(result).toMatchObject({
      unassigned: [{ id: started }, { id: waiting }],
      refused: [{ id: collected }],
    });
    expect(await load(started)).toMatchObject({
      status: 'UNASSIGNED',
      driverId: null,
      assignedAt: null,
      trackingEvents: [{ toStatus: 'UNASSIGNED', note: 'Route 2 cancelled', isOverride: true }],
    });
    expect((await load(waiting)).trackingEvents).toMatchObject([
      { note: 'Route 2 cancelled', isOverride: false },
    ]);
    expect((await signaturesOf(started))[0]!.supersededAt).not.toBeNull();
    expect(await load(collected)).toMatchObject({ status: 'PICKED_UP', trackingEvents: [] });
  });
});

describe('changeStatusMany', () => {
  it('judges every order on what is true under the lock and writes only what it was told to', async () => {
    const go = await placed('EN_ROUTE_TO_PICKUP');
    const stay = await placed('ASSIGNED', ref.driverBId);
    await prisma.driverPosition.create({
      data: { driverId: ref.driverId, lat: 43.6, lng: -79.6, accuracyM: 8, recordedAt: new Date() },
    });

    const answer = await repo.changeStatusMany({
      ids: [go, stay, 'nope'],
      next: 'AT_PICKUP',
      ...actor,
      judge: ({ orders, fixes, at }) => {
        expect([...orders.keys()].sort()).toEqual([go, stay].sort());
        expect(orders.get(go)).toMatchObject({
          status: 'EN_ROUTE_TO_PICKUP',
          driverId: ref.driverId,
          senderLat: 43.6,
          senderLng: -79.6,
          receiverLat: 43.7,
          receiverLng: -79.4,
        });
        expect(fixes.get(ref.driverId)).toMatchObject({ lat: 43.6, lng: -79.6, accuracyM: 8 });
        expect(fixes.has(ref.driverBId)).toBe(false);
        return {
          rows: [{ id: go, from: 'EN_ROUTE_TO_PICKUP', driverId: ref.driverId, at, note: 'here' }],
          answer: 'said',
        };
      },
    });

    expect(answer).toBe('said');
    expect(await load(go)).toMatchObject({ status: 'AT_PICKUP', trackingEvents: [{ note: 'here' }] });
    expect(await load(stay)).toMatchObject({ status: 'ASSIGNED', trackingEvents: [] });
  });
});

describe('archiveProofsTx', () => {
  it('archives the current proof and signatures of these stops on every order named, and no other', async () => {
    const [a, b, untouched] = [await placed('AT_PICKUP'), await placed('AT_PICKUP'), await placed('AT_PICKUP')];
    for (const id of [a, b, untouched]) await signedAt(id, 'PICKUP');
    const at = new Date('2026-03-02T15:00:00.000Z');

    await prisma.$transaction((tx) => archiveProofsTx(tx, [a, b], ['PICKUP'], 'moved', at));

    const archived = async (id: string) => [
      (await prisma.proofOfDelivery.findFirstOrThrow({ where: { consignmentId: id } })).supersededAt,
      (await signaturesOf(id))[0]!.supersededAt,
    ];
    expect(await archived(a)).toEqual([at, at]);
    expect(await archived(b)).toEqual([at, at]);
    expect(await archived(untouched)).toEqual([null, null]);
  });
});

describe('the list rows', () => {
  it('name the unfinished route an order is on, and only that', async () => {
    const [routed, loose] = [await placed('ASSIGNED'), await placed('ASSIGNED')];
    const route = (routeNo: number, status: 'ACTIVE' | 'SUPERSEDED') =>
      prisma.route.create({
        data: {
          driverId: ref.driverId,
          status,
          routeNo,
          routeDate: new Date('2026-03-02T00:00:00Z'),
          startLat: 43.6,
          startLng: -79.6,
          stops: { create: { consignmentId: routed, seq: 1, plannedLat: 43.7, plannedLng: -79.4 } },
        },
      });
    await route(1, 'SUPERSEDED');
    const live = await route(2, 'ACTIVE');

    const rows = await repo.listSummaries({ id: { in: [routed, loose] } }, { orderNo: 'asc' }, 0, 10);

    expect(rows.map((r) => repo.orderRouteOf(r.routeStops))).toEqual([
      { id: live.id, routeNo: 2, routeDate: '2026-03-02' },
      null,
    ]);
    expect(rows.map((r) => r.clientReference)).toEqual([
      (await load(routed)).clientReference,
      (await load(loose)).clientReference,
    ]);
  });
});
