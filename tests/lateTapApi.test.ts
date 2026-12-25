import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import { PNG_1X1 } from './helpers/files.js';
import { findWaitWindows } from '../src/modules/invoices/invoices.repository.js';
import { waitsOf } from '../src/modules/invoices/pricing.service.js';

/*
 * The driver works without signal and the phone sends everything later, each step with
 * the time and the place of the tap. Meanwhile dispatch may have changed the order.
 *
 * One day, in minutes from when the driver sets out; the phone gets its signal back at
 * minute 120, which is now:
 *
 *   0 on the way, 10 arrived, 30 signed, 32 on the way to the drop, 60 arrived, 75 delivered
 */

let ref: Reference;
let operator: string;
let driverA: string;
let driverB: string;

const MINUTE = 60_000;
let day = 0;
const at = (minute: number) => new Date(day + minute * MINUTE);
/** Back to minutes, whole ones where the time is one of `at`. */
const minuteOf = (d: Date | null) => (d ? (d.getTime() - day) / MINUTE : null);
/** One millisecond after a step: the first free moment. */
const justAfter = (minute: number) => minute + 1 / MINUTE;

const PICKUP = { lat: 43.6532, lng: -79.3832 };
const DROP = { lat: 43.589, lng: -79.6441 };
const ELSEWHERE = { lat: 43.8561, lng: -79.337 };
const north = (p: typeof PICKUP, metres: number) => ({ ...p, lat: p.lat + metres / 111_195 });

beforeAll(async () => {
  ref = await seedReference();
  operator = await getToken();
  driverA = await getDriverToken(ref.driverId);
  driverB = await getDriverToken(ref.driverBId);
});

beforeEach(async () => {
  await cleanConsignments();
  day = Date.now() - 120 * MINUTE;
});

interface Order {
  id: string;
  orderNo: string;
  clientReference: string | null;
}

const FIXTURE = buildConsignment('unused');

/** An order given to a driver an hour before they set out. */
async function assigned(driverId = ref.driverId, pickup = PICKUP): Promise<Order> {
  const res = await api
    .post('/api/consignments')
    .set(authHeader(operator))
    .send(
      buildConsignment(ref.clientId, {
        sender: { ...FIXTURE.sender, ...pickup },
        receiver: { ...FIXTURE.receiver, ...DROP },
      }),
    );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const done = await api
    .post(`/api/consignments/${id}/assign`)
    .set(authHeader(operator))
    .send({ driverId });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  await prisma.trackingEvent.updateMany({ where: { consignmentId: id }, data: { recordedAt: at(-60) } });
  return prisma.consignment.update({
    where: { id },
    data: { createdAt: at(-60) },
    select: { id: true, orderNo: true, clientReference: true },
  });
}

/** What an operator does with Change status, at that minute of the day. */
async function dispatchSets(
  id: string,
  status: string,
  minute: number,
  extra: Record<string, unknown> = {},
) {
  const before = new Date();
  const res = await api
    .post('/api/consignments/override-status')
    .set(authHeader(operator))
    .send({ consignmentIds: [id], status, reason: 'Corrected by dispatch', ...extra });
  expect(res.body.updated, JSON.stringify(res.body)).toEqual([id]);

  await prisma.trackingEvent.updateMany({
    where: { consignmentId: id, isOverride: true, recordedAt: { gte: before } },
    data: { recordedAt: at(minute) },
  });
  for (const stamp of ['pickedUpAt', 'deliveredAt'] as const) {
    await prisma.consignment.updateMany({
      where: { id, [stamp]: { gte: before } },
      data: { [stamp]: at(minute) },
    });
  }
}

type Step = 'EN_ROUTE_TO_PICKUP' | 'AT_PICKUP' | 'EN_ROUTE_TO_DELIVERY' | 'AT_DELIVERY';
type Leg = 'pickup' | 'delivery';
const STOP = {
  EN_ROUTE_TO_PICKUP: null,
  AT_PICKUP: PICKUP,
  EN_ROUTE_TO_DELIVERY: null,
  AT_DELIVERY: DROP,
} as const;

const fixAt = (where: { lat: number; lng: number }, minute: number) => ({
  ...where,
  accuracyM: 8,
  recordedAt: at(minute).toISOString(),
});

/** One tap, as the queue on the phone sends it: two hours into the day, whenever it was made. */
async function tap(
  orders: Order | Order[],
  status: Step,
  minute: number,
  opts: { token?: string; fix?: Record<string, unknown> | null } = {},
) {
  const where = STOP[status];
  const fix = opts.fix === undefined ? where && fixAt(where, minute) : opts.fix;
  const res = await api
    .post('/api/consignments/status-bulk')
    .set(authHeader(opts.token ?? driverA))
    .send({
      consignmentIds: [orders].flat().map((o) => o.id),
      status,
      occurredAt: at(minute).toISOString(),
      ...(fix ? { fix } : {}),
    });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    updated: Order[];
    alreadyDone?: Order[];
    failed: { id: string; orderNo: string | null; code: string }[];
    counts: Record<string, number>;
  };
}

interface Signed {
  token?: string;
  key?: string;
  fix?: Record<string, unknown> | null;
  occurredAt?: string | null;
}

function sign(o: Order, leg: Leg, minute: number, opts: Signed = {}) {
  const fix = opts.fix === undefined ? fixAt(leg === 'pickup' ? PICKUP : DROP, minute) : opts.fix;
  let req = api
    .post(`/api/consignments/${o.id}/pod/${leg}`)
    .set(authHeader(opts.token ?? driverA))
    .set('Idempotency-Key', opts.key ?? randomUUID())
    .field('signedByName', 'Sana Yousaf')
    .field('itemCount', '3');
  if (opts.occurredAt !== null) req = req.field('occurredAt', opts.occurredAt ?? at(minute).toISOString());
  if (fix) req = req.field('fix', JSON.stringify(fix));
  return req.attach('photo', PNG_1X1, 'photo.png').attach('signature', PNG_1X1, 'signature.png');
}

/** Finish & sign, for a whole load. */
function signLoad(
  orders: Order[],
  minute: number,
  key = randomUUID(),
  scanned: Record<string, string> = {},
) {
  return api
    .post('/api/consignments/pickup-batch')
    .set(authHeader(driverA))
    .set('Idempotency-Key', key)
    .field('signedByName', 'Bilal Shipper')
    .field('note', 'Dock 4')
    .field(
      'orders',
      JSON.stringify(
        orders.map((o) => ({
          consignmentId: o.id,
          itemCount: 3,
          scanCode: scanned[o.id] ?? o.orderNo,
          scanMethod: 'SCANNED',
        })),
      ),
    )
    .field('occurredAt', at(minute).toISOString())
    .field('fix', JSON.stringify(fixAt(PICKUP, minute)))
    .attach('photo', PNG_1X1, 'photo.png')
    .attach('signature', PNG_1X1, 'signature.png');
}

const orderRow = (o: Order) => prisma.consignment.findUniqueOrThrow({ where: { id: o.id } });
const statusOf = async (o: Order) => (await orderRow(o)).status;
const proofsOf = (o: Order) =>
  prisma.proofOfDelivery.findMany({ where: { consignmentId: o.id }, orderBy: { leg: 'asc' } });
const waits = async (o: Order) => waitsOf((await findWaitWindows([o.id])).get(o.id));

/** The order's own history since it was given out, each step with its minute. */
async function timeline(o: Order) {
  const events = await prisma.trackingEvent.findMany({
    where: { consignmentId: o.id, recordedAt: { gt: at(-60) } },
    orderBy: { recordedAt: 'asc' },
  });
  return events.map((e) => [e.isOverride ? `${e.toStatus}, by dispatch` : e.toStatus, minuteOf(e.recordedAt)]);
}

/** Where the driver is NOW: hours later, and far from both stops. */
async function driverIsNow(where: { lat: number; lng: number }, recordedAt = new Date()) {
  const data = { ...where, accuracyM: 8, recordedAt };
  await prisma.driverPosition.upsert({
    where: { driverId: ref.driverId },
    create: { driverId: ref.driverId, ...data },
    update: data,
  });
}

const done = (result: { alreadyDone?: Order[] }) => result.alreadyDone?.map((o) => o.id);

/** The whole day's queue, sent now. Every answer must be one the phone can go on after. */
async function sendTheDay(o: Order, keys = { pickup: randomUUID(), delivery: randomUUID() }) {
  const answers: string[] = [];
  const step = async (status: Step, minute: number) => {
    const r = await tap(o, status, minute);
    expect(r.failed, `${status}: ${JSON.stringify(r.failed)}`).toEqual([]);
    answers.push(r.updated.length ? 'moved' : 'done');
  };
  const proof = async (leg: Leg, minute: number) => {
    const res = await sign(o, leg, minute, { key: keys[leg] });
    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
    answers.push(res.body.savedToHistory ? 'history' : res.status === 200 ? 'repeat' : 'counted');
  };
  await step('EN_ROUTE_TO_PICKUP', 0);
  await step('AT_PICKUP', 10);
  await proof('pickup', 30);
  await step('EN_ROUTE_TO_DELIVERY', 32);
  await step('AT_DELIVERY', 60);
  await proof('delivery', 75);
  return answers;
}

const THE_DAY = [
  ['EN_ROUTE_TO_PICKUP', 0],
  ['AT_PICKUP', 10],
  ['PICKED_UP', 30],
  ['EN_ROUTE_TO_DELIVERY', 32],
  ['AT_DELIVERY', 60],
  ['DELIVERED', 75],
];

/* ===================================================== nothing went wrong */

describe('a day without signal', () => {
  it('is recorded as it happened: every step, the waiting, and where it was signed', async () => {
    const o = await assigned();
    await driverIsNow(ELSEWHERE);

    expect(await sendTheDay(o)).toEqual(['moved', 'moved', 'counted', 'moved', 'moved', 'counted']);

    expect(await timeline(o)).toEqual(THE_DAY);
    const row = await orderRow(o);
    expect([row.status, minuteOf(row.pickedUpAt), minuteOf(row.deliveredAt)]).toEqual(['DELIVERED', 30, 75]);
    expect(await waits(o)).toEqual({ pickup: 20, delivery: 15 });
    expect(await proofsOf(o)).toMatchObject([
      { leg: 'PICKUP', capturedAt: at(30), podLat: PICKUP.lat, podLng: PICKUP.lng, podAccuracyM: 8, podFixAt: at(30), lateAs: null },
      { leg: 'DELIVERY', capturedAt: at(75), podLat: DROP.lat, podLng: DROP.lng, podFixAt: at(75), lateAs: null },
    ]);
  });

  it('can be sent twice, when the answers got lost, and changes nothing', async () => {
    const o = await assigned();
    const keys = { pickup: randomUUID(), delivery: randomUUID() };
    await sendTheDay(o, keys);

    expect(await sendTheDay(o, keys)).toEqual(['done', 'done', 'repeat', 'done', 'done', 'repeat']);
    expect(await timeline(o)).toEqual(THE_DAY);
    expect(await proofsOf(o)).toHaveLength(2);
  });

  it('names every order once, moved or done before, by both its numbers', async () => {
    const [a, b, theirs] = [await assigned(), await assigned(), await assigned(ref.driverBId)];
    await tap(b, 'EN_ROUTE_TO_PICKUP', 0);

    const res = await tap([a, b, theirs], 'EN_ROUTE_TO_PICKUP', 0);
    expect(res).toEqual({
      status: 'EN_ROUTE_TO_PICKUP',
      updated: [a],
      alreadyDone: [b],
      failed: [
        {
          id: theirs.id,
          orderNo: null,
          clientReference: null,
          code: 'FORBIDDEN',
          message: 'This consignment is not assigned to you',
        },
      ],
      counts: { requested: 3, updated: 1, failed: 1 },
    });
  });
});

/* ==================================================== the installed app */

describe('a step without the time of the tap', () => {
  it('is answered as before: a repeat is refused, and nothing is called done', async () => {
    const o = await assigned();
    const send = () =>
      api
        .post('/api/consignments/status-bulk')
        .set(authHeader(driverA))
        .send({ consignmentIds: [o.id], status: 'EN_ROUTE_TO_PICKUP' });
    expect((await send()).body).toEqual({
      status: 'EN_ROUTE_TO_PICKUP',
      updated: [o],
      failed: [],
      counts: { requested: 1, updated: 1, failed: 0 },
    });
    expect((await send()).body).toEqual({
      status: 'EN_ROUTE_TO_PICKUP',
      updated: [],
      failed: [{ ...o, code: 'CONFLICT', message: 'Cannot move from En Route to Pickup to En Route to Pickup' }],
      counts: { requested: 1, updated: 0, failed: 1 },
    });
    expect((await orderRow(o)).updatedAt.getTime()).toBeGreaterThan(at(119).getTime());
  });

  it('and one from an operator is about now, whatever time it names', async () => {
    const o = await assigned();
    const body = await tap(o, 'EN_ROUTE_TO_PICKUP', 0, { token: operator });
    expect(body).not.toHaveProperty('alreadyDone');
    expect((await timeline(o))[0]![1]).toBeGreaterThan(119);

    await tap(o, 'AT_PICKUP', 10, { token: operator });
    const res = await sign(o, 'pickup', 30, { token: operator });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [proof] = await proofsOf(o);
    expect(minuteOf(proof!.capturedAt)).toBeGreaterThan(119);
    // Nor their place: the driver has reported none.
    expect(proof!.podLat).toBeNull();
  });
});

/* ================================================= the phone's own clock */

describe('a time that cannot be right', () => {
  it('is moved to the nearest moment that can, never to now', async () => {
    const o = await assigned();
    // Before the order was even given out.
    await tap(o, 'EN_ROUTE_TO_PICKUP', -90);
    await tap(o, 'AT_PICKUP', 10);
    // Before Arrived.
    await sign(o, 'pickup', 5);
    expect((await timeline(o)).map(([status, minute]) => [status, Number(minute).toFixed(4)])).toEqual([
      ['EN_ROUTE_TO_PICKUP', justAfter(-60).toFixed(4)],
      ['AT_PICKUP', '10.0000'],
      ['PICKED_UP', justAfter(10).toFixed(4)],
    ]);
    expect((await orderRow(o)).pickedUpAt).toEqual((await proofsOf(o))[0]!.capturedAt);
    expect(await waits(o)).toMatchObject({ pickup: 0 });
  });

  it('is not in the future, and neither is the position', async () => {
    const o = await assigned();
    await tap(o, 'EN_ROUTE_TO_PICKUP', 180);
    await tap(o, 'AT_PICKUP', 190);
    await sign(o, 'pickup', 210);
    const now = minuteOf(new Date())!;
    const minutes = (await timeline(o)).map(([, minute]) => minute as number);
    expect(minutes).toHaveLength(3);
    expect([...minutes].sort((a, b) => a - b)).toEqual(minutes);
    for (const m of minutes) expect(m).toBeLessThanOrEqual(now);
    expect(minutes[0]).toBeGreaterThan(119);
    expect(minuteOf((await proofsOf(o))[0]!.podFixAt)).toBeLessThanOrEqual(now);
  });
});

/* ========================================================== the 100 m rule */

describe('the 100 m rule for an arrival sent later', () => {
  const arrive = async (o: Order, fix: Record<string, unknown> | null) => {
    const res = await tap(o, 'AT_PICKUP', 10, { fix });
    return res.failed[0]?.code ?? 'moved';
  };
  const started = async (pickup = PICKUP) => {
    const o = await assigned(ref.driverId, pickup);
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    return o;
  };

  it('goes by where the phone was then, not by where it is now', async () => {
    const [near, far] = [await started(), await started()];
    await driverIsNow(ELSEWHERE);
    expect(await arrive(near, fixAt(north(PICKUP, 90), 10))).toBe('moved');
    await driverIsNow(PICKUP);
    expect(await arrive(far, fixAt(north(PICKUP, 150), 10))).toBe('ARRIVAL_TOO_FAR');
    expect(await statusOf(far)).toBe('EN_ROUTE_TO_PICKUP');

    const event = await prisma.trackingEvent.findFirstOrThrow({
      where: { consignmentId: near.id, toStatus: 'AT_PICKUP' },
    });
    expect(event.note).toBe('Arrived 90 m from pickup (±8 m GPS)');
  });

  it('wants a position from the time of the tap', async () => {
    const o = await started();
    await driverIsNow(PICKUP);
    expect(await arrive(o, fixAt(PICKUP, 7))).toBe('ARRIVAL_NO_FIX');
    expect(await arrive(o, fixAt(PICKUP, 13))).toBe('ARRIVAL_NO_FIX');
    // None at all: the live one is from two hours after it, and says nothing.
    expect(await arrive(o, null)).toBe('ARRIVAL_NO_FIX');
    await driverIsNow(PICKUP, at(11));
    expect(await arrive(o, null)).toBe('moved');
  });

  it("judges every order of one tap at its own stop", async () => {
    const [here, there] = [await started(), await started(ELSEWHERE)];
    const res = await tap([here, there], 'AT_PICKUP', 10);
    expect(res.updated.map((o) => o.id)).toEqual([here.id]);
    expect(res.failed).toMatchObject([{ id: there.id, orderNo: there.orderNo, code: 'ARRIVAL_TOO_FAR' }]);
  });
});

/* =============================================== dispatch went on without */

describe('an order dispatch had moved on by hand', () => {
  it('keeps their steps and gets the proofs, and the waiting is billed', async () => {
    const o = await assigned();
    await dispatchSets(o.id, 'DELIVERED', 80);

    expect(await sendTheDay(o)).toEqual(['done', 'done', 'counted', 'done', 'done', 'counted']);

    // Both arrivals are written where they belong. They are what the waiting runs from.
    expect(await timeline(o)).toEqual([
      ['AT_PICKUP', 10],
      ['AT_DELIVERY', 60],
      ['DELIVERED, by dispatch', 80],
    ]);
    const row = await orderRow(o);
    expect([row.status, minuteOf(row.pickedUpAt), minuteOf(row.deliveredAt)]).toEqual(['DELIVERED', 80, 80]);
    expect((await proofsOf(o)).map((p) => [p.leg, minuteOf(p.capturedAt), p.supersededAt])).toEqual([
      ['PICKUP', 30, null],
      ['DELIVERY', 75, null],
    ]);
    expect(await waits(o)).toEqual({ pickup: 20, delivery: 15 });
    // And once more, after lost answers: the arrivals are there already.
    await tap(o, 'AT_PICKUP', 10);
    await tap(o, 'AT_DELIVERY', 60);
    expect(await timeline(o)).toHaveLength(3);
  });

  it("times a proof no later than dispatch's own time for the stop", async () => {
    const o = await assigned();
    await dispatchSets(o.id, 'DELIVERED', 65);
    await sendTheDay(o);
    expect((await proofsOf(o)).map((p) => minuteOf(p.capturedAt))).toEqual([30, 65]);
    expect(await waits(o)).toEqual({ pickup: 20, delivery: 5 });
  });

  it('gets no arrival from far away, and the step is still done', async () => {
    const o = await assigned();
    await dispatchSets(o.id, 'DELIVERED', 80);
    const res = await tap(o, 'AT_PICKUP', 10, { fix: fixAt(ELSEWHERE, 10) });
    expect(done(res)).toEqual([o.id]);
    expect(await timeline(o)).toEqual([['DELIVERED, by dispatch', 80]]);
  });

  it('goes on from the step dispatch helped with', async () => {
    const o = await assigned();
    await dispatchSets(o.id, 'AT_PICKUP', 20);
    expect(await sendTheDay(o)).toEqual(['done', 'done', 'counted', 'moved', 'moved', 'counted']);
    expect(await statusOf(o)).toBe('DELIVERED');
    // Dispatch's own arrival is the one that counts.
    expect(await waits(o)).toEqual({ pickup: 10, delivery: 15 });
  });

  it('keeps a second signature for a stop dispatch had filled from an earlier visit', async () => {
    const o = await assigned();
    await sendTheDay(o);
    await prisma.trackingEvent.deleteMany({ where: { consignmentId: o.id, toStatus: 'AT_PICKUP' } });
    await dispatchSets(o.id, 'ASSIGNED', 78);
    // The driver goes again, without signal, and signs at 85. Dispatch, not knowing, uses the first one.
    await dispatchSets(o.id, 'PICKED_UP', 90, { useEarlierProofs: true });

    const res = await sign(o, 'pickup', 85);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ savedToHistory: true });
  });
});

/* ================================================ dispatch took it back */

describe('an order dispatch had moved back', () => {
  it('is not moved again by what was tapped before, and keeps that proof as history', async () => {
    const o = await assigned();
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await dispatchSets(o.id, 'ASSIGNED', 40);
    const before = await timeline(o);

    // Start would be a legal step from Assigned. It must not undo the correction.
    expect(done(await tap(o, 'EN_ROUTE_TO_PICKUP', 0))).toEqual([o.id]);
    expect(done(await tap(o, 'AT_PICKUP', 10))).toEqual([o.id]);
    const signed = await sign(o, 'pickup', 30);
    expect(signed.status, JSON.stringify(signed.body)).toBe(201);
    expect(signed.body).toMatchObject({ savedToHistory: true });
    expect(done(await tap(o, 'EN_ROUTE_TO_DELIVERY', 32))).toEqual([o.id]);

    expect(await statusOf(o)).toBe('ASSIGNED');
    expect(await timeline(o)).toEqual(before);
    const [proof] = await proofsOf(o);
    expect(proof).toMatchObject({ lateAs: 'HISTORY', capturedAt: at(30), podLat: PICKUP.lat });
    expect(proof!.supersededAt).not.toBeNull();

    // What the driver did after it is a person's to decide: refused, and kept on the phone.
    const arrived = await tap(o, 'AT_DELIVERY', 60);
    expect(arrived.failed).toMatchObject([{ id: o.id, orderNo: o.orderNo, code: 'CONFLICT' }]);
    expect((await sign(o, 'delivery', 75)).status).toBe(409);
  });

  it('to the stop itself waits for a new proof, and the old one does not pass for it', async () => {
    const o = await assigned();
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await tap(o, 'AT_PICKUP', 10);
    await dispatchSets(o.id, 'PICKED_UP', 35);
    await dispatchSets(o.id, 'AT_PICKUP', 40);

    expect((await sign(o, 'pickup', 30)).body).toMatchObject({ savedToHistory: true });
    expect(await statusOf(o)).toBe('AT_PICKUP');

    const again = await sign(o, 'pickup', 50);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).not.toHaveProperty('savedToHistory');
    const row = await orderRow(o);
    expect([row.status, minuteOf(row.pickedUpAt)]).toEqual(['PICKED_UP', 50]);
  });

  it('or closed off is answered for everything, also once it was restarted', async () => {
    const o = await assigned();
    await dispatchSets(o.id, 'CANCELLED', 20);
    expect(await sendTheDay(o)).toEqual(['done', 'done', 'history', 'done', 'done', 'history']);
    expect(await statusOf(o)).toBe('CANCELLED');

    const restarted = await assigned();
    await dispatchSets(restarted.id, 'CANCELLED', 20);
    await dispatchSets(restarted.id, 'ASSIGNED', 100);
    expect(await sendTheDay(restarted)).toEqual(['done', 'done', 'history', 'done', 'done', 'history']);
    expect(await statusOf(restarted)).toBe('ASSIGNED');
    expect(await timeline(restarted)).toHaveLength(2);
  });

  it('or given to another driver is answered to the one who had it, and to nobody else', async () => {
    const [o, never] = [await assigned(), await assigned(ref.driverBId)];
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await dispatchSets(o.id, 'ASSIGNED', 20, { driverId: ref.driverBId, driverForAll: true });

    const res = await tap([o, never], 'AT_PICKUP', 10);
    expect(res.alreadyDone).toEqual([o]);
    expect(res.failed).toMatchObject([{ id: never.id, orderNo: null, code: 'FORBIDDEN' }]);

    // The new driver was there before the first one's phone came back.
    await tap(o, 'EN_ROUTE_TO_PICKUP', 25, { token: driverB });
    await tap(o, 'AT_PICKUP', 50, { token: driverB });
    const late = await sign(o, 'pickup', 15);
    expect(late.body).toEqual({ proof: [], replayed: false, savedToHistory: true });
    expect((await proofsOf(o))[0]).toMatchObject({ capturedByDriverId: ref.driverId, capturedAt: at(15) });

    expect((await sign(o, 'pickup', 55, { token: driverB })).status).toBe(201);
    expect(await waits(o)).toMatchObject({ pickup: 5 });
  });

  it('bills the waiting of the old proof once dispatch uses it, if the phone said when it was signed', async () => {
    const orders = [await assigned(), await assigned(), await assigned()];
    const [single, load, untimed] = orders as [Order, Order, Order];
    await tap(orders, 'EN_ROUTE_TO_PICKUP', 0);
    await tap(orders, 'AT_PICKUP', 10);
    for (const o of orders) await dispatchSets(o.id, 'CANCELLED', 40);

    expect((await sign(single, 'pickup', 30)).body).toMatchObject({ savedToHistory: true });
    expect((await signLoad([load], 30)).body.savedToHistory).toEqual([load]);
    expect((await sign(untimed, 'pickup', 30, { occurredAt: null })).body).toMatchObject({ savedToHistory: true });

    for (const o of orders) await dispatchSets(o.id, 'PICKED_UP', 90, { useEarlierProofs: true });
    expect((await proofsOf(single))[0]).toMatchObject({ supersededAt: null, capturedAt: at(30) });
    expect(await waits(single)).toMatchObject({ pickup: 20 });
    expect(await waits(load)).toMatchObject({ pickup: 20 });
    // An older app: nobody knows when, so nothing is charged.
    expect(await waits(untimed)).toMatchObject({ pickup: 0 });
  });

  it('while nobody had started, and given out again, still takes the steps', async () => {
    const o = await assigned();
    const path = `/api/consignments/${o.id}/assign`;
    expect((await api.delete(path).set(authHeader(operator))).status).toBe(200);
    const again = await api.post(path).set(authHeader(operator)).send({ driverId: ref.driverId });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(await sendTheDay(o)).toEqual(['moved', 'moved', 'counted', 'moved', 'moved', 'counted']);
  });
});

/* ============================================ dispatch edited it meanwhile */

describe('an order whose numbers dispatch changed before the server heard of the start', () => {
  /** On the driver's phone with the numbers its parcel carries, and changed since. */
  async function edited(): Promise<Order> {
    const { id, orderNo } = await assigned();
    const item = await prisma.item.findFirstOrThrow({ where: { consignmentId: id } });
    await prisma.item.update({ where: { id: item.id }, data: { barcode: 'ITEM-7' } });
    await prisma.consignment.update({ where: { id }, data: { clientReference: `OLD-${orderNo}` } });
    const res = await api
      .put(`/api/consignments/${id}`)
      .set(authHeader(operator))
      .send({
        clientReference: `NEW-${orderNo}`,
        items: [{ id: item.id, description: item.description, qty: item.qty, barcode: 'ITEM-8' }],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { id, orderNo, clientReference: `NEW-${orderNo}` };
  }

  it('takes the load that was scanned with the old ones, and is not logged as a started one', async () => {
    const orders = [await edited(), await edited(), await edited()];
    const [byReference, byPiece, byItem] = orders as [Order, Order, Order];
    await tap(orders, 'EN_ROUTE_TO_PICKUP', 0);
    await tap(orders, 'AT_PICKUP', 10);

    const res = await signLoad(orders, 30, randomUUID(), {
      [byReference.id]: `OLD-${byReference.orderNo}`,
      [byPiece.id]: `OLD-${byPiece.orderNo}-001`,
      [byItem.id]: 'ITEM-7',
    });
    expect(res.body.failed).toEqual([]);
    expect(res.body.pickedUp.map((o: Order) => o.id)).toEqual(orders.map((o) => o.id));
    expect(await prisma.consignmentNote.count()).toBe(0);
  });

  it('still refuses a code it never had, and keeps none for an order nobody has', async () => {
    const o = await edited();
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await tap(o, 'AT_PICKUP', 10);
    const res = await signLoad([o], 30, randomUUID(), { [o.id]: 'ITEM-9' });
    expect(res.body.failed).toMatchObject([{ id: o.id, code: 'SCAN_MISMATCH' }]);

    const free = await api
      .post('/api/consignments')
      .set(authHeader(operator))
      .send(buildConsignment(ref.clientId, { clientReference: 'OLD-1' }));
    const path = `/api/consignments/${free.body.id}`;
    await api.put(path).set(authHeader(operator)).send({ clientReference: 'NEW-1' }).expect(200);
    expect((await orderRow(free.body)).formerScanCodes).toEqual([]);
  });
});

/* =============================================== where it was signed */

describe('the place on a proof sent later without one', () => {
  it('is the live position only while that is from around the signature', async () => {
    const [a, b] = [await assigned(), await assigned()];
    await tap([a, b], 'EN_ROUTE_TO_PICKUP', 0);
    await tap([a, b], 'AT_PICKUP', 10);

    await driverIsNow(PICKUP, at(31));
    expect((await sign(a, 'pickup', 30, { fix: null })).status).toBe(201);
    expect((await proofsOf(a))[0]).toMatchObject({ podLat: PICKUP.lat, podFixAt: at(31) });

    await driverIsNow(ELSEWHERE);
    expect((await sign(b, 'pickup', 30, { fix: null })).status).toBe(201);
    expect((await proofsOf(b))[0]).toMatchObject({ podLat: null, podLng: null, podAccuracyM: null, podFixAt: null });
  });

  it('stays the live position for a proof without the time of the tap', async () => {
    const o = await assigned();
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await tap(o, 'AT_PICKUP', 10);
    await driverIsNow(ELSEWHERE);
    expect((await sign(o, 'pickup', 30, { occurredAt: null })).status).toBe(201);
    const [proof] = await proofsOf(o);
    expect(proof!.podLat).toBe(ELSEWHERE.lat);
    expect(minuteOf(proof!.capturedAt)).toBeGreaterThan(119);
  });
});

/* ===================================================== one signature, many */

describe('a load signed without signal', () => {
  it('is one moment and one place, but each order answers for itself', async () => {
    const orders = [await assigned(), await assigned(), await assigned(), await assigned(), await assigned()];
    const [plain, dispatched, passed, undone, cancelled] = orders as [Order, Order, Order, Order, Order];
    await driverIsNow(ELSEWHERE);
    await tap(orders, 'EN_ROUTE_TO_PICKUP', 0);
    await dispatchSets(dispatched.id, 'AT_PICKUP', 35);
    await dispatchSets(passed.id, 'PICKED_UP', 25);
    await dispatchSets(undone.id, 'ASSIGNED', 40);
    await dispatchSets(cancelled.id, 'CANCELLED', 40);

    const arrived = await tap(orders, 'AT_PICKUP', 10);
    expect(arrived.updated.map((o) => o.id)).toEqual([plain.id]);
    expect(done(arrived)).toEqual([dispatched.id, passed.id, undone.id, cancelled.id]);

    const key = randomUUID();
    const res = await signLoad(orders, 30, key);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.failed).toEqual([]);
    expect(res.body.pickedUp.map((o: Order) => o.id)).toEqual([plain.id, dispatched.id, passed.id]);
    expect(res.body.savedToHistory.map((o: Order) => o.id)).toEqual([undone.id, cancelled.id]);

    const timed = async (o: Order) => {
      const [proof, ...rest] = await proofsOf(o);
      expect(rest).toEqual([]);
      expect(proof).toMatchObject({ podLat: PICKUP.lat, podFixAt: at(30) });
      return [proof!.capturedAt, proof!.lateAs, (await orderRow(o)).pickedUpAt];
    };
    const after35 = new Date(at(35).getTime() + 1);
    expect(await timed(plain)).toEqual([at(30), null, at(30)]);
    // Dispatch says the driver came at 35: the signature cannot be from before that.
    expect(await timed(dispatched)).toEqual([after35, null, after35]);
    expect(await timed(passed)).toEqual([at(25), null, at(25)]);
    expect(await timed(undone)).toEqual([at(30), 'HISTORY', null]);
    expect(await timed(cancelled)).toEqual([at(30), 'HISTORY', null]);

    expect(await waits(plain)).toMatchObject({ pickup: 20 });
    expect(await waits(passed)).toMatchObject({ pickup: 15 });
    expect((await timeline(plain)).at(-1)).toEqual(['PICKED_UP', 30]);

    // A repeat says the same, and stores nothing.
    const again = await signLoad(orders, 30, key);
    expect(again.body.pickedUp).toEqual([plain, dispatched, passed].map((o) => ({ ...o, replayed: true })));
    expect(again.body.savedToHistory).toEqual(res.body.savedToHistory);
    expect(await prisma.proofOfDelivery.count()).toBe(5);
  });
});

/* ============================================================== paperwork */

describe('paperwork signed without signal', () => {
  const requireSignature = (o: Order) =>
    prisma.orderDocument.create({
      data: {
        consignmentId: o.id,
        kind: 'BILL_OF_LADING',
        path: `${o.id}/bol.pdf`,
        mime: 'application/pdf',
        bytes: 10,
        signAtPickup: true,
      },
    });
  const signPaper = (o: Order, minute: number, fields: Record<string, string> = {}) => {
    let req = api
      .post(`/api/consignments/${o.id}/documents/bill-of-lading/sign/pickup`)
      .set(authHeader(driverA))
      .field('occurredAt', at(minute).toISOString());
    for (const [name, value] of Object.entries(fields)) req = req.field(name, value);
    return req.attach('signature', PNG_1X1, 'signature.png');
  };
  const signatures = () =>
    prisma.orderDocumentSignature.findMany({
      orderBy: { capturedAt: 'asc' },
      select: { capturedAt: true, supersededAt: true, signerName: true },
    });

  it('carries the time it was signed, which is printed on it', async () => {
    const o = await assigned();
    await requireSignature(o);
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await tap(o, 'AT_PICKUP', 10);
    const res = await signPaper(o, 28);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await signatures()).toEqual([{ capturedAt: at(28), supersededAt: null, signerName: null }]);
    expect((await sign(o, 'pickup', 30)).status).toBe(201);
    expect(await statusOf(o)).toBe('PICKED_UP');
  });

  it("comes with the signer's name, as the phone sends it", async () => {
    const o = await assigned();
    await requireSignature(o);
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await tap(o, 'AT_PICKUP', 10);
    const res = await signPaper(o, 28, { signerName: 'Sana Yousaf' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await signatures()).toEqual([{ capturedAt: at(28), supersededAt: null, signerName: 'Sana Yousaf' }]);
  });

  it('follows its proof into history when the order was moved back since', async () => {
    const o = await assigned();
    await requireSignature(o);
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await dispatchSets(o.id, 'ASSIGNED', 40);

    expect((await signPaper(o, 28)).status).toBe(200);
    expect((await sign(o, 'pickup', 30)).body).toMatchObject({ savedToHistory: true });
    const [paper] = await signatures();
    const [proof] = await proofsOf(o);
    expect(paper).toMatchObject({ capturedAt: at(28) });
    expect(paper!.supersededAt).toEqual(proof!.supersededAt);
  });

  it('stays with an order dispatch had moved past the stop', async () => {
    const o = await assigned();
    await requireSignature(o);
    await dispatchSets(o.id, 'PICKED_UP', 35);
    await tap(o, 'AT_PICKUP', 10);
    expect((await signPaper(o, 28)).status).toBe(200);
    expect((await sign(o, 'pickup', 30)).status).toBe(201);
    expect(await signatures()).toEqual([{ capturedAt: at(28), supersededAt: null, signerName: null }]);
    expect(await waits(o)).toMatchObject({ pickup: 20 });
  });
});

/* ===================================================== the phone's request */

describe('a proof with every field the phone has', () => {
  it('is taken', async () => {
    const o = await assigned();
    await tap(o, 'EN_ROUTE_TO_PICKUP', 0);
    await tap(o, 'AT_PICKUP', 10);
    const res = await sign(o, 'pickup', 30)
      .field('note', 'Side door')
      .field('scanCode', o.orderNo)
      .field('scanMethod', 'SCANNED');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await proofsOf(o))[0]).toMatchObject({ capturedAt: at(30), scanMethod: 'SCANNED' });
  });

  it('and one field more is refused, on all three uploads', async () => {
    const o = await assigned();
    const paper = api
      .post(`/api/consignments/${o.id}/documents/bill-of-lading/sign/pickup`)
      .set(authHeader(driverA))
      .field('signerName', 'Sana Yousaf')
      .field('occurredAt', at(30).toISOString())
      .field('extra', '1')
      .attach('signature', PNG_1X1, 'signature.png');
    const proof = sign(o, 'pickup', 30)
      .field('note', 'Side door')
      .field('scanCode', o.orderNo)
      .field('scanMethod', 'SCANNED')
      .field('capturedByDriverId', ref.driverId)
      .field('extra', '1');
    const load = signLoad([o], 30).field('extra', '1');

    for (const res of [await paper, await proof, await load]) {
      expect(res.status, JSON.stringify(res.body)).toBe(400);
    }
    expect(await prisma.proofOfDelivery.count()).toBe(0);
  });
});
