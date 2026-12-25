import { randomUUID } from 'node:crypto';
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
import { JPEG_1X1, PNG_1X1 } from './helpers/files.js';
import { POD_BUCKET, supabase } from '../src/config/supabase.js';
import { MAX_ROUTE_BATCH } from '../src/schemas/bulkAssign.schema.js';

/*
 * One signature for a whole route: the photo and the signature are stored once, and
 * every order is written in one transaction. What must hold for any number of orders:
 * an outage saves nothing and asks the phone to send again, one order that changed
 * never stops the others, and no clean-up removes a file some proof still shows.
 *
 * What a late proof means for ONE order is podLate.test.ts, which sends batches too.
 */

let ref: Reference;
let operator: string;
let driverA: string;

interface Order {
  id: string;
  orderNo: string;
  clientReference: string | null;
}

beforeAll(async () => {
  ref = await seedReference();
  operator = await getToken();
  driverA = await getDriverToken(ref.driverId);
});

beforeEach(async () => {
  await cleanConsignments();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const as = (token: string) => authHeader(token);

async function assigned(driverId = ref.driverId, overrides: Record<string, unknown> = {}): Promise<Order> {
  const res = await api
    .post('/api/consignments')
    .set(as(operator))
    .send(buildConsignment(ref.clientId, overrides));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const done = await api.post(`/api/consignments/${id}/assign`).set(as(operator)).send({ driverId });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return prisma.consignment.findUniqueOrThrow({
    where: { id },
    select: { id: true, orderNo: true, clientReference: true },
  });
}

/** The ordinary steps, tapped by dispatch, which is not fenced to the stop. */
async function atPickup(driverId = ref.driverId, overrides: Record<string, unknown> = {}): Promise<Order> {
  const order = await assigned(driverId, overrides);
  for (const status of ['EN_ROUTE_TO_PICKUP', 'AT_PICKUP']) {
    const res = await api.patch(`/api/consignments/${order.id}/status`).set(as(operator)).send({ status });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  return order;
}

/** `count` more orders like this one, written straight into the database. */
async function copiesOf(order: Order, count: number): Promise<Order[]> {
  const row = await prisma.consignment.findUniqueOrThrow({
    where: { id: order.id },
    omit: { id: true, orderNo: true, clientReference: true },
  });
  const copies = Array.from({ length: count }, (_, i) => {
    const orderNo = `${order.orderNo}-C${i}`;
    return { id: randomUUID(), orderNo, clientReference: orderNo };
  });
  await prisma.consignment.createMany({ data: copies.map((c) => ({ ...row, ...c })) });
  await prisma.trackingEvent.createMany({
    data: copies.map((c) => ({
      consignmentId: c.id,
      fromStatus: 'EN_ROUTE_TO_PICKUP' as const,
      toStatus: 'AT_PICKUP' as const,
      driverId: ref.driverId,
    })),
  });
  return copies;
}

/** What an operator does with Change status. */
async function dispatchSets(id: string, status: string, extra: Record<string, unknown> = {}) {
  const res = await api
    .post('/api/consignments/override-status')
    .set(as(operator))
    .send({ consignmentIds: [id], status, reason: 'Corrected by dispatch', ...extra });
  expect(res.body.updated, JSON.stringify(res.body)).toEqual([id]);
}

interface SendOptions {
  key?: string;
  token?: string;
  /** Per order id; without one the driver scanned the order's own number. */
  scans?: Record<string, string>;
}

function sendBatch(orders: Order[], { key = randomUUID(), token = driverA, scans = {} }: SendOptions = {}) {
  return api
    .post('/api/consignments/pickup-batch')
    .set(as(token))
    .set('Idempotency-Key', key)
    .field('signedByName', 'Bilal Shipper')
    .field(
      'orders',
      JSON.stringify(
        orders.map((o) => ({
          consignmentId: o.id,
          itemCount: 3,
          scanCode: scans[o.id] ?? o.orderNo,
          scanMethod: 'SCANNED',
        })),
      ),
    )
    .attach('photo', PNG_1X1, 'photo.png')
    .attach('signature', PNG_1X1, 'signature.png');
}

const statusOf = async (id: string) =>
  (await prisma.consignment.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
const proofsOf = (orders: Order[]) =>
  prisma.proofOfDelivery.findMany({
    where: { consignmentId: { in: orders.map((o) => o.id) } },
    orderBy: { capturedAt: 'asc' },
  });
const idsOf = (list: { id: string }[]) => list.map((o) => o.id);

/** Every file in the bucket that belongs to this batch. */
async function filesOf(batchId: string): Promise<string[]> {
  const folder = `batch-${batchId}/PICKUP`;
  const { data, error } = await supabase.storage.from(POD_BUCKET).list(folder);
  if (error) throw error;
  return data.map((f) => `${folder}/${f.name}`).sort();
}

const pathsOf = (rows: { photoPath: string; signaturePath: string }[]) =>
  [...new Set(rows.flatMap((r) => [r.photoPath, r.signaturePath]))].sort();

/** The storage client's upload, for counting it, making it slow or making it fail. */
const bucketApi = Object.getPrototypeOf(supabase.storage.from(POD_BUCKET)) as {
  upload: (...args: unknown[]) => Promise<unknown>;
};

/** Run something while the photo of the next batch is on its way to storage. */
function duringUpload(change: () => Promise<unknown>) {
  const real = bucketApi.upload;
  return vi.spyOn(bucketApi, 'upload').mockImplementationOnce(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    await change();
    return real.apply(this, args);
  });
}

describe('one signature for many orders', () => {
  it('stores the photo and the signature once, and writes each order its own proof', async () => {
    const orders = [await atPickup(), await atPickup(), await atPickup()];
    const upload = vi.spyOn(bucketApi, 'upload');

    const res = await sendBatch(orders);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(idsOf(res.body.pickedUp)).toEqual(idsOf(orders));
    expect(upload).toHaveBeenCalledTimes(2);

    const proofs = await proofsOf(orders);
    expect(proofs).toHaveLength(3);
    // In the batch's own folder, two levels deep like every other: the seed's clean-up counts on it.
    expect(await filesOf(res.body.batchId)).toEqual(pathsOf(proofs));
    expect(pathsOf(proofs)).toHaveLength(2);

    for (const order of orders) {
      const row = await prisma.consignment.findUniqueOrThrow({ where: { id: order.id } });
      const proof = proofs.find((p) => p.consignmentId === order.id)!;
      const events = await prisma.trackingEvent.findMany({
        where: { consignmentId: order.id, toStatus: 'PICKED_UP' },
      });
      expect(row.status).toBe('PICKED_UP');
      expect(proof).toMatchObject({
        scanCode: order.orderNo,
        capturedByDriverId: ref.driverId,
        supersededAt: null,
        lateAs: null,
      });
      expect(events).toMatchObject([
        { fromStatus: 'AT_PICKUP', driverId: ref.driverId, note: 'Pickup proof captured', isOverride: false },
      ]);
      // One moment for the order, its proof and its timeline.
      expect([proof.capturedAt, events[0]!.recordedAt]).toEqual([row.pickedUpAt, row.pickedUpAt]);
    }

    // Every order shows the shared photo, and says how many it was for.
    const pod = await api.get(`/api/consignments/${orders[2]!.id}/pod`).set(as(operator));
    expect(pod.body.proof[0].batch).toEqual({ id: res.body.batchId, size: 3 });
    expect((await fetch(pod.body.proof[0].photo.url)).status).toBe(200);
  });

  it('takes a whole route in one request, and one order more is too many', async () => {
    const first = await atPickup();
    const orders = [first, ...(await copiesOf(first, MAX_ROUTE_BATCH - 1))];
    const upload = vi.spyOn(bucketApi, 'upload');

    const res = await sendBatch(orders);
    expect(res.status, JSON.stringify(res.body).slice(0, 500)).toBe(200);
    expect(res.body.counts).toEqual({ requested: 1000, pickedUp: 1000, failed: 0 });
    expect(upload).toHaveBeenCalledTimes(2);
    expect(await prisma.consignment.count({ where: { status: 'PICKED_UP' } })).toBe(1000);
    expect(await prisma.proofOfDelivery.count({ where: { batchId: res.body.batchId } })).toBe(1000);

    const tooMany = await sendBatch([...orders, { ...first, id: randomUUID() }]);
    expect(tooMany.status).toBe(400);
  });

  it("puts each driver's own name and position on it when dispatch signs for several", async () => {
    const [a, b] = [await atPickup(ref.driverId), await atPickup(ref.driverBId)];
    const at = (driverId: string, lat: number) => ({ driverId, lat, lng: 74.3, accuracyM: 9, recordedAt: new Date() });
    await prisma.driverPosition.createMany({ data: [at(ref.driverId, 31.1), at(ref.driverBId, 32.2)] });

    expect((await sendBatch([a, b], { token: operator })).body.counts.pickedUp).toBe(2);
    expect((await proofsOf([a]))[0]).toMatchObject({ capturedByDriverId: ref.driverId, podLat: 31.1 });
    expect((await proofsOf([b]))[0]).toMatchObject({ capturedByDriverId: ref.driverBId, podLat: 32.2 });
  });

  it('names the orders by both their numbers, but never one that is not theirs', async () => {
    const picked = await atPickup(ref.driverId, { clientReference: 'SHIP-771' });
    const wrongParcel = await atPickup(ref.driverId, { clientReference: 'SHIP-772' });
    const cancelled = await atPickup(ref.driverId, { clientReference: 'SHIP-773' });
    const foreign = await atPickup(ref.driverBId, { clientReference: 'SHIP-774' });
    await dispatchSets(cancelled.id, 'CANCELLED');

    const { body } = await sendBatch([picked, wrongParcel, cancelled, foreign], {
      scans: { [picked.id]: 'ship-771-002', [wrongParcel.id]: 'SHIP-771' },
    });
    expect(body.pickedUp).toEqual([{ ...picked, replayed: false }]);
    expect(body.savedToHistory).toEqual([cancelled]);
    expect(body.failed).toEqual([
      // The number on the parcel is the one the driver can look for.
      { ...wrongParcel, code: 'SCAN_MISMATCH', message: 'That barcode does not belong to SHIP-772' },
      {
        id: foreign.id,
        orderNo: null,
        clientReference: null,
        code: 'FORBIDDEN',
        message: 'This consignment is not assigned to you',
      },
    ]);
  });
});

describe('an outage', () => {
  /** What the phone relies on: a 5xx, and an order as if nothing had been sent. */
  async function expectNothingSaved(orders: Order[], key: string) {
    expect(await proofsOf(orders)).toHaveLength(0);
    for (const o of orders) expect(await statusOf(o.id)).toBe('AT_PICKUP');

    vi.restoreAllMocks();
    const retry = await sendBatch(orders, { key });
    expect(idsOf(retry.body.pickedUp)).toEqual(idsOf(orders));
    // Only the pair the retry stored is left.
    expect(await filesOf(retry.body.batchId)).toEqual(pathsOf(await proofsOf(orders)));
  }

  it('of the storage saves nothing, and the same send works later', async () => {
    const orders = [await atPickup(), await atPickup()];
    const key = randomUUID();
    const real = bucketApi.upload;
    let calls = 0;
    vi.spyOn(bucketApi, 'upload').mockImplementation(async function (this: unknown, ...args: unknown[]) {
      calls += 1;
      return calls === 2 ? { data: null, error: { message: 'storage is down' } } : real.apply(this, args);
    });

    expect((await sendBatch(orders, { key })).status).toBe(503);
    await expectNothingSaved(orders, key);
  });

  it.each([
    ['failing', "RAISE EXCEPTION 'disk full'", 500],
    // The error handler answers this one with a 409, on which a phone gives up.
    ['asking to try again', "RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'", 503],
  ])('of the database, %s half-way, saves nothing for any order', async (_what, raise, status) => {
    const orders = [await atPickup(), await atPickup()];
    const key = randomUUID();
    // The last order's proof cannot be written, when the first one's already is.
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION refuse_proof() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN ${raise}; END $$`);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER refuse_proof BEFORE INSERT ON proofs_of_delivery FOR EACH ROW
      WHEN (NEW."consignmentId" = '${orders[1]!.id}') EXECUTE FUNCTION refuse_proof()`);
    const res = await sendBatch(orders, { key });
    await prisma.$executeRawUnsafe('DROP FUNCTION refuse_proof CASCADE');

    expect(res.status, JSON.stringify(res.body)).toBe(status);
    await expectNothingSaved(orders, key);
  });

  it('that hides a save that did happen keeps its files, and the retry says received', async () => {
    const orders = [await atPickup(), await atPickup()];
    const key = randomUUID();
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
      await real(...args);
      throw new Error('Connection lost after commit');
    }) as never);

    expect((await sendBatch(orders, { key })).status).toBe(500);
    const proofs = await proofsOf(orders);
    expect(proofs).toHaveLength(2);
    expect(await filesOf(proofs[0]!.batchId!)).toEqual(pathsOf(proofs));

    const retry = await sendBatch(orders, { key });
    expect(retry.body.pickedUp).toEqual(orders.map((o) => ({ ...o, replayed: true })));
    expect(retry.body.failed).toEqual([]);
  });
});

describe('orders that change while the photo is uploading', () => {
  it('are each judged again, and do not stop the rest', async () => {
    const [ordinary, givenAway, completed, wrongNow] = [
      await atPickup(),
      await atPickup(),
      await atPickup(),
      await atPickup(),
    ];
    const orders = [givenAway, ordinary, completed, wrongNow];
    duringUpload(async () => {
      // The status stays the same; only the driver tells them apart.
      await dispatchSets(givenAway.id, 'AT_PICKUP', { driverId: ref.driverBId, driverForAll: true });
      await dispatchSets(completed.id, 'PICKED_UP');
      await prisma.orderDocument.create({
        data: {
          consignmentId: wrongNow.id,
          kind: 'BILL_OF_LADING',
          path: 'x/bol.pdf',
          mime: 'application/pdf',
          bytes: 10,
          signAtPickup: true,
        },
      });
    });

    const res = await sendBatch(orders);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.pickedUp).toEqual([
      { ...ordinary, replayed: false },
      { ...completed, replayed: false },
    ]);
    expect(res.body.savedToHistory).toEqual([givenAway]);
    expect(res.body.failed).toMatchObject([{ ...wrongNow, code: 'DOCUMENTS_UNSIGNED' }]);
    expect(res.body.failed[0].message).toMatch(/bill of lading must be signed at this stop/i);
    expect(await statusOf(wrongNow.id)).toBe('AT_PICKUP');

    // One pair for all three, whatever became of each.
    const proofs = await proofsOf(orders);
    expect(proofs).toHaveLength(3);
    expect(await filesOf(res.body.batchId)).toEqual(pathsOf(proofs));
    const late = proofs.find((p) => p.consignmentId === givenAway.id)!;
    expect(late).toMatchObject({
      lateAs: 'HISTORY',
      capturedByDriverId: ref.driverId,
      supersededReason: 'Sent later by Test Driver, after dispatch had changed the order',
    });
  });

  it('leave no files behind when the same send got there first', async () => {
    const orders = [await atPickup(), await atPickup()];
    const key = randomUUID();
    duringUpload(async () => expect((await sendBatch(orders, { key })).body.counts.pickedUp).toBe(2));

    const second = await sendBatch(orders, { key });
    expect(second.body.pickedUp).toEqual(orders.map((o) => ({ ...o, replayed: true })));
    const proofs = await proofsOf(orders);
    expect(proofs).toHaveLength(2);
    expect(await filesOf(second.body.batchId)).toEqual(pathsOf(proofs));
  });

  it('do not lock each other out when two sends name them in opposite order', async () => {
    const first = await atPickup();
    const orders = [first, ...(await copiesOf(first, 30))];
    const [one, other] = await Promise.all([sendBatch(orders), sendBatch([...orders].reverse())]);

    expect([one.status, other.status]).toEqual([200, 200]);
    // Two different signatures: one of them has the parcels, the other is told so.
    expect(one.body.counts.pickedUp + other.body.counts.pickedUp).toBe(31);
    expect(one.body.counts.failed + other.body.counts.failed).toBe(31);
    expect(await prisma.proofOfDelivery.count()).toBe(31);
  });
});

describe('files that several orders share', () => {
  it('are not uploaded again for a repeat, nor for a request that is all refusals', async () => {
    const [picked, elsewhere] = [await atPickup(), await assigned()];
    const key = randomUUID();
    const first = await sendBatch([picked], { key });
    const upload = vi.spyOn(bucketApi, 'upload');

    const repeat = await sendBatch([picked, elsewhere], { key });
    expect(repeat.body.pickedUp).toEqual([{ ...picked, replayed: true }]);
    expect(repeat.body.failed).toMatchObject([{ id: elsewhere.id, code: 'WRONG_STATUS' }]);
    expect(upload).not.toHaveBeenCalled();
    expect(await filesOf(first.body.batchId)).toHaveLength(2);
  });

  it('stay with the orders of the first send when a retry stores a second pair', async () => {
    const [a, b] = [await atPickup(), await atPickup()];
    const key = randomUUID();
    const first = await sendBatch([a, b], { key, scans: { [b.id]: 'ANOTHER-PARCEL' } });
    expect(first.body.counts).toEqual({ requested: 2, pickedUp: 1, failed: 1 });
    const kept = pathsOf(await proofsOf([a]));

    const retry = await sendBatch([a, b], { key });
    expect(retry.body.batchId).toBe(first.body.batchId);
    expect(retry.body.pickedUp.map((p: { replayed: boolean }) => p.replayed)).toEqual([true, false]);
    expect(pathsOf(await proofsOf([a]))).toEqual(kept);
    expect(await filesOf(first.body.batchId)).toEqual([...kept, ...pathsOf(await proofsOf([b]))].sort());

    // And a third one, whose write fails, takes only its own files away.
    const c = await atPickup();
    const before = await filesOf(first.body.batchId);
    vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('database is down'));
    expect((await sendBatch([c], { key })).status).toBe(500);
    expect(await filesOf(first.body.batchId)).toEqual(before);
  });

  it('stay when an admin replaces the photo of one of the orders', async () => {
    const [a, b] = [await atPickup(), await atPickup()];
    const { body } = await sendBatch([a, b]);
    const shared = pathsOf(await proofsOf([b]));

    const res = await api
      .put(`/api/consignments/${a.id}/pod/pickup/files`)
      .set(as(operator))
      .attach('photo', JPEG_1X1, 'photo.jpg')
      .attach('signature', PNG_1X1, 'signature.png');
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect((await proofsOf([a]))[0]!.photoPath).toMatch(new RegExp(`^${a.id}/PICKUP/`));
    expect(pathsOf(await proofsOf([b]))).toEqual(shared);
    expect(await filesOf(body.batchId)).toEqual(shared);
  });
});

describe('paperwork in a batch', () => {
  const document = (consignmentId: string) =>
    prisma.orderDocument.create({
      data: { consignmentId, kind: 'BILL_OF_LADING', path: 'x/bol.pdf', mime: 'application/pdf', bytes: 10, signAtPickup: true },
    });
  const signature = (documentId: string, driverId: string, supersededAt: Date | null = null) =>
    prisma.orderDocumentSignature.create({
      data: {
        documentId,
        leg: 'PICKUP',
        signaturePath: 'x/s.png',
        signatureMime: 'image/png',
        signatureBytes: 1,
        capturedByDriverId: driverId,
        supersededAt,
      },
    });
  const archivedAt = async (id: string) =>
    (await prisma.orderDocumentSignature.findUniqueOrThrow({ where: { id } })).supersededAt;

  it('goes to history with the proof it belongs to, and with no other', async () => {
    const [ordinary, closed, givenAway] = [await atPickup(), await atPickup(), await atPickup()];
    const docs = [await document(ordinary.id), await document(closed.id), await document(givenAway.id)] as const;
    const ordinarySigned = await signature(docs[0].id, ref.driverId);
    const closedSigned = await signature(docs[1].id, ref.driverId);
    const awaySigned = await signature(docs[2].id, ref.driverId);
    await dispatchSets(closed.id, 'CANCELLED');
    await dispatchSets(givenAway.id, 'AT_PICKUP', { driverId: ref.driverBId, driverForAll: true });
    // The new driver has their own signature on it by now.
    await prisma.orderDocumentSignature.updateMany({
      where: { documentId: docs[2].id },
      data: { supersededAt: new Date(Date.now() - 60_000) },
    });
    const newDriverSigned = await signature(docs[2].id, ref.driverBId);

    const res = await sendBatch([ordinary, closed, givenAway]);
    expect(res.body.savedToHistory).toEqual([closed, givenAway]);
    expect(res.body.pickedUp).toMatchObject([{ id: ordinary.id }]);

    const lateAt = async (o: Order) => (await proofsOf([o]))[0]!.supersededAt;
    expect(await archivedAt(closedSigned.id)).toEqual(await lateAt(closed));
    expect(await archivedAt(awaySigned.id)).toEqual(await lateAt(givenAway));
    expect(await archivedAt(ordinarySigned.id)).toBeNull();
    expect(await archivedAt(newDriverSigned.id)).toBeNull();
  });
});
