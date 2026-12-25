import { randomUUID } from 'node:crypto';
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
import { PNG_1X1 } from './helpers/files.js';
import { checkNow } from '../src/modules/alerts/alerts.checker.js';
import type { DriverRouteDto, RouteDto } from '../src/modules/routes/routes.service.js';
import { addDays, businessToday, dayOf, dayValue } from '../src/utils/businessTime.js';
import { sendPush } from '../src/utils/push.js';

// The call is what we check; no test may reach a real push service.
vi.mock('../src/utils/push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => undefined),
}));

/*
 * A driver's day with several routes, from the operator's click to the phone: the cases
 * of the plan's table that happen AFTER a route was sent. The numbers in the names are
 * those cases. Planning and Add are in routePlanRequest.test.ts, Cancel in
 * routeCancel.test.ts. Every case counts what each driver is told.
 */

const START = { lat: 43.6, lng: -79.6, label: 'Kennedy Rd' };
const HOUR = 3_600_000;
const MINUTE = 60_000;
const NAME = { 'ExponentPushToken[case-ali]': 'Ali', 'ExponentPushToken[case-bilal]': 'Bilal' };

let ref: Reference;
let token: string;
let ali: string;
let bilal: string;
let aliToken: string;
let bilalToken: string;

const auth = () => authHeader(token);
/** The new driver app: the one that shows several routes. */
const phone = (who: string) => ({ ...authHeader(who), 'X-App-Version': '1.1.0' });

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();
  ali = ref.driverId;
  bilal = ref.driverBId;
  aliToken = await getDriverToken(ali);
  bilalToken = await getDriverToken(bilal);
  for (const [driverId, [pushToken, name]] of [
    [ali, Object.entries(NAME)[0]!],
    [bilal, Object.entries(NAME)[1]!],
  ] as const) {
    await prisma.driver.update({ where: { id: driverId }, data: { name } });
    await prisma.user.update({ where: { driverId }, data: { pushToken } });
  }
});

beforeEach(async () => {
  await settle();
  await prisma.route.deleteMany({});
  await prisma.alert.deleteMany({});
  await cleanConsignments();
  await prisma.driver.updateMany({
    where: { id: { in: [ali, bilal] } },
    data: { active: true, onShift: true },
  });
  vi.mocked(sendPush).mockClear();
});

/* ------------------------------------------------------------- helpers */

/** Pushes run detached from the request; give the token lookup time to finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

/** What each driver was told since the last `forget`, as "Ali: Route 1 updated". */
async function told(): Promise<string[]> {
  await settle();
  return vi
    .mocked(sendPush)
    .mock.calls.flatMap(([batch]) => batch)
    .map((m) => `${NAME[m.to as keyof typeof NAME]}: ${m.title}`)
    .sort();
}
const forget = async () => {
  await settle();
  vi.mocked(sendPush).mockClear();
};

let n = 0;

/** `count` unassigned orders, collected at START, each with its own delivery pin. */
async function orders(
  count: number,
  data: Partial<Prisma.ConsignmentUncheckedCreateInput> = {},
): Promise<string[]> {
  const now = Date.now();
  const rows = Array.from({ length: count }, () => {
    n += 1;
    const no = String(n).padStart(5, '0');
    return {
      id: `case-${no}`,
      orderNo: `CAS-${no}`,
      clientReference: `EXT-${no}`,
      clientId: ref.clientId,
      status: 'UNASSIGNED' as ConsignmentStatus,
      senderName: 'Depot',
      senderLine1: '1 Kennedy Rd',
      senderCity: 'Mississauga',
      senderLat: START.lat,
      senderLng: START.lng,
      receiverName: 'Sana',
      receiverLine1: '2 Main St',
      receiverCity: 'Toronto',
      receiverLat: 43.61 + (n % 40) * 0.0125,
      receiverLng: -79.59 + (Math.floor(n / 40) % 40) * 0.0125,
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

/** Assign & route, as the operator's window does it. */
async function planned(consignmentIds: string[], body: Record<string, unknown> = {}) {
  const res = await api
    .post('/api/routes/plan')
    .set(auth())
    .send({
      driverId: ali,
      consignmentIds,
      clientKey: randomUUID(),
      ...(body.routeId ? {} : { start: START }),
      ...body,
    });
  expect(res.status, JSON.stringify(res.body).slice(0, 500)).toBeLessThan(300);
  return res.body;
}

const send = async (routeId: string) => {
  const res = await api.post(`/api/routes/${routeId}/send`).set(auth());
  expect(res.status, JSON.stringify(res.body).slice(0, 500)).toBe(200);
  return res.body.route;
};

/** A route on the driver's phone, and he has been told. */
async function sentRoute(count: number, data?: Parameters<typeof orders>[1], driverId = ali) {
  const ids = await orders(count, data);
  const { id } = await planned(ids, { driverId });
  const { stops, routeNo } = await send(id);
  await forget();
  return { id: id as string, routeNo: routeNo as number, ids: stopIds({ stops }) };
}

const stopIds = (r: { stops: { consignmentId: string }[] }) => r.stops.map((s) => s.consignmentId);

/** What the console shows of a driver, and what the phone does. */
const consoleRoutes = async (driverId = ali) =>
  (await api.get(`/api/routes/driver/${driverId}`).set(auth())).body as {
    routes: RouteDto[];
    nextRouteNo: number;
  };
const consoleRoute = async (id: string, driverId = ali) =>
  (await consoleRoutes(driverId)).routes.find((r) => r.id === id)!;
const phoneRoutes = async (who = aliToken) => {
  const res = await api.get('/api/routes/mine').set(phone(who));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as DriverRouteDto[];
};
const phoneRoute = async (id: string, who = aliToken) =>
  (await phoneRoutes(who)).find((r) => r.id === id)!;
const phoneJobs = async (who = aliToken) => {
  const res = await api.get('/api/drivers/me/consignments').set(phone(who));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.data as { id: string }[]).map((j) => j.id).sort();
};

const order = (id: string) => prisma.consignment.findUniqueOrThrow({ where: { id } });
const statusesOf = async (ids: string[]) => [
  ...new Set(
    (await prisma.consignment.findMany({ where: { id: { in: ids } }, select: { status: true } })).map(
      (o) => o.status,
    ),
  ),
];

/** One bulk step tapped by the driver. */
async function tap(ids: string[], status: string, who = aliToken) {
  const res = await api
    .post('/api/consignments/status-bulk')
    .set(phone(who))
    .send({ consignmentIds: ids, status });
  expect(res.body.counts, JSON.stringify(res.body).slice(0, 500)).toMatchObject({
    updated: ids.length,
    failed: 0,
  });
}

/** The phone's own position, fresh enough for "Arrived" to be believed. */
const standsAt = async (at: { lat: number; lng: number }, driverId = ali) => {
  const fix = { lat: at.lat, lng: at.lng, accuracyM: 10, recordedAt: new Date() };
  await prisma.driverPosition.upsert({
    where: { driverId },
    create: { driverId, ...fix },
    update: fix,
  });
};

/** One signature and photo for these orders; `scans` holds a code other than its own. */
async function sign(ids: string[], scans: Record<string, string> = {}, who = aliToken) {
  const rows = await prisma.consignment.findMany({ where: { id: { in: ids } } });
  return api
    .post('/api/consignments/pickup-batch')
    .set(phone(who))
    .set('Idempotency-Key', randomUUID())
    .field('signedByName', 'Depot clerk')
    .field(
      'orders',
      JSON.stringify(
        rows.map((o) => ({
          consignmentId: o.id,
          itemCount: 1,
          scanCode: scans[o.id] ?? o.clientReference,
          scanMethod: 'SCANNED',
        })),
      ),
    )
    .attach('photo', PNG_1X1, 'photo.png')
    .attach('signature', PNG_1X1, 'signature.png');
}

/** Everything between Send and the van: Start route, Arrived, one signature. */
async function load(ids: string[]) {
  await tap(ids, 'EN_ROUTE_TO_PICKUP');
  await standsAt(START);
  await tap(ids, 'AT_PICKUP');
  const res = await sign(ids);
  expect(res.body.counts, JSON.stringify(res.body).slice(0, 500)).toMatchObject({ failed: 0 });
  return res;
}

async function arriveAt(id: string) {
  const { receiverLat, receiverLng } = await order(id);
  await standsAt({ lat: receiverLat!, lng: receiverLng! });
  const res = await api
    .patch(`/api/consignments/${id}/status`)
    .set(phone(aliToken))
    .send({ status: 'AT_DELIVERY' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const deliver = (id: string, scanCode: string) =>
  api
    .post(`/api/consignments/${id}/pod/delivery`)
    .set(phone(aliToken))
    .set('Idempotency-Key', randomUUID())
    .field('signedByName', 'Sana')
    .field('scanCode', scanCode)
    .field('scanMethod', 'SCANNED')
    .attach('photo', PNG_1X1, 'photo.png')
    .attach('signature', PNG_1X1, 'signature.png');

/** Change status, with a reason. */
async function override(ids: string[], status: string, body: Record<string, unknown> = {}) {
  const res = await api
    .post('/api/consignments/override-status')
    .set(auth())
    .send({ consignmentIds: ids, status, reason: 'Agreed on the phone', ...body });
  expect(res.body.updated, JSON.stringify(res.body)).toEqual([...ids].sort());
}

/* ------------------------------------------------------ 12, 13: scanning */

describe('two routes in one van', () => {
  it('12: two routes loading at the same pickup are scanned and signed one by one', async () => {
    const one = await sentRoute(2);
    const two = await sentRoute(2);
    const all = [...one.ids, ...two.ids];
    await tap(all, 'EN_ROUTE_TO_PICKUP');
    await standsAt(START);
    await tap(all, 'AT_PICKUP');

    // The phone can name the route of a code it did not expect: it holds both.
    const [first, second] = await phoneRoutes();
    expect([first!.routeNo, second!.routeNo]).toEqual([1, 2]);
    const strange = (await order(two.ids[0]!)).clientReference!;
    expect(first!.stops.map((s) => s.clientReference)).not.toContain(strange);
    expect(second!.stops.map((s) => s.clientReference)).toContain(strange);

    // And the server refuses it under an order of Route 1, whatever the phone thinks.
    const mixed = await sign(one.ids, { [one.ids[0]!]: strange });
    expect(mixed.body.failed).toMatchObject([{ id: one.ids[0], code: 'SCAN_MISMATCH' }]);
    expect(await statusesOf(two.ids)).toEqual(['AT_PICKUP']);

    const rest = await sign([one.ids[0]!]);
    expect(rest.body.counts).toMatchObject({ pickedUp: 1, failed: 0 });
    expect((await phoneRoute(one.id)).progress).toMatchObject({ pickedUp: 2, total: 2 });
    expect((await phoneRoute(two.id)).progress).toMatchObject({ pickedUp: 0, total: 2 });

    const other = await sign(two.ids);
    expect(other.body.batchId).not.toBe(rest.body.batchId);
    expect((await phoneRoute(two.id)).progress).toMatchObject({ pickedUp: 2, total: 2 });
    expect(await told()).toEqual([]);
  });

  it('13: a parcel of Route 2 does not deliver a stop of Route 1, and the phone knows where it belongs', async () => {
    const one = await sentRoute(2);
    const two = await sentRoute(2);
    await load([...one.ids, ...two.ids]);
    await tap([...one.ids, ...two.ids], 'EN_ROUTE_TO_DELIVERY');
    const [here] = one.ids;
    const parcel = await order(two.ids[1]!);
    await arriveAt(here!);

    const wrong = await deliver(here!, parcel.clientReference!);
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe('SCAN_MISMATCH');
    expect((await order(here!)).status).toBe('AT_DELIVERY');
    expect((await order(parcel.id)).status).toBe('EN_ROUTE_TO_DELIVERY');
    const owner = (await phoneRoutes()).find((r) =>
      r.stops.some((s) => s.clientReference === parcel.clientReference),
    );
    expect(owner).toMatchObject({ id: two.id, routeNo: 2 });

    const right = await deliver(here!, (await order(here!)).clientReference!);
    expect(right.status, JSON.stringify(right.body)).toBe(201);
    expect((await phoneRoute(one.id)).progress.delivered).toBe(1);
    expect((await phoneRoute(two.id)).progress.delivered).toBe(0);
    expect(await told()).toEqual([]);
  });
});

/* --------------------------------- 16, 17, 18, 23: one order leaves a route */

describe('one order leaves a sent route', () => {
  it.each(['CANCELLED', 'FAILED'] as const)(
    '16: %s mid-route, its stop goes and the route carries on',
    async (status) => {
      const { id, ids } = await sentRoute(3);
      await load(ids);
      await tap(ids, 'EN_ROUTE_TO_DELIVERY');
      const [gone, ...left] = ids;

      await override([gone!], status);

      expect(await told()).toEqual(['Ali: Job removed from your run']);
      const shown = (await phoneRoute(id));
      expect(stopIds(shown)).toEqual(left);
      expect(shown).toMatchObject({ status: 'ACTIVE', nextSeq: 1 });
      expect(shown.stops.map((s) => s.seq)).toEqual([1, 2]);
      expect(await consoleRoute(id)).toMatchObject({
        status: 'ACTIVE',
        changedSinceSent: false,
        progress: { total: 2 },
      });
      expect(await phoneJobs()).toEqual([...left].sort());
    },
  );

  it('17: restarted, it is a loose job of the chosen driver until it is added to a route', async () => {
    const { id, ids } = await sentRoute(3);
    const [again] = ids;
    await override([again!], 'FAILED');
    await forget();

    await override([again!], 'ASSIGNED', { driverId: ali });

    expect(await told()).toEqual(['Ali: New job assigned']);
    expect(await order(again!)).toMatchObject({ status: 'ASSIGNED', driverId: ali });
    expect(stopIds(await consoleRoute(id))).not.toContain(again);
    expect(await phoneJobs()).toEqual([...ids].sort());

    const { version } = await consoleRoute(id);
    const added = await planned([again!], { routeId: id, version });
    expect(stopIds(added)).toContain(again);
    expect(added.changedSinceSent).toBe(true);
  });

  it('18: moved to another driver, it leaves at once and no Resend is needed', async () => {
    const { id, ids } = await sentRoute(3);
    const [moved, ...left] = ids;

    const res = await api
      .post(`/api/consignments/${moved}/assign`)
      .set(auth())
      .send({ driverId: bilal });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(await told()).toEqual(['Ali: Job removed from your run', 'Bilal: New job assigned']);
    expect(stopIds(await phoneRoute(id))).toEqual(left);
    expect(stopIds(await consoleRoute(id))).toEqual(left);
    expect(await consoleRoute(id)).toMatchObject({ changedSinceSent: false, routeNo: 1 });
    expect(await phoneJobs()).toEqual([...left].sort());
    expect(await phoneRoutes(bilalToken)).toEqual([]);
    expect(await phoneJobs(bilalToken)).toEqual([moved]);
  });

  it('23: parcels on the van go to another driver with Change status, and each hears it once', async () => {
    const { id, ids } = await sentRoute(4);
    await load(ids);
    const [a, b, ...left] = ids;

    await override([a!, b!], 'PICKED_UP', { driverId: bilal, driverForAll: true });

    expect(await told()).toEqual(['Ali: 2 jobs removed from your run', 'Bilal: 2 new jobs assigned']);
    expect(await statusesOf([a!, b!])).toEqual(['PICKED_UP']);
    expect((await order(a!)).driverId).toBe(bilal);
    expect(stopIds(await phoneRoute(id))).toEqual(left);
    expect(stopIds(await consoleRoute(id))).toEqual(left);
    expect((await consoleRoute(id)).changedSinceSent).toBe(false);
    expect(await phoneJobs(bilalToken)).toEqual([a, b].sort());
  });
});

/* ------------------------------------------------ what the phone is told */

describe('what a driver hears about a route he was not sent', () => {
  const takeOff = async (routeId: string, id: string, version: number) => {
    const res = await api.delete(`/api/routes/${routeId}/stops/${id}?version=${version}`).set(auth());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  it('a stop taken off with × is a new job on his phone, so he is told', async () => {
    const [off, ...rest] = await orders(3);
    const { id, version } = await planned([off!, ...rest]);
    expect(await phoneJobs()).toEqual([]);

    await takeOff(id, off!, version);

    expect(await phoneJobs()).toEqual([off]);
    expect(await told()).toEqual(['Ali: New job assigned']);
  });

  it('so is one that was added after the last Send; one he was sent he keeps, unsaid', async () => {
    const { id, ids } = await sentRoute(3);
    const [added] = await orders(1);
    const { version } = await planned([added!], { routeId: id, version: 1 });
    expect(await phoneJobs()).toEqual([...ids].sort());

    await takeOff(id, added!, version);
    expect(await phoneJobs()).toEqual([...ids, added!].sort());
    expect(await told()).toEqual(['Ali: New job assigned']);

    await forget();
    await takeOff(id, ids[0]!, version + 1);
    expect(await phoneJobs()).toEqual([...ids, added!].sort());
    expect(await told()).toEqual([]);
  });

  it('nothing about a stop taken off when he had begun that job before', async () => {
    const [started, ...rest] = await orders(3);
    await api.post(`/api/consignments/${started}/assign`).set(auth()).send({ driverId: ali });
    await tap([started!], 'EN_ROUTE_TO_PICKUP');
    const { id, version } = await planned([started!, ...rest]);
    await forget();

    await takeOff(id, started!, version);
    expect(await told()).toEqual([]);
  });

  it('marked Delivered, an order he never saw is not a job of his that changed', async () => {
    const [done, begun] = await orders(3);
    await planned([done!, begun!]);
    await override([done!], 'DELIVERED');
    expect(await told()).toEqual([]);

    // This one he does find on his phone now.
    await override([begun!], 'EN_ROUTE_TO_PICKUP');
    expect(await phoneJobs()).toEqual([begun]);
    expect(await told()).toEqual(['Ali: Job updated by dispatch']);
  });
});

/* ------------------------------------------- a stop that left by itself */

describe('after a stop left by itself', () => {
  const recalculate = async (id: string) => {
    const { version } = await consoleRoute(id);
    const res = await api.post(`/api/routes/${id}/recalculate`).set(auth()).send({ version });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const goesPast = (line: [number, number][] | null, at: { receiverLat: number | null; receiverLng: number | null }) =>
    line!.some(
      ([lat, lng]) =>
        Math.abs(lat - at.receiverLat!) < 1e-4 && Math.abs(lng - at.receiverLng!) < 1e-4,
    );

  it('a Recalculate takes the road to it off the phone too', async () => {
    const { id, ids } = await sentRoute(3);
    const gone = await order(ids[2]!);
    expect(goesPast((await phoneRoute(id)).line, gone)).toBe(true);

    const res = await api
      .post('/api/consignments/unassign-bulk')
      .set(auth())
      .send({ consignmentIds: [gone.id] });
    expect(res.body.counts, JSON.stringify(res.body)).toMatchObject({ unassigned: 1 });
    await recalculate(id);

    // Nothing to resend: the list was right already, and now the line is.
    expect(await consoleRoute(id)).toMatchObject({ changedSinceSent: false, accurate: true });
    const shown = await phoneRoute(id);
    expect(shown.stops).toHaveLength(2);
    expect(goesPast(shown.line, gone)).toBe(false);
  });

  it('but a line of an order he was not sent stays with dispatch', async () => {
    const { id, ids } = await sentRoute(3);
    const { line } = await phoneRoute(id);
    const res = await api
      .patch(`/api/routes/${id}/sequence`)
      .set(auth())
      .send({ consignmentIds: [...ids].reverse(), version: 1, recalculate: true });
    expect(res.body, JSON.stringify(res.body).slice(0, 300)).toMatchObject({ accurate: true });

    expect((await phoneRoute(id)).line).toEqual(line);
  });

  it('a stop that was missed goes with the next change, and the route still finishes', async () => {
    const { id, ids } = await sentRoute(3);
    const [missed, ...his] = ids;
    // The server stopped between the move and the clean-up of the route.
    await prisma.consignment.update({ where: { id: missed }, data: { driverId: bilal } });

    await load(his);
    await tap(his, 'EN_ROUTE_TO_DELIVERY');
    for (const stop of his) {
      await arriveAt(stop);
      const res = await deliver(stop, (await order(stop)).clientReference!);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }

    expect(await consoleRoute(id)).toMatchObject({
      status: 'COMPLETED',
      progress: { delivered: 2, total: 2 },
    });
    expect((await phoneRoute(id)).status).toBe('COMPLETED');
  });
});

/* ------------------------------------------- 20, 21, 22, 24: the day goes on */

describe('the day goes on', () => {
  it('20: a route with every stop delivered is Completed, never "cancelled"', async () => {
    const one = await sentRoute(2);
    const two = await sentRoute(2);
    await load(one.ids);
    await tap(one.ids, 'EN_ROUTE_TO_DELIVERY');
    for (const id of one.ids) {
      expect((await phoneRoute(one.id)).status).toBe('ACTIVE');
      await arriveAt(id);
      const res = await deliver(id, (await order(id)).clientReference!);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }

    expect(await phoneRoute(one.id)).toMatchObject({
      status: 'COMPLETED',
      nextSeq: null,
      progress: { delivered: 2, total: 2 },
    });
    expect(await consoleRoute(one.id)).toMatchObject({ status: 'COMPLETED', routeNo: 1 });
    expect((await phoneRoute(two.id)).status).toBe('ACTIVE');
    // Its number is used up, not given out again.
    expect((await consoleRoutes()).nextRouteNo).toBe(3);
    expect(await told()).toEqual([]);
  });

  it('21: a route not finished yesterday stays, with its date, and today starts at Route 1', async () => {
    const today = dayOf(businessToday());
    const old = await sentRoute(2);
    await prisma.route.update({
      where: { id: old.id },
      data: { routeDate: dayValue(addDays(today, -1)) },
    });
    expect((await consoleRoutes()).nextRouteNo).toBe(1);

    const now = await sentRoute(2);

    expect(now.routeNo).toBe(1);
    const both = [
      { id: old.id, routeNo: 1, routeDate: addDays(today, -1), status: 'ACTIVE' },
      { id: now.id, routeNo: 1, routeDate: today, status: 'ACTIVE' },
    ];
    expect(await phoneRoutes()).toMatchObject(both);
    expect((await consoleRoutes()).routes).toMatchObject(both);
    expect(await statusesOf(old.ids)).toEqual(['ASSIGNED']);
    expect(await phoneJobs()).toEqual([...old.ids, ...now.ids].sort());
  });

  it('22: a driver who goes home mid-route keeps it, until dispatch gives the rest to another', async () => {
    const his = await sentRoute(2, {}, bilal);
    const { id, ids } = await sentRoute(4);
    const [onVan, ...waiting] = ids;
    await load([onVan!]);
    await tap([waiting[0]!], 'EN_ROUTE_TO_PICKUP');

    const off = await api.post('/api/drivers/me/shift').set(phone(aliToken)).send({ onShift: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(await consoleRoute(id)).toMatchObject({ status: 'ACTIVE', progress: { total: 4 } });
    expect(await prisma.consignment.count({ where: { id: { in: ids }, driverId: ali } })).toBe(4);
    expect(await told()).toEqual([]);

    const next = await planned(waiting, { driverId: bilal, moveIds: waiting });

    expect(his.routeNo).toBe(1);
    expect(next.routeNo).toBe(2);
    expect(await told()).toEqual(['Ali: 3 jobs removed from your run']);
    // The parcel in the van stays his, on his route.
    expect(stopIds(await consoleRoute(id))).toEqual([onVan]);
    expect(await order(onVan!)).toMatchObject({ status: 'PICKED_UP', driverId: ali });
    expect(await statusesOf(waiting)).toEqual(['ASSIGNED']);

    await forget();
    await send(next.id);
    expect(await told()).toEqual(['Bilal: Route 2: 3 stops']);
  });

  it('24: a route that runs late raises the alerts of today and changes nothing', async () => {
    const now = Date.now();
    const waiting = { pickupAfter: new Date(now - 30 * MINUTE), pickupBefore: new Date(now + HOUR) };
    const missed = { pickupAfter: new Date(now - 2 * HOUR), pickupBefore: new Date(now - 5 * MINUTE) };
    await sentRoute(2);
    const two = await sentRoute(2, waiting);
    const three = await sentRoute(2, missed);
    const before = await consoleRoutes();

    expect(await checkNow()).toEqual({ ran: true });

    const raised = await prisma.alert.findMany({ where: { status: 'OPEN' } });
    const of = (id: string) => raised.filter((a) => a.consignmentId === id).map((a) => a.rule);
    expect(of(two.ids[0]!)).toEqual(['NOT_STARTED']);
    expect(of(three.ids[0]!)).toEqual(['LATE_PICKUP']);
    expect(await consoleRoutes()).toEqual(before);
    expect(await statusesOf([...two.ids, ...three.ids])).toEqual(['ASSIGNED']);
    expect(await told()).toEqual([]);
  });
});

/* ------------------------------------------------- 35: the choice switched */

it('35: switching the choice moves nothing until Optimise is applied; Resend tells him', async () => {
  const { id, ids } = await sentRoute(4);
  // The last stop became urgent; Google answers with it first.
  const wish = [...ids].reverse();

  const offer = await api.post(`/api/routes/${id}/optimise`).set(auth()).send({ meetDeadlines: false });
  expect(offer.status, JSON.stringify(offer.body)).toBe(200);
  expect(await consoleRoute(id)).toMatchObject({
    version: 1,
    meetDeadlines: true,
    changedSinceSent: false,
  });
  expect(stopIds(await consoleRoute(id))).toEqual(ids);

  const applied = await api
    .patch(`/api/routes/${id}/sequence`)
    .set(auth())
    .send({ consignmentIds: wish, version: 1, recalculate: true, meetDeadlines: false });
  expect(applied.status, JSON.stringify(applied.body)).toBe(200);
  expect(applied.body).toMatchObject({ version: 2, meetDeadlines: false, changedSinceSent: true });
  expect(stopIds(applied.body)).toEqual(wish);
  expect(stopIds(await phoneRoute(id))).toEqual(ids);
  expect(await told()).toEqual([]);

  await send(id);
  expect(stopIds(await phoneRoute(id))).toEqual(wish);
  expect(await told()).toEqual(['Ali: Route 1 updated']);
  expect(await statusesOf(ids)).toEqual(['ASSIGNED']);
});

/* ------------------------------------------ 29: 300 orders, the whole way */

it(
  '29: a route of 300 orders from Assign & route to one pickup signature',
  { timeout: 120_000 },
  async () => {
    const ids = await orders(300);
    const times: string[] = [];
    const timed = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
      const from = Date.now();
      const result = await run();
      times.push(`${what} ${Date.now() - from} ms`);
      return result;
    };
    const from = Date.now();

    const route = await timed('plan', () => planned(ids));
    expect(route.stops).toHaveLength(300);
    await timed('send', () => send(route.id));
    expect(await told()).toEqual(['Ali: Route 1: 300 stops']);
    await forget();

    const shown = await timed('open on the phone', () => phoneRoute(route.id));
    expect(shown.stops).toHaveLength(300);
    await timed('start', () => tap(ids, 'EN_ROUTE_TO_PICKUP'));
    await standsAt(START);
    await timed('arrive', () => tap(ids, 'AT_PICKUP'));
    const signed = await timed('sign', () => sign(ids));
    console.log(`300 orders, plan to pickup signature: ${Date.now() - from} ms (${times.join(', ')})`);

    expect(signed.status).toBe(200);
    expect(signed.body.counts).toMatchObject({ requested: 300, pickedUp: 300, failed: 0 });
    expect(await statusesOf(ids)).toEqual(['PICKED_UP']);
    const proofs = await prisma.proofOfDelivery.findMany({ where: { batchId: signed.body.batchId } });
    expect(proofs).toHaveLength(300);
    // One photo and one signature, stored once.
    expect(new Set(proofs.map((p) => p.photoPath)).size).toBe(1);
    expect(new Set(proofs.map((p) => p.signaturePath)).size).toBe(1);
    expect((await phoneRoute(route.id)).progress).toEqual({ delivered: 0, total: 300, pickedUp: 300 });
    expect(await told()).toEqual([]);
  },
);
