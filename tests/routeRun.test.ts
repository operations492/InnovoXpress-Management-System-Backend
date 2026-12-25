import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { Prisma } from '@prisma/client';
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
import { buildConsignment } from './helpers/factory.js';
import { PNG_1X1 } from './helpers/files.js';
import { supabase, POD_BUCKET } from '../src/config/supabase.js';

/*
 * Route Run — HTTP behaviour against a real database and real Storage.
 *
 *   POST /api/consignments/status-bulk     the manual steps for many orders
 *   POST /api/consignments/pickup-batch    one signature + photo, a proof per order
 *   POST /api/consignments/:id/pod/:leg    the single proof, now with a scan
 *   GET  /api/routes/me                    the fields the phone runs the route on
 *   GET  /api/consignments/labels.pdf      a route's labels in one PDF
 *
 * ⚠️ DESTRUCTIVE. Like every DB suite here this TRUNCATES consignments, proofs and
 * routes, writes to the `pod` Storage bucket and creates real Supabase Auth logins.
 * It must ONLY be run by the user, by hand, against a SCRATCH Supabase project
 * (`.env.test`) — never against the shared team database, and never as part of an
 * unattended `npm test`.
 *
 * No routing engine is needed: the route under test is written straight into the
 * database and then Sent through the API, which makes no Google call.
 *
 * The arrival geofence is met the honest way: every order is pinned (collected at
 * START, dropped at DROPS[0] unless a test says otherwise) and the driver's live
 * position is written onto the stop just before each arrival a driver marks.
 */

let ref: Reference;
let adminToken: string;
let operatorToken: string;
let driverToken: string;
let driverBToken: string;
const createdIds: string[] = [];
const batchIds = new Set<string>();

/** A depot in south-west Lahore, and drops across the city. */
const START = { lat: 31.4183, lng: 74.1725, label: 'Sundar Depot' };
const DROPS = [
  { lat: 31.5204, lng: 74.3587 },
  { lat: 31.4697, lng: 74.3294 },
  { lat: 31.5497, lng: 74.3436 },
  { lat: 31.48, lng: 74.26 },
];
/** A saved road line, as `[lat, lng]` pairs. */
const LINE: [number, number][] = [
  [31.4183, 74.1725],
  [31.4697, 74.3294],
  [31.5204, 74.3587],
  [31.5497, 74.3436],
];
const OTHER_LINE: [number, number][] = [
  [31.4183, 74.1725],
  [31.48, 74.26],
];

/** The fixture carries two item lines, qty 1 and qty 2 — three pieces in total. */
const FIXTURE_PIECES = 3;
const FIXTURE_ITEM_CODES = ['LKA001450097', 'LKA001450626'];
const FIXTURE_RECEIVER_PHONE = '+92 300 4471129';

/**
 * A driver's AT_PICKUP / AT_DELIVERY is refused without a pin on the stop
 * (ARRIVAL_NO_PIN), so every order here carries both. One pair of pins for all of
 * them also keeps the billable-distance lookup on a single cache key.
 */
const FIXTURE = buildConsignment('unused');
const PINNED_STOPS = {
  sender: { ...FIXTURE.sender, lat: START.lat, lng: START.lng },
  receiver: { ...FIXTURE.receiver, ...DROPS[0] },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MISSING_ID = 'ckzzzzzzzzzzzzzzzzzzzzzzz';

beforeAll(async () => {
  ref = await seedReference();
  adminToken = await getToken();
  operatorToken = (
    await ensureConsoleUser({
      email: `route-run-ops@${TEST_DOMAIN}`,
      name: 'Route Run Operator',
      role: 'operator',
    })
  ).token;
  driverToken = await getDriverToken(ref.driverId);
  driverBToken = await getDriverToken(ref.driverBId);
});

beforeEach(async () => {
  await cleanConsignments();
  await prisma.route.deleteMany({});
  await prisma.driver.updateMany({
    where: { id: { in: [ref.driverId, ref.driverBId] } },
    data: { active: true, onShift: true },
  });
});

afterEach(async () => {
  const proofs = await prisma.proofOfDelivery.findMany({ select: { batchId: true } });
  for (const { batchId } of proofs) if (batchId) batchIds.add(batchId);
});

afterAll(async () => {
  await prisma.route.deleteMany({ where: { driverId: { in: [ref.driverId, ref.driverBId] } } });
  // Storage is not transactional: sweep every object a proof here may have written.
  // The folders are listed, not the names guessed: every attempt gets its own file name.
  for (const folder of [
    ...createdIds.flatMap((id) => [`${id}/PICKUP`, `${id}/DELIVERY`]),
    ...[...batchIds].map((id) => `batch-${id}/PICKUP`),
  ]) {
    const { data } = await supabase.storage.from(POD_BUCKET).list(folder);
    if (data?.length) {
      await supabase.storage.from(POD_BUCKET).remove(data.map((f) => `${folder}/${f.name}`));
    }
  }
});

const asAdmin = () => authHeader(adminToken);
const asOperator = () => authHeader(operatorToken);
const asDriver = () => authHeader(driverToken);
const asDriverB = () => authHeader(driverBToken);

type Order = { id: string; orderNo: string };

async function newOrder(overrides: Record<string, unknown> = {}): Promise<Order> {
  const res = await api
    .post('/api/consignments')
    .set(asAdmin())
    .send(buildConsignment(ref.clientId, { ...PINNED_STOPS, ...overrides }));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  createdIds.push(id);
  const row = await prisma.consignment.findUniqueOrThrow({
    where: { id },
    select: { orderNo: true },
  });
  return { id, orderNo: row.orderNo as string };
}

async function assignedOrder(
  driverId = ref.driverId,
  overrides: Record<string, unknown> = {},
): Promise<Order> {
  const o = await newOrder(overrides);
  const res = await api
    .post(`/api/consignments/${o.id}/assign`)
    .set(asAdmin())
    .send({ driverId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return o;
}

const statusBulk = (
  consignmentIds: string[],
  status: string,
  headers = asDriver(),
  extra: Record<string, unknown> = {},
) =>
  api
    .post('/api/consignments/status-bulk')
    .set(headers)
    .send({ consignmentIds, status, ...extra });

/**
 * Put the driver's live position on a stop, fresh, as the phone's pings would.
 * The arrival geofence reads `driver_positions`, which cleanConsignments() empties
 * before every test.
 */
async function driverAt(at: { lat: number; lng: number }, driverId = ref.driverId) {
  const recordedAt = new Date();
  await prisma.driverPosition.upsert({
    where: { driverId },
    create: { driverId, lat: at.lat, lng: at.lng, accuracyM: 8, recordedAt },
    update: { lat: at.lat, lng: at.lng, accuracyM: 8, recordedAt },
  });
}

/** Start route, then Arrived at pickup — both as the driver, through status-bulk. */
async function atPickup(ids: string[], headers = asDriver()) {
  for (const status of ['EN_ROUTE_TO_PICKUP', 'AT_PICKUP']) {
    // Every pickup pin here is START, so one fix there clears the fence for all.
    if (status === 'AT_PICKUP') await driverAt(START);
    const res = await statusBulk(ids, status, headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.counts.failed, JSON.stringify(res.body.failed)).toBe(0);
  }
}

interface BatchOrder {
  consignmentId: string;
  itemCount?: number;
  scanCode: string;
  scanMethod: string;
  note?: string;
}

function pickupBatch(
  orders: BatchOrder[],
  key: string | null,
  opts: { headers?: Record<string, string>; files?: boolean; fields?: Record<string, string> } = {},
) {
  let req = api.post('/api/consignments/pickup-batch').set(opts.headers ?? asDriver());
  if (key) req = req.set('Idempotency-Key', key);
  req = req.field('signedByName', 'Warehouse Lead').field('orders', JSON.stringify(orders));
  for (const [k, v] of Object.entries(opts.fields ?? {})) req = req.field(k, v);
  if (opts.files === false) return req;
  return req.attach('photo', PNG_1X1, 'photo.png').attach('signature', PNG_1X1, 'signature.png');
}

const statusOf = async (id: string) =>
  (await prisma.consignment.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

/* ============================================================ status-bulk */

describe('POST /api/consignments/status-bulk', () => {
  it("moves the driver's own order and refuses another driver's, without telling them apart from a missing id", async () => {
    const mine = await assignedOrder(ref.driverId);
    const theirs = await assignedOrder(ref.driverBId);

    const res = await statusBulk([mine.id, theirs.id, MISSING_ID], 'EN_ROUTE_TO_PICKUP');

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('EN_ROUTE_TO_PICKUP');
    expect(res.body.counts).toEqual({ requested: 3, updated: 1, failed: 2 });
    // Nobody typed an External ID, so our own number stands in that column too.
    expect(res.body.updated).toEqual([
      { id: mine.id, orderNo: mine.orderNo, clientReference: mine.orderNo },
    ]);

    const byId = new Map(
      (res.body.failed as { id: string; orderNo: string | null; code: string; message: string }[]).map(
        (f) => [f.id, f],
      ),
    );
    // Same answer for "someone else's" and "does not exist": no probing, no order number leaked.
    for (const id of [theirs.id, MISSING_ID]) {
      expect(byId.get(id)).toEqual({
        id,
        orderNo: null,
        clientReference: null,
        code: 'FORBIDDEN',
        message: 'This consignment is not assigned to you',
      });
    }

    expect(await statusOf(mine.id)).toBe('EN_ROUTE_TO_PICKUP');
    expect(await statusOf(theirs.id)).toBe('ASSIGNED');
  });

  it('refuses every id for a driver with nothing of theirs in the list', async () => {
    const theirs = await assignedOrder(ref.driverBId);
    const res = await statusBulk([theirs.id], 'EN_ROUTE_TO_PICKUP', asDriver());
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ requested: 1, updated: 0, failed: 1 });
    expect(res.body.failed[0].code).toBe('FORBIDDEN');
  });

  it('gives a driver login with no roster entry nothing, not even the orders nobody has', async () => {
    const nobodys = await newOrder();
    const { token } = await ensureConsoleUser({
      email: `no-roster@${TEST_DOMAIN}`,
      name: 'No Roster',
      role: 'driver' as never,
    });
    const res = await statusBulk([nobodys.id], 'EN_ROUTE_TO_PICKUP', authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.failed).toMatchObject([{ id: nobodys.id, orderNo: null, code: 'FORBIDDEN' }]);
  });

  it('counts a repeated id once', async () => {
    const mine = await assignedOrder();
    const res = await statusBulk([mine.id, mine.id], 'EN_ROUTE_TO_PICKUP');
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ requested: 1, updated: 1, failed: 0 });
  });

  it("reports a step the lifecycle forbids on the driver's own order, with its order number", async () => {
    const mine = await assignedOrder();
    const res = await statusBulk([mine.id], 'AT_DELIVERY');
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ requested: 1, updated: 0, failed: 1 });
    expect(res.body.failed[0].id).toBe(mine.id);
    expect(res.body.failed[0].orderNo).toBe(mine.orderNo);
    expect(res.body.failed[0].code).toBeTruthy();
    expect(res.body.failed[0].message).toBeTruthy();
    expect(await statusOf(mine.id)).toBe('ASSIGNED');
  });

  it("lets an operator move any driver's orders", async () => {
    const a = await assignedOrder(ref.driverId);
    const b = await assignedOrder(ref.driverBId);
    const res = await statusBulk([a.id, b.id], 'EN_ROUTE_TO_PICKUP', asOperator());
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ requested: 2, updated: 2, failed: 0 });
    expect(await statusOf(a.id)).toBe('EN_ROUTE_TO_PICKUP');
    expect(await statusOf(b.id)).toBe('EN_ROUTE_TO_PICKUP');
  });

  it('names what it moved and what it refused by both numbers, in the order asked', async () => {
    const [a, b, c] = [
      await assignedOrder(ref.driverId, { clientReference: 'PO-1' }),
      await assignedOrder(ref.driverId, { clientReference: 'PO-2' }),
      await assignedOrder(ref.driverId, { clientReference: 'PO-3' }),
    ];
    await statusBulk([b.id], 'EN_ROUTE_TO_PICKUP');

    const res = await statusBulk([c.id, b.id, a.id], 'EN_ROUTE_TO_PICKUP');

    expect(res.body.updated).toEqual([
      { id: c.id, orderNo: c.orderNo, clientReference: 'PO-3' },
      { id: a.id, orderNo: a.orderNo, clientReference: 'PO-1' },
    ]);
    expect(res.body.failed).toEqual([
      {
        id: b.id,
        orderNo: b.orderNo,
        clientReference: 'PO-2',
        code: 'CONFLICT',
        message: 'Cannot move from En Route to Pickup to En Route to Pickup',
      },
    ]);
  });

  it("fences each order at its own stop: the ones here arrive, the other one is refused", async () => {
    const here = [await assignedOrder(), await assignedOrder()];
    const elsewhere = await assignedOrder(ref.driverId, {
      sender: { ...FIXTURE.sender, ...DROPS[2] },
    });
    const noPin = await assignedOrder(ref.driverId, { sender: FIXTURE.sender });
    const ids = [here[0]!.id, elsewhere.id, noPin.id, here[1]!.id];
    await statusBulk(ids, 'EN_ROUTE_TO_PICKUP');

    const silent = await statusBulk(ids, 'AT_PICKUP');
    expect(silent.body.counts.updated).toBe(0);
    expect(silent.body.failed.map((f: { code: string }) => f.code)).toEqual([
      'ARRIVAL_NO_FIX', 'ARRIVAL_NO_FIX', 'ARRIVAL_NO_PIN', 'ARRIVAL_NO_FIX',
    ]);

    await driverAt(START);
    const res = await statusBulk(ids, 'AT_PICKUP', asDriver(), { note: 'Gate 4' });

    expect(res.status).toBe(200);
    expect(res.body.updated.map((u: { id: string }) => u.id)).toEqual(here.map((o) => o.id));
    expect(res.body.failed.map((f: { id: string; code: string }) => [f.id, f.code])).toEqual([
      [elsewhere.id, 'ARRIVAL_TOO_FAR'],
      [noPin.id, 'ARRIVAL_NO_PIN'],
    ]);
    const events = await prisma.trackingEvent.findMany({ where: { toStatus: 'AT_PICKUP' } });
    expect(events.map((e) => e.note)).toEqual(Array(2).fill('Arrived 0 m from pickup (±8 m GPS) · Gate 4'));
    // One step: they arrived together, whatever their number.
    expect(new Set(events.map((e) => e.recordedAt.getTime())).size).toBe(1);
    expect(events.every((e) => e.driverId === ref.driverId && !e.isOverride)).toBe(true);
  });

  it("never fences dispatch, and notes how far each order's own driver was", async () => {
    const [a, b] = [await assignedOrder(ref.driverId), await assignedOrder(ref.driverBId)];
    await statusBulk([a.id, b.id], 'EN_ROUTE_TO_PICKUP', asOperator());
    await driverAt(START, ref.driverId);

    const res = await statusBulk([a.id, b.id], 'AT_PICKUP', asOperator());

    expect(res.body.counts).toEqual({ requested: 2, updated: 2, failed: 0 });
    const noteOf = async (id: string) =>
      (await prisma.trackingEvent.findFirstOrThrow({ where: { consignmentId: id, toStatus: 'AT_PICKUP' } })).note;
    expect(await noteOf(a.id)).toBe('Marked by dispatch — driver was 0 m away (fix 0 min old)');
    expect(await noteOf(b.id)).toBe('Marked by dispatch');
  });

  it('starts a route of 300 orders in one request, well before the phone gives up', async () => {
    const first = await assignedOrder();
    const { id: _, orderNo, ...row } = await prisma.consignment.findUniqueOrThrow({
      where: { id: first.id },
    });
    await prisma.consignment.createMany({
      data: Array.from({ length: 299 }, (__, i) => ({
        ...row,
        orderNo: `${orderNo}-R${i}`,
        clientReference: `ROUTE-${i}`,
      })) as Prisma.ConsignmentCreateManyInput[],
    });
    const ids = (await prisma.consignment.findMany({ select: { id: true } })).map((c) => c.id);
    expect(ids).toHaveLength(300);

    const startedAt = Date.now();
    const res = await statusBulk(ids, 'EN_ROUTE_TO_PICKUP');

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.counts).toEqual({ requested: 300, updated: 300, failed: 0 });
    expect(res.body.updated.map((u: { id: string }) => u.id)).toEqual(ids);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('walks a run from Start route to Arrived at pickup', async () => {
    const a = await assignedOrder();
    const b = await assignedOrder();
    await atPickup([a.id, b.id]);
    expect(await statusOf(a.id)).toBe('AT_PICKUP');
    expect(await statusOf(b.id)).toBe('AT_PICKUP');
  });

  it('records the optional note on each order it moves', async () => {
    const a = await assignedOrder();
    const res = await statusBulk([a.id], 'EN_ROUTE_TO_PICKUP', asDriver(), { note: 'Route started' });
    expect(res.status).toBe(200);
    expect(res.body.counts.updated).toBe(1);
    const events = await prisma.trackingEvent.findMany({
      where: { consignmentId: a.id, toStatus: 'EN_ROUTE_TO_PICKUP' },
      select: { note: true },
    });
    expect(events.map((e) => e.note)).toContain('Route started');
  });

  it('rejects PICKED_UP and DELIVERED with a 400 — those need proof', async () => {
    const mine = await assignedOrder();
    expect((await statusBulk([mine.id], 'PICKED_UP')).status).toBe(400);
    expect((await statusBulk([mine.id], 'DELIVERED')).status).toBe(400);
  });

  it('requires a signed-in caller', async () => {
    const res = await api
      .post('/api/consignments/status-bulk')
      .send({ consignmentIds: ['x'], status: 'AT_PICKUP' });
    expect(res.status).toBe(401);
  });
});

/* =========================================================== pickup-batch */

describe('POST /api/consignments/pickup-batch', () => {
  it('picks up every scanned order with one signature: a proof row each, sharing one batch', async () => {
    const a = await assignedOrder();
    const b = await assignedOrder(ref.driverId, { clientReference: 'EXT-778899' });
    await atPickup([a.id, b.id]);

    const key = 'run-batch-key-0001';
    const res = await pickupBatch(
      [
        { consignmentId: a.id, itemCount: 3, scanCode: `${a.orderNo}-001`, scanMethod: 'SCANNED' },
        // The client reference, typed in lower case: matching is case-insensitive.
        { consignmentId: b.id, itemCount: 2, scanCode: 'ext-778899', scanMethod: 'KEYED' },
      ],
      key,
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.batchId).toMatch(UUID);
    expect(res.body.counts).toEqual({ requested: 2, pickedUp: 2, failed: 0 });
    expect(res.body.failed).toEqual([]);
    const picked = res.body.pickedUp as { id: string; orderNo: string | null; replayed: boolean }[];
    expect(picked.map((p) => p.id).sort()).toEqual([a.id, b.id].sort());
    expect(picked.every((p) => p.replayed === false)).toBe(true);
    expect(picked.find((p) => p.id === a.id)?.orderNo).toBe(a.orderNo);

    const proofs = await prisma.proofOfDelivery.findMany({
      where: { consignmentId: { in: [a.id, b.id] } },
    });
    expect(proofs).toHaveLength(2);
    for (const p of proofs) {
      expect(p.leg).toBe('PICKUP');
      expect(p.batchId).toBe(res.body.batchId);
      expect(p.signedByName).toBe('Warehouse Lead');
      expect(p.idempotencyKey).toBe(`${key}:${p.consignmentId}`);
      // The one photo and signature are stored once, in the batch's own folder.
      expect(p.photoPath.startsWith(`batch-${res.body.batchId}/PICKUP/`)).toBe(true);
      expect(p.signaturePath.startsWith(`batch-${res.body.batchId}/PICKUP/`)).toBe(true);
    }
    expect(new Set(proofs.map((p) => p.photoPath)).size).toBe(1);
    expect(new Set(proofs.map((p) => p.signaturePath)).size).toBe(1);

    const pa = proofs.find((p) => p.consignmentId === a.id)!;
    expect(pa.scanCode).toBe(`${a.orderNo}-001`);
    expect(pa.scanMethod).toBe('SCANNED');
    expect(pa.itemCount).toBe(3);
    const pb = proofs.find((p) => p.consignmentId === b.id)!;
    expect(pb.scanCode).toBe('ext-778899');
    expect(pb.scanMethod).toBe('KEYED');
    expect(pb.itemCount).toBe(2);

    expect(await statusOf(a.id)).toBe('PICKED_UP');
    expect(await statusOf(b.id)).toBe('PICKED_UP');

    // The console's proof panel reads the scan and the batch per leg.
    const pod = await api.get(`/api/consignments/${a.id}/pod`).set(asAdmin());
    expect(pod.status).toBe(200);
    const leg = (pod.body.proof as Record<string, unknown>[]).find((l) => l.leg === 'PICKUP')!;
    expect(leg.scanCode).toBe(`${a.orderNo}-001`);
    expect(leg.scanMethod).toBe('SCANNED');
    expect(leg.batch).toEqual({ id: res.body.batchId, size: 2 });
  });

  it('replays a retry with the same Idempotency-Key instead of failing it', async () => {
    const a = await assignedOrder();
    const b = await assignedOrder();
    await atPickup([a.id, b.id]);
    const orders = [
      { consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'SCANNED' },
      { consignmentId: b.id, itemCount: 3, scanCode: `${b.orderNo}-003`, scanMethod: 'SCANNED' },
    ];
    const key = 'run-batch-retry-0001';

    const first = await pickupBatch(orders, key);
    // Exactly what a phone does when the response is lost on a weak connection.
    const retry = await pickupBatch(orders, key);

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body.batchId).toBe(first.body.batchId);
    expect(retry.body.counts).toEqual({ requested: 2, pickedUp: 2, failed: 0 });
    expect(
      (retry.body.pickedUp as { replayed: boolean }[]).every((p) => p.replayed === true),
    ).toBe(true);

    expect(await prisma.proofOfDelivery.count({ where: { consignmentId: { in: [a.id, b.id] } } })).toBe(
      2,
    );
  });

  it('keeps the batch id when a retry finishes what the first attempt left out', async () => {
    const a = await assignedOrder();
    const b = await assignedOrder();
    await atPickup([a.id, b.id]);
    const key = 'run-batch-partial-0001';

    const first = await pickupBatch(
      [
        { consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'SCANNED' },
        { consignmentId: b.id, itemCount: 3, scanCode: 'NOT-THIS-ONE', scanMethod: 'KEYED' },
      ],
      key,
    );
    expect(first.body.counts).toEqual({ requested: 2, pickedUp: 1, failed: 1 });

    const retry = await pickupBatch(
      [
        { consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'SCANNED' },
        { consignmentId: b.id, itemCount: 3, scanCode: b.orderNo, scanMethod: 'SCANNED' },
      ],
      key,
    );
    expect(retry.status).toBe(200);
    expect(retry.body.batchId).toBe(first.body.batchId);
    const replayed = new Map(
      (retry.body.pickedUp as { id: string; replayed: boolean }[]).map((p) => [p.id, p.replayed]),
    );
    expect(replayed.get(a.id)).toBe(true);
    expect(replayed.get(b.id)).toBe(false);

    const proofs = await prisma.proofOfDelivery.findMany({
      where: { consignmentId: { in: [a.id, b.id] } },
      select: { batchId: true },
    });
    expect(proofs.map((p) => p.batchId)).toEqual([first.body.batchId, first.body.batchId]);
  });

  it('refuses a second pickup under a different key as ALREADY_PICKED_UP', async () => {
    const a = await assignedOrder();
    await atPickup([a.id]);
    const order = { consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'SCANNED' };

    const first = await pickupBatch([order], 'run-batch-key-a');
    expect(first.body.counts.pickedUp).toBe(1);

    const second = await pickupBatch([order], 'run-batch-key-b');
    expect(second.status).toBe(200);
    expect(second.body.batchId).not.toBe(first.body.batchId);
    expect(second.body.counts).toEqual({ requested: 1, pickedUp: 0, failed: 1 });
    expect(second.body.failed[0]).toMatchObject({
      id: a.id,
      orderNo: a.orderNo,
      code: 'ALREADY_PICKED_UP',
    });
    expect(await prisma.proofOfDelivery.count({ where: { consignmentId: a.id } })).toBe(1);
  });

  it("refuses a barcode that is not the order's as SCAN_MISMATCH, and picks up the rest", async () => {
    const a = await assignedOrder();
    const b = await assignedOrder();
    const c = await assignedOrder();
    await atPickup([a.id, b.id, c.id]);

    const res = await pickupBatch(
      [
        // Another order's docket.
        { consignmentId: a.id, itemCount: 3, scanCode: c.orderNo, scanMethod: 'SCANNED' },
        // A piece number past the order's three pieces.
        { consignmentId: b.id, itemCount: 3, scanCode: `${b.orderNo}-004`, scanMethod: 'SCANNED' },
        { consignmentId: c.id, itemCount: 3, scanCode: `${c.orderNo}-002`, scanMethod: 'SCANNED' },
      ],
      'run-batch-mismatch-0001',
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.counts).toEqual({ requested: 3, pickedUp: 1, failed: 2 });
    expect(res.body.pickedUp.map((p: { id: string }) => p.id)).toEqual([c.id]);

    const failed = new Map(
      (res.body.failed as { id: string; orderNo: string | null; code: string; message: string }[]).map(
        (f) => [f.id, f],
      ),
    );
    for (const o of [a, b]) {
      const f = failed.get(o.id)!;
      expect(f.code).toBe('SCAN_MISMATCH');
      expect(f.orderNo).toBe(o.orderNo);
      expect(f.message).toContain(o.orderNo);
      expect(await statusOf(o.id)).toBe('AT_PICKUP');
      expect(await prisma.proofOfDelivery.count({ where: { consignmentId: o.id } })).toBe(0);
    }
    expect(await statusOf(c.id)).toBe('PICKED_UP');
  });

  it('refuses an order that has not arrived at the pickup as WRONG_STATUS', async () => {
    const a = await assignedOrder();
    const res = await pickupBatch(
      [{ consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'SCANNED' }],
      'run-batch-status-0001',
    );
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ requested: 1, pickedUp: 0, failed: 1 });
    expect(res.body.failed[0]).toMatchObject({ id: a.id, code: 'WRONG_STATUS' });
    expect(await statusOf(a.id)).toBe('ASSIGNED');
  });

  it("refuses another driver's orders and unknown ids identically, storing nothing", async () => {
    const a = await assignedOrder(ref.driverId);
    await atPickup([a.id]);

    const res = await pickupBatch(
      [
        { consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'SCANNED' },
        { consignmentId: MISSING_ID, itemCount: 1, scanCode: 'ANYTHING', scanMethod: 'KEYED' },
      ],
      'run-batch-forbidden-0001',
      { headers: asDriverB() },
    );

    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ requested: 2, pickedUp: 0, failed: 2 });
    for (const f of res.body.failed as { id: string; orderNo: string | null; code: string; message: string }[]) {
      expect(f.code).toBe('FORBIDDEN');
      expect(f.orderNo).toBeNull();
      expect(f.message).toBe('This consignment is not assigned to you');
    }
    expect(await statusOf(a.id)).toBe('AT_PICKUP');
    expect(await prisma.proofOfDelivery.count({ where: { consignmentId: a.id } })).toBe(0);
  });

  it("lets an operator capture a batch on a driver's behalf", async () => {
    const a = await assignedOrder();
    await atPickup([a.id]);
    const res = await pickupBatch(
      [{ consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'KEYED' }],
      'run-batch-operator-0001',
      { headers: asOperator() },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.counts).toEqual({ requested: 1, pickedUp: 1, failed: 0 });
  });

  it('requires an Idempotency-Key header', async () => {
    const a = await assignedOrder();
    await atPickup([a.id]);
    const res = await pickupBatch(
      [{ consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'SCANNED' }],
      null,
    );
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Idempotency-Key header is required');
    expect(await statusOf(a.id)).toBe('AT_PICKUP');
  });

  it('requires the photo and the signature, like a single proof', async () => {
    const a = await assignedOrder();
    await atPickup([a.id]);
    const res = await pickupBatch(
      [{ consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'SCANNED' }],
      'run-batch-nofiles-0001',
      { files: false },
    );
    expect(res.status).toBe(400);
    expect(await statusOf(a.id)).toBe('AT_PICKUP');
  });

  it('rejects a body that fails the schema with a 400', async () => {
    const a = await assignedOrder();
    await atPickup([a.id]);
    const res = await pickupBatch(
      [{ consignmentId: a.id, itemCount: 3, scanCode: a.orderNo, scanMethod: 'GUESSED' }],
      'run-batch-schema-0001',
    );
    expect(res.status).toBe(400);
  });
});

/* =================================================== single proof with a scan */

describe('single delivery proof with a scan', () => {
  /** Drive an order to AT_DELIVERY the way the app does. */
  async function atDelivery(): Promise<Order> {
    const o = await assignedOrder();
    await atPickup([o.id]);
    const picked = await pickupBatch(
      [{ consignmentId: o.id, itemCount: 3, scanCode: o.orderNo, scanMethod: 'SCANNED' }],
      `run-deliver-setup-${o.id}`,
    );
    expect(picked.body.counts?.pickedUp, JSON.stringify(picked.body)).toBe(1);
    const started = await statusBulk([o.id], 'EN_ROUTE_TO_DELIVERY');
    expect(started.body.counts.updated).toBe(1);
    // The default receiver pin is DROPS[0]; the driver has to be there to arrive.
    await driverAt(DROPS[0]);
    const arrived = await api
      .patch(`/api/consignments/${o.id}/status`)
      .set(asDriver())
      .send({ status: 'AT_DELIVERY' });
    expect(arrived.status, JSON.stringify(arrived.body)).toBe(200);
    return o;
  }

  const deliver = (id: string, fields: Record<string, string>) => {
    let req = api.post(`/api/consignments/${id}/pod/delivery`).set(asDriver());
    for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
    return req.attach('photo', PNG_1X1, 'photo.png').attach('signature', PNG_1X1, 'signature.png');
  };

  it('refuses a barcode that is not this order with 409 SCAN_MISMATCH, storing nothing', async () => {
    const o = await atDelivery();

    const res = await deliver(o.id, { scanCode: 'NOT-OURS-123', scanMethod: 'SCANNED' });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.code).toBe('SCAN_MISMATCH');
    expect(res.body.error.message).toContain(o.orderNo);
    expect(await statusOf(o.id)).toBe('AT_DELIVERY');
    expect(
      await prisma.proofOfDelivery.count({ where: { consignmentId: o.id, leg: 'DELIVERY' } }),
    ).toBe(0);
  });

  it('stores the scan with the proof when it matches, outside any batch', async () => {
    const o = await atDelivery();

    const res = await deliver(o.id, {
      signedByName: 'Sana Yousaf',
      scanCode: `${o.orderNo}-002`,
      scanMethod: 'SCANNED',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(o.id)).toBe('DELIVERED');

    const proof = await prisma.proofOfDelivery.findFirstOrThrow({
      where: { consignmentId: o.id, leg: 'DELIVERY' },
    });
    expect(proof.scanCode).toBe(`${o.orderNo}-002`);
    expect(proof.scanMethod).toBe('SCANNED');
    expect(proof.batchId).toBeNull();

    const pod = await api.get(`/api/consignments/${o.id}/pod`).set(asAdmin());
    const leg = (pod.body.proof as Record<string, unknown>[]).find((l) => l.leg === 'DELIVERY')!;
    expect(leg.scanCode).toBe(`${o.orderNo}-002`);
    expect(leg.scanMethod).toBe('SCANNED');
    expect(leg.batch).toBeNull();
  });

  it('refuses a scan method without the code with a 400', async () => {
    const o = await atDelivery();
    const res = await deliver(o.id, { scanMethod: 'KEYED' });
    expect(res.status).toBe(400);
    expect(await statusOf(o.id)).toBe('AT_DELIVERY');
  });
});

/* ============================================================ routes/me */

describe('GET /api/routes/me', () => {
  /** Write a plan straight into the database, then Send it through the API (no Google call). */
  async function sentRoute(ids: string[], line: [number, number][] | null = LINE): Promise<string> {
    const route = await prisma.route.create({
      data: {
        driverId: ref.driverId,
        startLat: START.lat,
        startLng: START.lng,
        startLabel: START.label,
        version: 1,
        ...(line ? { calculatedVersion: 1, calculatedAt: new Date(), plannedLine: line } : {}),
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
    const sent = await api.post(`/api/routes/${route.id}/send`).set(asAdmin());
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return route.id;
  }

  const base = buildConsignment('unused');

  /** Three orders: collected at the route start, ~500 m away, and with no sender pin. */
  async function threeOrders() {
    const atStart = await assignedOrder(ref.driverId, {
      clientReference: 'EXT-778899',
      sender: { ...base.sender, lat: START.lat, lng: START.lng },
      receiver: { ...base.receiver, ...DROPS[0] },
    });
    const elsewhere = await assignedOrder(ref.driverId, {
      sender: { ...base.sender, lat: START.lat + 0.0045, lng: START.lng },
      receiver: { ...base.receiver, ...DROPS[1] },
    });
    const unpinned = await assignedOrder(ref.driverId, {
      // The fixture's own sender, which has no lat/lng (newOrder pins it otherwise).
      sender: base.sender,
      receiver: { ...base.receiver, ...DROPS[2] },
    });
    return { atStart, elsewhere, unpinned };
  }

  it('carries what the phone needs to run the route', async () => {
    const { atStart, elsewhere, unpinned } = await threeOrders();
    await sentRoute([atStart.id, elsewhere.id, unpinned.id]);

    const res = await api.get('/api/routes/me').set(asDriver());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const data = res.body.data;
    expect(data).not.toBeNull();

    expect(data.line).toEqual(LINE);
    expect(data.progress).toEqual({ delivered: 0, total: 3, pickedUp: 0 });
    expect(data.stops).toHaveLength(3);

    const [s1, s2, s3] = data.stops;
    expect(s1).toMatchObject({
      seq: 1,
      consignmentId: atStart.id,
      orderNo: atStart.orderNo,
      status: 'ASSIGNED',
      receiverPhone: FIXTURE_RECEIVER_PHONE,
      pickupMode: 'START',
      sender: {
        name: base.sender.name,
        line1: base.sender.line1,
        city: base.sender.city,
        lat: START.lat,
        lng: START.lng,
      },
      pieces: FIXTURE_PIECES,
      clientReference: 'EXT-778899',
    });
    expect([...s1.itemCodes].sort()).toEqual([...FIXTURE_ITEM_CODES].sort());

    expect(s2).toMatchObject({
      seq: 2,
      consignmentId: elsewhere.id,
      pickupMode: 'ELSEWHERE',
      // Left blank when it was logged, so it holds our own number.
      clientReference: elsewhere.orderNo,
      pieces: FIXTURE_PIECES,
    });

    expect(s3).toMatchObject({
      seq: 3,
      consignmentId: unpinned.id,
      pickupMode: 'UNKNOWN',
      sender: { name: base.sender.name, lat: null, lng: null },
    });
  });

  it('keeps drawing the line it was Sent after the console re-plans', async () => {
    const { atStart, elsewhere } = await threeOrders();
    const routeId = await sentRoute([atStart.id, elsewhere.id]);

    const stored = await prisma.route.findUniqueOrThrow({ where: { id: routeId } });
    expect(stored.sentLine).toEqual(LINE);

    // A later reorder + recalculation in the console, not yet re-sent.
    await prisma.route.update({
      where: { id: routeId },
      data: { version: 2, calculatedVersion: 2, plannedLine: OTHER_LINE },
    });

    const res = await api.get('/api/routes/me').set(asDriver());
    expect(res.status).toBe(200);
    expect(res.body.data.version).toBe(1);
    expect(res.body.data.line).toEqual(LINE);
  });

  it('has no line when the plan was never calculated', async () => {
    const { atStart } = await threeOrders();
    const routeId = await sentRoute([atStart.id], null);

    const stored = await prisma.route.findUniqueOrThrow({ where: { id: routeId } });
    expect(stored.sentLine).toBeNull();

    const res = await api.get('/api/routes/me').set(asDriver());
    expect(res.status).toBe(200);
    expect(res.body.data.line).toBeNull();
  });

  it('falls back to the saved calculation for a route Sent before the line was stored', async () => {
    const { atStart } = await threeOrders();
    const routeId = await sentRoute([atStart.id]);
    await prisma.route.update({ where: { id: routeId }, data: { sentLine: Prisma.DbNull } });

    const same = await api.get('/api/routes/me').set(asDriver());
    expect(same.body.data.line).toEqual(LINE);

    // A calculation for another version is not the order the driver was given.
    await prisma.route.update({ where: { id: routeId }, data: { calculatedVersion: 2 } });
    const other = await api.get('/api/routes/me').set(asDriver());
    expect(other.body.data.line).toBeNull();
  });

  it('counts the run as picked up once the batch pickup lands', async () => {
    const { atStart, elsewhere, unpinned } = await threeOrders();
    await sentRoute([atStart.id, elsewhere.id, unpinned.id]);

    await atPickup([atStart.id]);
    // No sender pin, so the driver's own arrival would be ARRIVAL_NO_PIN and the app
    // sends them to dispatch — who mark it, unfenced.
    await atPickup([unpinned.id], asOperator());
    const picked = await pickupBatch(
      [
        { consignmentId: atStart.id, itemCount: 3, scanCode: `${atStart.orderNo}-001`, scanMethod: 'SCANNED' },
        { consignmentId: unpinned.id, itemCount: 3, scanCode: FIXTURE_ITEM_CODES[0], scanMethod: 'SCANNED' },
      ],
      'run-me-progress-0001',
    );
    expect(picked.body.counts?.pickedUp, JSON.stringify(picked.body)).toBe(2);

    const res = await api.get('/api/routes/me').set(asDriver());
    expect(res.body.data.progress).toEqual({ delivered: 0, total: 3, pickedUp: 2 });
    const statuses = (res.body.data.stops as { consignmentId: string; status: string }[]).map(
      (s) => [s.consignmentId, s.status],
    );
    expect(statuses).toEqual([
      [atStart.id, 'PICKED_UP'],
      [elsewhere.id, 'ASSIGNED'],
      [unpinned.id, 'PICKED_UP'],
    ]);
  });
});

/* ============================================================ labels.pdf */

describe('GET /api/consignments/labels.pdf', () => {
  /** pdfkit leaves the page tree uncompressed, so `/Count` is the page count. */
  const pageCount = (body: Buffer) => {
    const m = /\/Count (\d+)/.exec(body.toString('latin1'));
    return m ? Number(m[1]) : 0;
  };
  const isPdf = (body: Buffer) => body.subarray(0, 5).toString('ascii') === '%PDF-';

  it("prints every order's labels in one PDF for an operator", async () => {
    const a = await assignedOrder();
    const b = await assignedOrder();

    const res = await api
      .get('/api/consignments/labels.pdf')
      .query({ ids: `${b.id},${a.id}` })
      .set(asOperator())
      .responseType('blob');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(isPdf(res.body as Buffer)).toBe(true);
    expect(pageCount(res.body as Buffer)).toBe(2 * FIXTURE_PIECES);
  });

  it('prints a repeated id once', async () => {
    const a = await assignedOrder();
    const res = await api
      .get('/api/consignments/labels.pdf')
      .query({ ids: `${a.id},${a.id}` })
      .set(asOperator())
      .responseType('blob');
    expect(res.status).toBe(200);
    expect(pageCount(res.body as Buffer)).toBe(FIXTURE_PIECES);
  });

  it('refuses a driver with 403', async () => {
    const a = await assignedOrder();
    const res = await api
      .get('/api/consignments/labels.pdf')
      .query({ ids: a.id })
      .set(asDriver());
    expect(res.status).toBe(403);
  });

  it('is a 404 when any id does not exist', async () => {
    const a = await assignedOrder();
    const res = await api
      .get('/api/consignments/labels.pdf')
      .query({ ids: `${a.id},${MISSING_ID}` })
      .set(asOperator());
    expect(res.status).toBe(404);
  });

  it('is a 400 with no ids', async () => {
    const res = await api.get('/api/consignments/labels.pdf').query({ ids: '' }).set(asOperator());
    expect(res.status).toBe(400);
  });

  it('requires a signed-in caller', async () => {
    const res = await api.get('/api/consignments/labels.pdf').query({ ids: 'x' });
    expect(res.status).toBe(401);
  });
});
