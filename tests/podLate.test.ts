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
import { findWaitWindows } from '../src/modules/invoices/invoices.repository.js';
import { waitsOf } from '../src/modules/invoices/pricing.service.js';

/*
 * A proof that reaches the server after dispatch changed the order by hand: the
 * phone had no signal, and it deletes its only copy on a 2xx or on 400 / 403 / 404 /
 * 413 / 422, and stops its whole queue on a 409. So these tests are about two
 * things: nothing a driver really captured is lost, and nothing late changes what
 * dispatch decided.
 */

let ref: Reference;
let operator: string;
let driverA: string;
let driverB: string;

type Leg = 'pickup' | 'delivery';
interface Order {
  id: string;
  orderNo: string;
  clientReference: string | null;
}

beforeAll(async () => {
  ref = await seedReference();
  operator = await getToken();
  driverA = await getDriverToken(ref.driverId);
  driverB = await getDriverToken(ref.driverBId);
});

beforeEach(async () => {
  await cleanConsignments();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const as = (token: string) => authHeader(token);

async function assigned(driverId = ref.driverId): Promise<Order> {
  const res = await api
    .post('/api/consignments')
    .set(as(operator))
    .send(buildConsignment(ref.clientId));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const done = await api.post(`/api/consignments/${id}/assign`).set(as(operator)).send({ driverId });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return prisma.consignment.findUniqueOrThrow({
    where: { id },
    select: { id: true, orderNo: true, clientReference: true },
  });
}

/** The ordinary steps, tapped one by one. Dispatch taps them: it is not fenced to the stop. */
async function step(id: string, ...statuses: string[]) {
  for (const status of statuses) {
    const res = await api.patch(`/api/consignments/${id}/status`).set(as(operator)).send({ status });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
}

async function atPickup(driverId = ref.driverId): Promise<Order> {
  const order = await assigned(driverId);
  await step(order.id, 'EN_ROUTE_TO_PICKUP', 'AT_PICKUP');
  return order;
}

/** What an operator does with Change status. */
async function dispatchSets(id: string, status: string, extra: Record<string, unknown> = {}) {
  const res = await api
    .post('/api/consignments/override-status')
    .set(as(operator))
    .send({ consignmentIds: [id], status, reason: 'Corrected by dispatch', ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.updated, JSON.stringify(res.body)).toEqual([id]);
}

interface SendOptions {
  leg?: Leg;
  key?: string | null;
  fields?: Record<string, string>;
}

function send(token: string, id: string, { leg = 'pickup', key = randomUUID(), fields = {} }: SendOptions = {}) {
  let req = api.post(`/api/consignments/${id}/pod/${leg}`).set(as(token));
  if (key !== null) req = req.set('Idempotency-Key', key);
  for (const [name, value] of Object.entries({ signedByName: 'Sana Yousaf', ...fields })) {
    req = req.field(name, value);
  }
  return req.attach('photo', PNG_1X1, 'photo.png').attach('signature', PNG_1X1, 'signature.png');
}

function sendBatch(token: string, orders: Order[], key: string, scanCode?: string) {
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
          scanCode: scanCode ?? o.orderNo,
          scanMethod: 'SCANNED',
        })),
      ),
    )
    .attach('photo', PNG_1X1, 'photo.png')
    .attach('signature', PNG_1X1, 'signature.png');
}

const orderRow = (id: string) => prisma.consignment.findUniqueOrThrow({ where: { id } });
const proofRows = (id: string) =>
  prisma.proofOfDelivery.findMany({ where: { consignmentId: id }, orderBy: { capturedAt: 'asc' } });
const eventCount = (id: string) => prisma.trackingEvent.count({ where: { consignmentId: id } });

/** The names of the files stored for one stop. */
async function filesOf(id: string, leg: 'PICKUP' | 'DELIVERY' = 'PICKUP'): Promise<string[]> {
  const { data, error } = await supabase.storage.from(POD_BUCKET).list(`${id}/${leg}`);
  if (error) throw error;
  return data.map((f) => `${id}/${leg}/${f.name}`).sort();
}

const pathsOf = (rows: { photoPath: string; signaturePath: string }[]) =>
  rows.flatMap((r) => [r.photoPath, r.signaturePath]).sort();

/** What must not move when a late proof lands: everything dispatch set, and the audit trail. */
async function stateOf(id: string) {
  const { status, driverId, pickedUpAt, deliveredAt, assignedAt } = await orderRow(id);
  return { status, driverId, pickedUpAt, deliveredAt, assignedAt, events: await eventCount(id) };
}

/** A document that must be signed before the pickup proof is accepted. */
async function requireSignature(id: string) {
  return prisma.orderDocument.create({
    data: {
      consignmentId: id,
      kind: 'BILL_OF_LADING',
      path: `${id}/bol.pdf`,
      mime: 'application/pdf',
      bytes: 10,
      signAtPickup: true,
    },
  });
}

/** The storage client's upload, for making it slow or making it fail. */
const bucketApi = Object.getPrototypeOf(supabase.storage.from(POD_BUCKET)) as {
  upload: (...args: unknown[]) => Promise<unknown>;
};

/** Run something while the first file of the next proof is on its way to storage. */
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

/** Storage answers normally `good` times, then is down. */
function storageDownAfter(good: number) {
  const real = bucketApi.upload;
  let calls = 0;
  vi.spyOn(bucketApi, 'upload').mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    calls += 1;
    if (calls > good) return { data: null, error: { message: 'storage is down' } };
    return real.apply(this, args);
  });
}

describe('a proof from the driver who had the order before', () => {
  it('is kept as history, with their own name and position on it', async () => {
    const { id } = await atPickup();
    const at = (driverId: string, lat: number) => ({
      driverId,
      lat,
      lng: 74.3,
      accuracyM: 9,
      recordedAt: new Date(),
    });
    await prisma.driverPosition.createMany({ data: [at(ref.driverId, 31.1), at(ref.driverBId, 32.2)] });
    await dispatchSets(id, 'EN_ROUTE_TO_PICKUP', { driverId: ref.driverBId, driverForAll: true });
    const before = await stateOf(id);

    const res = await send(driverA, id, {
      // Naming the new driver must not put the proof in their name.
      fields: { capturedByDriverId: ref.driverBId, scanCode: 'ANOTHER-PARCEL', scanMethod: 'KEYED' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ proof: [], replayed: false, savedToHistory: true });

    const [row, ...rest] = await proofRows(id);
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      leg: 'PICKUP',
      signedByName: 'Sana Yousaf',
      capturedByDriverId: ref.driverId,
      podLat: 31.1,
      scanCode: 'ANOTHER-PARCEL',
      scanMethod: 'KEYED',
      supersededReason: 'Sent later by Test Driver, after dispatch had changed the order',
    });
    expect(row!.supersededAt).not.toBeNull();
    expect(await filesOf(id)).toEqual(pathsOf([row!]));
    expect(await stateOf(id)).toEqual(before);
  });

  it('is not stopped by paperwork, and does not stop the new driver', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'EN_ROUTE_TO_PICKUP', { driverId: ref.driverBId, driverForAll: true });
    const doc = await requireSignature(id);

    expect((await send(driverA, id)).status).toBe(201);

    // The new driver: the gate still holds for them, and then the proof counts.
    await step(id, 'AT_PICKUP');
    expect((await send(driverB, id)).status).toBe(409);
    await prisma.orderDocument.delete({ where: { id: doc.id } });
    const counted = await send(driverB, id);
    expect(counted.status, JSON.stringify(counted.body)).toBe(201);
    expect(Object.keys(counted.body)).toEqual(['proof']);
    expect(await orderRow(id)).toMatchObject({ status: 'PICKED_UP', driverId: ref.driverBId });

    const rows = await proofRows(id);
    expect(rows.map((r) => [r.capturedByDriverId, r.supersededAt === null])).toEqual([
      [ref.driverId, false],
      [ref.driverBId, true],
    ]);
  });

  it('is stored once, however often and however fast the phone repeats it', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'UNASSIGNED');
    const key = randomUUID();

    const together = await Promise.all([1, 2, 3].map(() => send(driverA, id, { key })));
    const statuses = together.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 201]);
    expect((await send(driverA, id, { key })).status).toBe(200);

    const rows = await proofRows(id);
    expect(rows).toHaveLength(1);
    // The copies that lost took their files with them.
    expect(await filesOf(id)).toEqual(pathsOf(rows));
  });
});

describe('a proof for a stop dispatch already closed', () => {
  it('becomes the proof of the stop, and moves nothing', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'EN_ROUTE_TO_DELIVERY');
    // Dispatch recorded the pickup an hour before the phone came back.
    const pickedUpAt = new Date(Date.now() - 3_600_000);
    await prisma.consignment.update({ where: { id }, data: { pickedUpAt } });
    await requireSignature(id);
    const before = await stateOf(id);

    const res = await send(driverA, id, { fields: { scanCode: 'EDITED-SINCE', scanMethod: 'SCANNED' } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Object.keys(res.body)).toEqual(['proof']);
    expect(res.body.proof).toHaveLength(1);

    expect(await stateOf(id)).toEqual(before);
    const [row, ...rest] = await proofRows(id);
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      supersededAt: null,
      supersededReason: null,
      capturedByDriverId: ref.driverId,
      scanCode: 'EDITED-SINCE',
      // Not the upload time, which would bill the driver's wait until now.
      capturedAt: pickedUpAt,
    });
  });

  it('takes both stops of an order dispatch marked Delivered', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'DELIVERED');
    const before = await stateOf(id);

    expect((await send(driverA, id, { leg: 'pickup' })).status).toBe(201);
    const second = await send(driverA, id, { leg: 'delivery' });
    expect(second.status).toBe(201);
    expect(second.body.proof.map((p: { leg: string }) => p.leg)).toEqual(['PICKUP', 'DELIVERY']);

    expect(await stateOf(id)).toEqual(before);
    for (const row of await proofRows(id)) {
      const doneAt = row.leg === 'PICKUP' ? before.pickedUpAt : before.deliveredAt;
      expect(row.capturedAt.getTime()).toBeLessThanOrEqual(doneAt!.getTime());
    }
  });

  it('still refuses a second proof for the same stop', async () => {
    const { id } = await atPickup();
    expect((await send(driverA, id)).status).toBe(201);

    const res = await send(driverA, id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('The pickup proof has already been captured');
    expect(await proofRows(id)).toHaveLength(1);
  });
});

describe('a proof kept as history, sent once more after a lost answer', () => {
  it('is still called history, and not once dispatch has made it count', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'CANCELLED');
    const key = randomUUID();
    expect((await send(driverA, id, { key })).status).toBe(201);

    const again = await send(driverA, id, { key });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ proof: [], replayed: true, savedToHistory: true });

    // "Use the earlier proof" makes it the proof of the stop.
    await dispatchSets(id, 'PICKED_UP', { useEarlierProofs: true });
    const counted = await send(driverA, id, { key });
    expect(counted.status).toBe(200);
    expect(counted.body.savedToHistory).toBeUndefined();
    expect(await proofRows(id)).toHaveLength(1);
  });

  it('but one that counted and was archived later is answered as before', async () => {
    const { id } = await atPickup();
    const key = randomUUID();
    expect((await send(driverA, id, { key })).status).toBe(201);
    await dispatchSets(id, 'ASSIGNED');

    const again = await send(driverA, id, { key });
    expect(again.status).toBe(200);
    expect(again.body.savedToHistory).toBeUndefined();
  });
});

describe('a proof for a stop dispatch took back', () => {
  it('is kept as history when the driver had really been there', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'ASSIGNED');
    const before = await stateOf(id);

    const res = await send(driverA, id);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ replayed: false, savedToHistory: true });
    expect(await stateOf(id)).toEqual(before);

    // Driven again: what is sent at the stop is the proof the stop waits for.
    await step(id, 'EN_ROUTE_TO_PICKUP', 'AT_PICKUP');
    const again = await send(driverA, id);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.savedToHistory).toBeUndefined();
    expect((await orderRow(id)).status).toBe('PICKED_UP');
    expect((await proofRows(id)).map((r) => r.supersededAt === null)).toEqual([false, true]);
  });

  it('works the same for a delivery that was restarted', async () => {
    const { id } = await atPickup();
    expect((await send(driverA, id)).status).toBe(201);
    await step(id, 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY');
    await dispatchSets(id, 'PICKED_UP');

    const res = await send(driverA, id, { leg: 'delivery' });
    expect(res.status).toBe(201);
    expect(res.body.savedToHistory).toBe(true);
    // The order is still theirs, so they get what they may see: the pickup proof.
    expect(res.body.proof.map((p: { leg: string }) => p.leg)).toEqual(['PICKUP']);
    expect(await orderRow(id)).toMatchObject({ status: 'PICKED_UP', deliveredAt: null });
  });

  it('is still refused when the driver never got to the stop', async () => {
    const { id } = await assigned();
    await step(id, 'EN_ROUTE_TO_PICKUP');
    // Dispatch corrected the order, but not after an arrival.
    await dispatchSets(id, 'ASSIGNED');

    const res = await send(driverA, id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.message).toMatch(/can only be captured when the order is/);
    expect(await proofRows(id)).toHaveLength(0);
    expect(await filesOf(id)).toEqual([]);
  });

  it('answers a repeat of a proof that was archived since as received', async () => {
    const { id } = await atPickup();
    const key = randomUUID();
    expect((await send(driverA, id, { key })).status).toBe(201);
    await dispatchSets(id, 'AT_PICKUP');

    const retry = await send(driverA, id, { key });
    expect(retry.status).toBe(200);
    // A repeat is not a new proof: the stop still waits for one.
    expect(await orderRow(id)).toMatchObject({ status: 'AT_PICKUP', pickedUpAt: null });
    expect(await proofRows(id)).toHaveLength(1);
  });
});

describe('a proof for an order that was closed off', () => {
  it('is kept with the paperwork that driver signed, under one timestamp', async () => {
    const { id } = await atPickup();
    const doc = await requireSignature(id);
    const file = { signaturePath: 'x/s.png', signatureMime: 'image/png', signatureBytes: 1 };
    const theirs = await prisma.orderDocumentSignature.create({
      data: { documentId: doc.id, leg: 'PICKUP', ...file, capturedByDriverId: ref.driverId },
    });
    const otherStop = await prisma.orderDocumentSignature.create({
      data: { documentId: doc.id, leg: 'DELIVERY', ...file, capturedByDriverId: ref.driverId },
    });
    await dispatchSets(id, 'CANCELLED');

    const res = await send(driverA, id);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ proof: [], replayed: false, savedToHistory: true });

    const [row] = await proofRows(id);
    const signature = (sid: string) =>
      prisma.orderDocumentSignature.findUniqueOrThrow({ where: { id: sid } });
    expect((await signature(theirs.id)).supersededAt).toEqual(row!.supersededAt);
    expect((await signature(otherStop.id)).supersededAt).toBeNull();
    expect((await orderRow(id)).status).toBe('CANCELLED');
  });
});

describe('an operator sending a proof', () => {
  it.each(['DELIVERED', 'CANCELLED', 'ASSIGNED'])(
    'is refused on a %s order, as before',
    async (status) => {
      const { id } = await atPickup();
      await dispatchSets(id, status);
      const res = await send(operator, id);
      expect(res.status).toBe(409);
      expect(await proofRows(id)).toHaveLength(0);
      expect(await filesOf(id)).toEqual([]);
    },
  );
});

describe('the order changing while the proof is uploading', () => {
  it('goes to history when the job is given to someone else meanwhile', async () => {
    const { id } = await atPickup();
    // The status is the same afterwards, so only the driver tells them apart.
    const upload = duringUpload(() =>
      dispatchSets(id, 'AT_PICKUP', { driverId: ref.driverBId, driverForAll: true }),
    );

    const res = await send(driverA, id);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ proof: [], replayed: false, savedToHistory: true });
    expect(await orderRow(id)).toMatchObject({ status: 'AT_PICKUP', driverId: ref.driverBId });

    // Decided twice, uploaded once.
    expect(upload).toHaveBeenCalledTimes(2);
    expect(await filesOf(id)).toEqual(pathsOf(await proofRows(id)));
  });

  it('is attached when dispatch completes the stop meanwhile', async () => {
    const { id } = await atPickup();
    duringUpload(() => dispatchSets(id, 'PICKED_UP'));

    const res = await send(driverA, id);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Object.keys(res.body)).toEqual(['proof']);
    const [row] = await proofRows(id);
    expect(row!.supersededAt).toBeNull();
    // Dispatch's own step is the last one; the proof added none.
    const last = await prisma.trackingEvent.findFirstOrThrow({
      where: { consignmentId: id },
      orderBy: { recordedAt: 'desc' },
    });
    expect(last).toMatchObject({ toStatus: 'PICKED_UP', isOverride: true });
  });

  it('asks the phone to come back when it never holds still, and leaves no files', async () => {
    const { id } = await atPickup();
    const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    await dispatchSets(id, 'PICKED_UP');
    let next = 'EN_ROUTE_TO_DELIVERY';
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
      await prisma.$executeRaw`UPDATE consignments SET status = ${next}::"ConsignmentStatus" WHERE id = ${id}`;
      next = next === 'PICKED_UP' ? 'EN_ROUTE_TO_DELIVERY' : 'PICKED_UP';
      return real(...args);
    }) as never);

    const res = await send(driverA, id);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(res.status).toBe(503);
    expect(await proofRows(id)).toHaveLength(0);
    expect(await filesOf(id)).toEqual([]);
  });
});

describe('storage being down', () => {
  it('is a 503, on which the phone keeps its copy, and changes nothing', async () => {
    const { id } = await atPickup();
    storageDownAfter(1);

    const res = await send(driverA, id);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('STORAGE_UNAVAILABLE');
    expect((await orderRow(id)).status).toBe('AT_PICKUP');
    expect(await proofRows(id)).toHaveLength(0);
    // The photo had arrived; without its signature it belongs to nothing.
    expect(await filesOf(id)).toEqual([]);
  });
});

describe('a route pickup sent late', () => {
  it('judges every order on its own, and refuses only what is not theirs', async () => {
    const ordinary = await atPickup();
    const alreadyPast = await atPickup();
    const givenAway = await atPickup();
    const cancelled = await atPickup();
    const movedBack = await atPickup();
    const neverTheirs = await atPickup(ref.driverBId);
    const neverThere = await assigned();
    await dispatchSets(alreadyPast.id, 'EN_ROUTE_TO_DELIVERY');
    await dispatchSets(givenAway.id, 'ASSIGNED', { driverId: ref.driverBId, driverForAll: true });
    await dispatchSets(cancelled.id, 'CANCELLED');
    await dispatchSets(movedBack.id, 'ASSIGNED');

    const all = [ordinary, alreadyPast, givenAway, cancelled, movedBack, neverTheirs, neverThere];
    const key = randomUUID();
    const res = await sendBatch(driverA, all, key);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.pickedUp).toEqual([
      { ...ordinary, replayed: false },
      { ...alreadyPast, replayed: false },
    ]);
    expect(res.body.savedToHistory).toEqual([givenAway, cancelled, movedBack]);
    expect(
      res.body.failed.map((f: { id: string; orderNo: string | null; code: string }) => [
        f.id,
        f.orderNo,
        f.code,
      ]),
    ).toEqual([
      [neverTheirs.id, null, 'FORBIDDEN'],
      [neverThere.id, neverThere.orderNo, 'WRONG_STATUS'],
    ]);
    // Read by installed apps, so it keeps its three numbers.
    expect(res.body.counts).toEqual({ requested: 7, pickedUp: 2, failed: 2 });

    // Only the two that count share the signature; the rest is history.
    const pod = await api.get(`/api/consignments/${ordinary.id}/pod`).set(as(operator));
    expect(pod.body.proof[0].batch).toEqual({ id: res.body.batchId, size: 2 });
    expect((await orderRow(alreadyPast.id)).status).toBe('EN_ROUTE_TO_DELIVERY');

    // The whole request again, after a lost answer: nothing is written twice, nothing turns
    // into a refusal, and what is only history is not called picked up. The driver would
    // set off with a parcel that is cancelled, or somebody else's.
    const count = await prisma.proofOfDelivery.count();
    const retry = await sendBatch(driverA, all.slice(0, 5), key);
    expect(retry.body.failed).toEqual([]);
    expect(retry.body.pickedUp).toEqual([
      { ...ordinary, replayed: true },
      { ...alreadyPast, replayed: true },
    ]);
    expect(retry.body.savedToHistory).toEqual([givenAway, cancelled, movedBack]);
    expect(retry.body.counts).toEqual({ requested: 5, pickedUp: 2, failed: 0 });
    expect(await prisma.proofOfDelivery.count()).toBe(count);
  });

  it('checks the scan of an ordinary order, not of one that is over', async () => {
    const [ordinary, past] = [await atPickup(), await atPickup()];
    await dispatchSets(past.id, 'PICKED_UP');

    const res = await sendBatch(driverA, [ordinary, past], randomUUID(), 'NOT-A-PARCEL-OF-THESE');
    expect(res.body.failed).toMatchObject([{ id: ordinary.id, code: 'SCAN_MISMATCH' }]);
    expect(res.body.pickedUp).toMatchObject([{ id: past.id }]);
    expect((await proofRows(past.id))[0]!.scanCode).toBe('NOT-A-PARCEL-OF-THESE');
  });
});

/** The driver signs the document of `requireSignature` at the pickup, as the app sends it. */
const signDocument = (token: string, id: string) =>
  api
    .post(`/api/consignments/${id}/documents/bill-of-lading/sign/pickup`)
    .set(as(token))
    .field('signerName', 'Sana Yousaf')
    .attach('signature', PNG_1X1, 'signature.png');

const signaturesOf = (documentId: string) =>
  prisma.orderDocumentSignature.findMany({ where: { documentId } });

describe('bringing a late proof back', () => {
  // What dispatch did while the phone was offline, holding the signature and the proof.
  it.each([
    ['closed off', 'FAILED', () => ({})],
    ['given to someone else', 'EN_ROUTE_TO_PICKUP', () => ({ driverId: ref.driverBId, driverForAll: true })],
    ['moved back', 'ASSIGNED', () => ({})],
  ])('brings the paperwork sent with it too, for an order %s', async (_what, status, extra) => {
    const { id } = await atPickup();
    const doc = await requireSignature(id);
    await dispatchSets(id, status, extra());

    // The phone's queue is oldest first: the document, then the proof.
    const signed = await signDocument(driverA, id);
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect((await send(driverA, id)).body.savedToHistory).toBe(true);

    const [proof] = await proofRows(id);
    const [signature, ...rest] = await signaturesOf(doc.id);
    expect(rest).toHaveLength(0);
    expect(signature!.supersededAt).toEqual(proof!.supersededAt);

    await dispatchSets(id, 'PICKED_UP', { useEarlierProofs: true, driverId: ref.driverId, driverForAll: true });
    expect((await proofRows(id))[0]!.supersededAt).toBeNull();
    expect((await signaturesOf(doc.id))[0]!.supersededAt).toBeNull();
  });

  it('brings paperwork that had arrived, and was archived, before the proof did', async () => {
    const { id } = await atPickup();
    const doc = await requireSignature(id);
    expect((await signDocument(driverA, id)).status).toBe(200);
    await dispatchSets(id, 'ASSIGNED');
    expect((await signaturesOf(doc.id))[0]!.supersededAt).not.toBeNull();

    expect((await send(driverA, id)).body.savedToHistory).toBe(true);
    await dispatchSets(id, 'PICKED_UP', { useEarlierProofs: true });
    expect((await signaturesOf(doc.id))[0]!.supersededAt).toBeNull();
  });

  it('leaves the paperwork of an earlier proof with that proof', async () => {
    const { id } = await atPickup();
    const doc = await requireSignature(id);
    expect((await signDocument(driverA, id)).status).toBe(200);
    expect((await send(driverA, id)).status).toBe(201);
    await dispatchSets(id, 'FAILED');
    await dispatchSets(id, 'AT_PICKUP');
    const [archived] = await signaturesOf(doc.id);

    await dispatchSets(id, 'FAILED');
    expect((await send(driverA, id)).body.savedToHistory).toBe(true);
    expect((await signaturesOf(doc.id))[0]!.supersededAt).toEqual(archived!.supersededAt);
  });

  it('does not bill the hours the phone was offline as waiting', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'FAILED');
    const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);
    const [arrivedAt, failedAt] = [hoursAgo(5), hoursAgo(4)];
    const setTime = (toStatus: 'AT_PICKUP' | 'FAILED', recordedAt: Date) =>
      prisma.trackingEvent.updateMany({ where: { consignmentId: id, toStatus }, data: { recordedAt } });
    await setTime('AT_PICKUP', arrivedAt);
    await setTime('FAILED', failedAt);

    expect((await send(driverA, id)).body.savedToHistory).toBe(true);
    await dispatchSets(id, 'PICKED_UP', { useEarlierProofs: true });

    // The handover was before dispatch gave up on it, whenever the phone got a signal.
    expect((await proofRows(id))[0]!.capturedAt).toEqual(failedAt);
    expect((await orderRow(id)).pickedUpAt).toEqual(failedAt);
    const window = (await findWaitWindows([id])).get(id);
    expect(window).toMatchObject({ pickupArrivedAt: arrivedAt, pickupProvedAt: failedAt });
    // And that hour is not billed either: it ended when dispatch gave up, not at the handover.
    expect(waitsOf(window).pickup).toBe(0);
  });
});

const H = 3_600_000;
const setEventTime = (id: string, toStatus: 'AT_PICKUP' | 'AT_DELIVERY' | 'FAILED' | 'PICKED_UP' | 'DELIVERED', at: Date) =>
  prisma.trackingEvent.updateMany({ where: { consignmentId: id, toStatus }, data: { recordedAt: at } });

/** An order at the drop: collected, driven and arrived. */
async function atDelivery(): Promise<Order> {
  const order = await atPickup();
  expect((await send(driverA, order.id)).status).toBe(201);
  await step(order.id, 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY');
  return order;
}

/** Which proofs one stop has, oldest first: who signed, and whether it is the current one. */
const signersAt = async (id: string, leg: 'PICKUP' | 'DELIVERY' = 'PICKUP') =>
  (await proofRows(id))
    .filter((r) => r.leg === leg)
    .map((r) => [r.signedByName, r.supersededAt === null ? 'current' : 'history']);

describe('the waiting of a stop whose proof came late', () => {
  it('is not billed up to the moment dispatch corrected the order', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'DELIVERED');
    const [arrived, corrected] = [new Date(Date.now() - 7 * H), new Date(Date.now() - H)];
    await setEventTime(id, 'AT_PICKUP', arrived);
    await setEventTime(id, 'DELIVERED', corrected);
    await prisma.consignment.update({ where: { id }, data: { pickedUpAt: corrected, deliveredAt: corrected } });
    const waits = async () => waitsOf((await findWaitWindows([id])).get(id));
    const before = await waits();
    expect(before).toEqual({ pickup: 0, delivery: 0 });

    // The phone reconnects: six hours after the arrival is not six hours of waiting.
    expect((await send(driverA, id, { leg: 'pickup' })).status).toBe(201);
    expect((await send(driverA, id, { leg: 'delivery' })).status).toBe(201);
    expect(await waits()).toEqual(before);
  });

  it('keeps the earliest moment dispatch ended the visit as the time of the proof', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'FAILED');
    await dispatchSets(id, 'PICKED_UP');
    const [failed, corrected] = [new Date(Date.now() - 5 * H), new Date(Date.now() - H)];
    await setEventTime(id, 'AT_PICKUP', new Date(Date.now() - 6 * H));
    await setEventTime(id, 'FAILED', failed);
    await setEventTime(id, 'PICKED_UP', corrected);
    await prisma.consignment.update({ where: { id }, data: { pickedUpAt: corrected } });

    expect((await send(driverA, id)).status).toBe(201);
    expect((await proofRows(id))[0]!.capturedAt).toEqual(failed);
  });
});

describe('a barcode scanned before dispatch edited the order', () => {
  const edit = async (id: string, body: Record<string, unknown>) => {
    const res = await api
      .put(`/api/consignments/${id}`)
      .set(as(operator))
      .send({ editReason: 'Client corrected it', ...body });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  it('still belongs to it when the External ID and the item Reference are corrected', async () => {
    const [byRef, byItem] = [await atPickup(), await atPickup()];
    for (const o of [byRef, byItem]) {
      await prisma.consignment.update({ where: { id: o.id }, data: { clientReference: `OLD-${o.orderNo}` } });
      await prisma.item.updateMany({ where: { consignmentId: o.id }, data: { barcode: 'SKU-OLD' } });
      expect((await send(driverA, o.id)).status).toBe(201);
      await step(o.id, 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY');
      const items = await prisma.item.findMany({ where: { consignmentId: o.id } });
      await edit(o.id, {
        clientReference: `NEW-${o.orderNo}`,
        items: items.map((i) => ({ id: i.id, barcode: 'SKU-NEW', description: i.description, qty: i.qty })),
      });
      // Corrected twice: the first code is still the one on the parcel.
      await edit(o.id, { clientReference: `NEWER-${o.orderNo}` });
    }

    const stranger = await send(driverA, byRef.id, {
      leg: 'delivery',
      fields: { scanCode: `OLD-${byItem.orderNo}`, scanMethod: 'SCANNED' },
    });
    expect(stranger.body.error?.code).toBe('SCAN_MISMATCH');

    for (const [o, scanCode] of [[byRef, `OLD-${byRef.orderNo}`], [byItem, 'SKU-OLD']] as const) {
      const res = await send(driverA, o.id, { leg: 'delivery', fields: { scanCode, scanMethod: 'SCANNED' } });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await orderRow(o.id)).toMatchObject({ status: 'DELIVERED' });
    }
  });

  it('still belongs to it in a route pickup when the quantity is lowered', async () => {
    const o = await atPickup();
    const [item] = await prisma.item.findMany({ where: { consignmentId: o.id } });
    await prisma.item.deleteMany({ where: { consignmentId: o.id, id: { not: item!.id } } });
    await prisma.item.update({ where: { id: item!.id }, data: { qty: 3 } });
    await edit(o.id, { items: [{ id: item!.id, description: item!.description, qty: 2 }] });

    const never = await sendBatch(driverA, [o], randomUUID(), `${o.orderNo}-004`);
    expect(never.body.failed).toMatchObject([{ code: 'SCAN_MISMATCH' }]);

    const res = await sendBatch(driverA, [o], randomUUID(), `${o.orderNo}-003`);
    expect(res.body.failed).toEqual([]);
    expect(res.body.pickedUp).toMatchObject([{ id: o.id }]);
  });
});

describe('paperwork signed before a mistake that dispatch undid', () => {
  it.each([
    ['FAILED', 'single'],
    ['CANCELLED', 'single'],
    ['ASSIGNED', 'single'],
    ['FAILED', 'batch'],
  ])('comes back with the proof after %s (%s)', async (mistake, how) => {
    const order = await atPickup();
    const { id } = order;
    const doc = await requireSignature(id);
    expect((await signDocument(driverA, id)).status).toBe(200);
    await dispatchSets(id, mistake);
    await dispatchSets(id, 'AT_PICKUP');
    expect((await signaturesOf(doc.id))[0]!.supersededAt).not.toBeNull();

    if (how === 'single') {
      const res = await send(driverA, id);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(Object.keys(res.body)).toEqual(['proof']);
    } else {
      const res = await sendBatch(driverA, [order], randomUUID());
      expect(res.body.failed).toEqual([]);
      expect(res.body.pickedUp).toMatchObject([{ id }]);
    }
    expect((await orderRow(id)).status).toBe('PICKED_UP');
    expect(await signaturesOf(doc.id)).toMatchObject([{ supersededAt: null }]);
  });

  it('comes back with a proof that is attached as well', async () => {
    const { id } = await atPickup();
    const doc = await requireSignature(id);
    expect((await signDocument(driverA, id)).status).toBe(200);
    await dispatchSets(id, 'ASSIGNED');
    await dispatchSets(id, 'PICKED_UP');

    expect((await send(driverA, id)).status).toBe(201);
    expect(await signaturesOf(doc.id)).toMatchObject([{ supersededAt: null }]);
  });

  it('does not stand in for the signature of a second visit', async () => {
    const { id } = await atPickup();
    const doc = await requireSignature(id);
    expect((await signDocument(driverA, id)).status).toBe(200);
    await dispatchSets(id, 'ASSIGNED');
    await step(id, 'EN_ROUTE_TO_PICKUP', 'AT_PICKUP');

    const res = await send(driverA, id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/must be signed at this stop/);
    expect((await signaturesOf(doc.id))[0]!.supersededAt).not.toBeNull();
  });

  it('stays with the proof it was archived with, and is asked for again', async () => {
    const { id } = await atPickup();
    const doc = await requireSignature(id);
    expect((await signDocument(driverA, id)).status).toBe(200);
    expect((await send(driverA, id)).status).toBe(201);
    // Not a mistake undone: the operator wants this stop signed again.
    await dispatchSets(id, 'AT_PICKUP');

    expect((await send(driverA, id)).status).toBe(409);
    expect((await signaturesOf(doc.id))[0]!.supersededAt).not.toBeNull();
  });

  it('is not taken from the proof that counts by a second one sent after closing off', async () => {
    const { id } = await atPickup();
    const doc = await requireSignature(id);
    expect((await signDocument(driverA, id)).status).toBe(200);
    expect((await send(driverA, id, { fields: { signedByName: 'Counts' } })).status).toBe(201);
    await dispatchSets(id, 'CANCELLED');

    const second = await send(driverA, id, { fields: { signedByName: 'Second copy' } });
    expect(second.body.savedToHistory).toBe(true);
    expect(await signersAt(id)).toEqual(expect.arrayContaining([['Counts', 'current'], ['Second copy', 'history']]));
    expect(await signaturesOf(doc.id)).toMatchObject([{ supersededAt: null }]);
  });
});

describe('which earlier proof is brought back', () => {
  it('is the one that counted, not a later arrival from the driver before', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'EN_ROUTE_TO_PICKUP', { driverId: ref.driverBId, driverForAll: true });
    await step(id, 'AT_PICKUP');
    expect((await send(driverB, id, { fields: { signedByName: 'B counted' } })).status).toBe(201);
    await dispatchSets(id, 'ASSIGNED');
    expect((await send(driverA, id, { fields: { signedByName: 'A never counted' } })).body.savedToHistory).toBe(true);

    await dispatchSets(id, 'PICKED_UP', { useEarlierProofs: true });
    expect(await signersAt(id)).toEqual(
      expect.arrayContaining([['B counted', 'current'], ['A never counted', 'history']]),
    );
  });

  it('is never the failed attempt of a driver who no longer has the order', async () => {
    const { id } = await atDelivery();
    await dispatchSets(id, 'PICKED_UP', { driverId: ref.driverBId, driverForAll: true });
    const attempt = await send(driverA, id, { leg: 'delivery', fields: { signedByName: 'Neighbour' } });
    expect(attempt.body.savedToHistory).toBe(true);
    await step(id, 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY');

    await dispatchSets(id, 'DELIVERED', { useEarlierProofs: true });
    expect(await signersAt(id, 'DELIVERY')).toEqual([['Neighbour', 'history']]);

    // So the proof of the driver who did deliver finds its place.
    expect((await send(driverB, id, { leg: 'delivery', fields: { signedByName: 'Receiver' } })).status).toBe(201);
    expect(await signersAt(id, 'DELIVERY')).toEqual(
      expect.arrayContaining([['Neighbour', 'history'], ['Receiver', 'current']]),
    );
  });

  it('is the late one of the driver who has the order, over an older one that counted', async () => {
    const { id } = await atPickup();
    expect((await send(driverA, id, { fields: { signedByName: 'Wrong pallet' } })).status).toBe(201);
    await dispatchSets(id, 'ASSIGNED', { driverId: ref.driverBId, driverForAll: true });
    await step(id, 'EN_ROUTE_TO_PICKUP', 'AT_PICKUP');
    await dispatchSets(id, 'FAILED');
    expect((await send(driverB, id, { fields: { signedByName: 'Right pallet' } })).body.savedToHistory).toBe(true);

    await dispatchSets(id, 'PICKED_UP', { useEarlierProofs: true });
    expect(await signersAt(id)).toEqual(
      expect.arrayContaining([['Wrong pallet', 'history'], ['Right pallet', 'current']]),
    );
  });

  it('may come from another driver once dispatch had accepted it as the proof of the stop', async () => {
    const { id } = await atPickup();
    await dispatchSets(id, 'PICKED_UP');
    expect((await send(driverA, id, { fields: { signedByName: 'Attached' } })).status).toBe(201);
    // The parcel moves to B's van, then a mistake is made and undone.
    await dispatchSets(id, 'PICKED_UP', { driverId: ref.driverBId, driverForAll: true });
    await dispatchSets(id, 'ASSIGNED');
    await dispatchSets(id, 'PICKED_UP', { useEarlierProofs: true });
    expect(await signersAt(id)).toEqual([['Attached', 'current']]);
  });
});

describe('a proof for a stop an earlier proof was brought back to', () => {
  it.each(['single', 'batch'])('is kept as history, not refused (%s)', async (how) => {
    const order = await atPickup();
    const { id } = order;
    expect((await send(driverA, id, { fields: { signedByName: 'First visit' } })).status).toBe(201);
    await dispatchSets(id, 'ASSIGNED');
    await step(id, 'EN_ROUTE_TO_PICKUP', 'AT_PICKUP');
    await dispatchSets(id, 'PICKED_UP', { useEarlierProofs: true });
    const before = await stateOf(id);

    if (how === 'single') {
      const res = await send(driverA, id, { fields: { signedByName: 'Bilal Shipper' } });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body).toMatchObject({ replayed: false, savedToHistory: true });
    } else {
      const res = await sendBatch(driverA, [order], randomUUID());
      expect(res.body.failed).toEqual([]);
      expect(res.body.savedToHistory).toEqual([order]);
    }
    expect(await stateOf(id)).toEqual(before);
    expect(await signersAt(id)).toEqual(
      expect.arrayContaining([['First visit', 'current'], ['Bilal Shipper', 'history']]),
    );
  });
});

describe('two copies of one send', () => {
  it.each([
    ['single', 'order'],
    ['single', 'proofs'],
    ['batch', 'order'],
    ['batch', 'proofs'],
  ])('are both received when the first lands between two reads (%s, after the %s)', async (how, read) => {
    const order = await atPickup();
    const key = randomUUID();
    const go = () => (how === 'single' ? send(driverA, order.id, { key }) : sendBatch(driverA, [order], key));
    const table = (read === 'order' ? prisma.consignment : prisma.proofOfDelivery) as {
      findMany: (args: unknown) => Promise<unknown>;
    };
    const real = table.findMany.bind(table);
    let nested = false;
    vi.spyOn(table, 'findMany').mockImplementation(async (args) => {
      const rows = await real(args);
      if (!nested) {
        nested = true;
        expect((await go()).status).toBe(how === 'single' ? 201 : 200);
      }
      return rows;
    });

    const second = await go();
    expect(nested).toBe(true);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    if (how === 'batch') {
      expect(second.body.failed).toEqual([]);
      expect(second.body.pickedUp).toEqual([{ ...order, replayed: true }]);
    }
    expect(await proofRows(order.id)).toHaveLength(1);
  });

  it('are both received when an operator sends them, who would otherwise be refused', async () => {
    const order = await atPickup();
    const key = randomUUID();
    const real = prisma.consignment.findMany.bind(prisma.consignment);
    vi.spyOn(prisma.consignment, 'findMany').mockImplementationOnce((async (args: never) => {
      const rows = await real(args);
      expect((await send(operator, order.id, { key })).status).toBe(201);
      return rows;
    }) as never);

    expect((await send(operator, order.id, { key })).status).toBe(200);
    expect(await proofRows(order.id)).toHaveLength(1);
  });
});

describe('the earlier proofs', () => {
  it('lists them newest first, each with its own files and why it was replaced', async () => {
    const { id, orderNo } = await atPickup();
    expect((await send(driverA, id, { fields: { scanCode: orderNo, scanMethod: 'SCANNED' } })).status).toBe(201);
    await dispatchSets(id, 'AT_PICKUP');
    expect((await send(driverA, id, { fields: { signedByName: 'Second Person', itemCount: '2' } })).status).toBe(201);
    await dispatchSets(id, 'ASSIGNED', { reason: 'Collected the wrong pallet' });

    const res = await api.get(`/api/consignments/${id}/pod`).set(as(operator));
    expect(res.status).toBe(200);
    expect(res.body.proof).toEqual([]);
    const [newest, oldest] = res.body.earlier;
    expect(res.body.earlier).toHaveLength(2);
    expect(Object.keys(newest).sort()).toEqual(
      [
        'capturedAt',
        'capturedByDriver',
        'expiresInSeconds',
        'gps',
        'id',
        'itemCount',
        'leg',
        'neverCounted',
        'photo',
        'scanCode',
        'scanMethod',
        'signature',
        'signedByName',
        'supersededAt',
        'supersededReason',
      ].sort(),
    );
    expect(newest).toMatchObject({
      leg: 'PICKUP',
      signedByName: 'Second Person',
      itemCount: 2,
      supersededReason: 'Collected the wrong pallet',
      neverCounted: false,
      capturedByDriver: { id: ref.driverId, name: 'Test Driver' },
    });
    expect(oldest).toMatchObject({
      signedByName: 'Sana Yousaf',
      scanCode: orderNo,
      supersededReason: 'Corrected by dispatch',
    });

    // Four files, none written over another, and all of them still there.
    expect(await filesOf(id)).toEqual(pathsOf(await proofRows(id)));
    expect(new Set(await filesOf(id)).size).toBe(4);
  });

  it('keeps the old photo when an admin replaces the files of the current one', async () => {
    const { id } = await atPickup();
    expect((await send(driverA, id)).status).toBe(201);
    await dispatchSets(id, 'AT_PICKUP');
    expect((await send(driverA, id)).status).toBe(201);
    const [archived, current] = await proofRows(id);

    const res = await api
      .put(`/api/consignments/${id}/pod/pickup/files`)
      .set(as(operator))
      .attach('photo', JPEG_1X1, 'photo.jpg')
      .attach('signature', PNG_1X1, 'signature.png');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.proof).toHaveLength(1);
    expect(res.body.proof[0].photo.mime).toBe('image/jpeg');
    expect(res.body.proof[0].replacedAt).not.toBeNull();

    const [archivedNow, currentNow] = await proofRows(id);
    expect(archivedNow).toEqual(archived);
    expect(currentNow!.id).toBe(current!.id);
    expect(currentNow!.photoPath).not.toBe(current!.photoPath);
    expect(await filesOf(id)).toEqual(expect.arrayContaining(pathsOf([archivedNow!, currentNow!])));
  });

  it('has nothing to replace once the only proof is archived', async () => {
    const { id } = await atPickup();
    expect((await send(driverA, id)).status).toBe(201);
    await dispatchSets(id, 'ASSIGNED');
    const res = await api
      .put(`/api/consignments/${id}/pod/pickup/files`)
      .set(as(operator))
      .attach('photo', PNG_1X1, 'photo.png')
      .attach('signature', PNG_1X1, 'signature.png');
    expect(res.status).toBe(404);
  });
});
