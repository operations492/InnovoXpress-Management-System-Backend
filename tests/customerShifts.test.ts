/*
 * Customer shifts through the real API and database: who may do what, two people at the same
 * moment, taps that arrive late, and what the driver's phone is told. The rules by themselves
 * are in customerShifts.rules.test.ts, the invoice in customerShiftInvoices.test.ts.
 */
import type { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TEST_DOMAIN,
  api,
  authHeader,
  ensureConsoleUser,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { dayClock } from '../src/utils/businessTime.js';
import { sendPush } from '../src/utils/push.js';

// No test may reach a real push service.
vi.mock('../src/utils/push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => undefined),
}));

const tag = `cs${Date.now().toString(36)}`;
const PUSH_TOKEN = 'ExponentPushToken[customer-shifts-test]';

let ref: Reference;
let admin = '';
let sara = '';
let omar = '';
/** The driver nearly every test is about, and another one. */
let ali = '';
let bilal = '';
/** Pays by the hour; so does `second`. `plain` does not, and `dormant` is deactivated. */
let dynacare = '';
let second = '';
let plain = '';
let dormant = '';
let noLoginId = '';
let customers: string[] = [];

type Body = Record<string, unknown>;
const URL = '/api/customer-shifts';
const post = (token: string, path: string, body: Body = {}) =>
  api.post(`${URL}${path}`).set(authHeader(token)).send(body);
const get = (token: string, path: string) => api.get(`${URL}${path}`).set(authHeader(token));

/** One "now" for a whole test, or two times in it can lie a second further apart than they say. */
let testNow = 0;
beforeEach(() => {
  testNow = Math.floor(Date.now() / 1000);
});
/** `h` hours and `s` seconds ago, on the whole second. */
const ago = (h: number, s = 0) => new Date((testNow - Math.round(h * 3600) - s) * 1000);
const hoursAfter = (at: Date, h: number) => new Date(at.getTime() + h * 3_600_000);

const PLACE = { lat: 43.65107, lng: -79.347015, accuracyM: 9 };
const fixAt = (at: Date) => ({ ...PLACE, recordedAt: at.toISOString() });
const tap = (at: Date, withPlace = false) => ({
  occurredAt: at.toISOString(),
  ...(withPlace ? { fix: fixAt(at) } : {}),
});

/** A shift written straight to the database, for a state or a time the API cannot make now. */
function shift(over: Partial<Prisma.CustomerShiftUncheckedCreateInput> = {}) {
  const at = ago(4);
  const allowed = ['READY', 'RUNNING', 'ENDED'].includes(over.status ?? 'READY');
  return prisma.customerShift.create({
    data: {
      clientId: dynacare,
      driverId: ref.driverId,
      origin: 'DRIVER',
      status: 'READY',
      requestedAt: at,
      requestedByUserId: 'test',
      requestedByName: 'Test Driver',
      expiresAt: hoursAfter(at, 12),
      ...(allowed ? { readyAt: at, approvedAt: at, approvedByUserId: 'test', approvedByName: 'Somebody' } : {}),
      ...over,
    },
  });
}

const worked = (from: Date, to: Date, over: Partial<Prisma.CustomerShiftUncheckedCreateInput> = {}) =>
  shift({ status: 'ENDED', startedAt: from, endedAt: to, startedBy: 'DISPATCH', endedBy: 'DISPATCH', ...over });

const stored = (id: string) => prisma.customerShift.findUniqueOrThrow({ where: { id } });
const kinds = async (id: string) =>
  (await prisma.customerShiftEvent.findMany({ where: { shiftId: id }, orderBy: { at: 'asc' } })).map((e) => e.kind);

const sent = () => vi.mocked(sendPush).mock.calls.map(([messages]) => messages[0]!.data!.news);
/** Messages are never waited for, so a test has to: first for these, then for one too many. */
async function expectNews(...news: string[]) {
  await vi.waitFor(() => expect(sent().length).toBeGreaterThanOrEqual(news.length));
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(sent()).toEqual(news);
  vi.mocked(sendPush).mockClear();
}

beforeAll(async () => {
  ref = await seedReference();
  admin = await getToken();
  sara = (await ensureConsoleUser({ email: `shift-sara@${TEST_DOMAIN}`, name: 'Sara Khan' })).token;
  omar = (await ensureConsoleUser({ email: `shift-omar@${TEST_DOMAIN}`, name: 'Omar Aziz' })).token;
  ali = await getDriverToken(ref.driverId);
  bilal = await getDriverToken(ref.driverBId);
  await prisma.user.update({ where: { driverId: ref.driverId }, data: { pushToken: PUSH_TOKEN } });

  const customer = async (name: string, data: Partial<Prisma.ClientUncheckedCreateInput>) =>
    (await prisma.client.create({ data: { name: `${tag} ${name}`, code: `${tag}${name}`.toUpperCase(), ...data } })).id;
  dynacare = await customer('dynacare', { billByHours: true, shiftHourlyRate: 45 });
  second = await customer('second', { billByHours: true });
  plain = await customer('plain', {});
  dormant = await customer('dormant', { billByHours: true, active: false });
  customers = [dynacare, second, plain, dormant];
  noLoginId = (await prisma.driver.create({ data: { name: `${tag} no login` } })).id;
});

afterEach(async () => {
  await prisma.customerShift.deleteMany({ where: { clientId: { in: customers } } });
  await prisma.driverPosition.deleteMany({ where: { driverId: { in: [ref.driverId, ref.driverBId] } } });
  await prisma.driver.updateMany({ where: { id: { in: [ref.driverId, ref.driverBId] } }, data: { active: true } });
  vi.mocked(sendPush).mockClear();
});

afterAll(async () => {
  await prisma.user.update({ where: { driverId: ref.driverId }, data: { pushToken: null } });
  await prisma.driver.delete({ where: { id: noLoginId } });
  await prisma.client.deleteMany({ where: { id: { in: customers } } });
});

describe('a shift from the first word to the last', () => {
  /** As if the yes had come nine hours ago, so there is a working day to tap in. */
  const backdate = (id: string) => prisma.customerShift.update({ where: { id }, data: { readyAt: ago(9) } });

  it('way A: an operator asks, the driver accepts, starts and ends', async () => {
    const asked = await post(sara, '/ask', { clientId: dynacare, driverId: ref.driverId, note: 'Front gate' });
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({
      outcome: 'done',
      data: { status: 'ASKED', origin: 'DISPATCH', requestedBy: 'Sara Khan', approvedBy: 'Sara Khan', note: 'Front gate' },
    });
    const id = asked.body.data.id as string;

    const phone = await get(ali, '/mine');
    expect(phone.body.data.current).toMatchObject({ id, status: 'ASKED', requestedBy: 'Sara Khan', note: 'Front gate' });
    expect(phone.body.data.customers.map((c: { id: string }) => c.id).sort()).toEqual([dynacare, second].sort());

    expect((await post(ali, `/mine/${id}/start`)).body.error.code).toBe('NOT_APPROVED');
    expect((await post(ali, `/mine/${id}/accept`)).body).toMatchObject({ outcome: 'done', data: { status: 'READY' } });
    await backdate(id);

    const from = ago(8.5);
    const to = new Date(from.getTime() + 29_285_000);
    const started = await post(ali, `/mine/${id}/start`, tap(from, true));
    expect(started.body).toMatchObject({ outcome: 'done', data: { status: 'RUNNING', startedAt: from.toISOString() } });
    const live = await get(omar, '/live');
    expect(live.body.data.shifts).toMatchObject([
      { id, status: 'RUNNING', startedByName: 'Test Driver', startPoint: PLACE, openOrders: expect.any(Number) },
    ]);
    expect(live.body.data.updates.map((u: { kind: string }) => u.kind)).toEqual(['STARTED', 'ACCEPTED']);

    const ended = await post(ali, `/mine/${id}/end`, tap(to, true));
    expect(ended.body.data).toMatchObject({ status: 'ENDED', endedAt: to.toISOString(), paidSeconds: 29_285 });

    const seen = await get(sara, `/${id}`);
    expect(seen.body.data).toMatchObject({ workedSeconds: 29_285, paidSeconds: 29_285, endPoint: PLACE, onInvoice: false });
    expect(seen.body.data.events.map((e: { kind: string; by: string }) => [e.kind, e.by])).toEqual([
      ['ASKED', 'Sara Khan'], ['ACCEPTED', 'Test Driver'], ['STARTED', 'Test Driver'], ['ENDED', 'Test Driver'],
    ]);
    const after = (await get(ali, '/mine')).body.data;
    expect(after.current).toBeNull();
    expect(after.recent).toMatchObject([{ id, paidSeconds: 29_285 }]);
    expect((await get(sara, '/live')).body.data.shifts).toEqual([]);
  });

  it('way B: the driver asks, an operator approves, and only then it can start', async () => {
    const asked = await post(ali, '/mine', { clientId: dynacare, note: 'I am here' });
    expect(asked.status).toBe(201);
    expect(asked.body.data).toMatchObject({ status: 'WAITING', origin: 'DRIVER', approvedBy: null });
    const id = asked.body.data.id as string;

    // Sent again because the answer got lost.
    const again = await post(ali, '/mine', { clientId: dynacare });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ outcome: 'alreadyDone', data: { id } });

    for (const body of [{}, tap(ago(0))]) {
      const early = await post(ali, `/mine/${id}/start`, body);
      expect(early.status).toBe(409);
      expect(early.body.error).toMatchObject({ code: 'NOT_APPROVED', message: 'Dispatch has not approved this shift yet.' });
    }

    const approved = await post(sara, `/${id}/approve`);
    expect(approved.body).toMatchObject({ outcome: 'done', data: { status: 'READY', approvedBy: 'Sara Khan' } });
    expect((await post(ali, `/mine/${id}/start`)).body.data.status).toBe('RUNNING');
    expect((await post(ali, `/mine/${id}/end`)).body.data.status).toBe('ENDED');
    expect(await kinds(id)).toEqual(['REQUESTED', 'APPROVED', 'STARTED', 'ENDED']);
  });

  it('a refusal, a decline and a withdrawal close it, and the next one can be asked for', async () => {
    const first = (await post(ali, '/mine', { clientId: dynacare })).body.data.id;
    const refused = await post(sara, `/${first}/refuse`, { reason: 'No work today' });
    expect(refused.body.data).toMatchObject({ status: 'REFUSED', closedBy: 'Sara Khan', closeReason: 'No work today' });
    expect((await get(ali, '/mine')).body.data.recent[0]).toMatchObject({ id: first, withdrawn: false, closedAt: expect.any(String) });

    const next = (await post(ali, '/mine', { clientId: dynacare })).body.data.id;
    expect((await post(ali, `/mine/${next}/withdraw`, { reason: 'Sick' })).body.data).toMatchObject({
      status: 'CANCELLED', withdrawn: true, closedAt: expect.any(String),
    });

    const third = (await post(sara, '/ask', { clientId: dynacare, driverId: ref.driverId })).body.data.id;
    expect((await post(ali, `/mine/${third}/decline`)).body.data.status).toBe('DECLINED');
    expect((await post(ali, `/mine/${third}/accept`)).body.error).toMatchObject({ code: 'SHIFT_CHANGED' });
    expect((await get(ali, '/mine')).body.data.current).toBeNull();
  });

  it('entirely by hand, with a reason each time', async () => {
    const added = await post(sara, '/manual', {
      clientId: dynacare, driverId: noLoginId, startedAt: ago(3).toISOString(), reason: 'No phone',
    });
    expect(added.status).toBe(201);
    expect(added.body.data).toMatchObject({ status: 'RUNNING', origin: 'MANUAL', startedBy: 'DISPATCH', approvedBy: 'Sara Khan' });
    const id = added.body.data.id as string;

    const end = ago(1);
    const ended = await post(omar, `/${id}/end`, { at: end.toISOString(), breakSeconds: 600, reason: 'Called in' });
    expect(ended.body.data).toMatchObject({ status: 'ENDED', endedByName: 'Omar Aziz', workedSeconds: 7200, paidSeconds: 6600 });

    const corrected = await post(sara, `/${id}/correct`, { breakSeconds: 0, reason: 'No break' });
    expect(corrected.body.data).toMatchObject({ paidSeconds: 7200, correction: { by: 'Sara Khan', reason: 'No break' } });
    expect((await post(sara, `/${id}/reopen`, { reason: 'Still there' })).body.data).toMatchObject({ status: 'RUNNING', endedAt: null });
    expect((await post(sara, `/${id}/cancel`)).status).toBe(400);
    expect((await post(sara, `/${id}/cancel`, { reason: 'Wrong driver' })).body.data.status).toBe('CANCELLED');
    expect(await kinds(id)).toEqual(['ADDED', 'ENDED', 'CORRECTED', 'REOPENED', 'CANCELLED']);
  });
});

describe('who may do what', () => {
  const OPERATOR: Array<['get' | 'post', string, Body?]> = [
    ['get', '/live'], ['get', '/'], ['get', '/customers'], ['get', '/ID'],
    ['post', '/ask', { clientId: 'x', driverId: 'x' }],
    ['post', '/manual', { clientId: 'x', driverId: 'x', startedAt: '2026-01-05T14:00:00Z', reason: 'No phone' }],
    ['post', '/ID/approve'], ['post', '/ID/refuse', { reason: 'No work' }], ['post', '/ID/cancel'],
    ['post', '/ID/remind'], ['post', '/ID/start', { reason: 'Phone' }], ['post', '/ID/end', { reason: 'Phone' }],
    ['post', '/ID/correct', { breakSeconds: 1, reason: 'Lunch' }], ['post', '/ID/reopen', { reason: 'Too early' }],
    ['post', '/ID/resolve-issue'],
  ];
  const DRIVER: Array<[string, Body?]> = [
    ['/accept'], ['/decline'], ['/withdraw'], ['/start'], ['/end'], ['/report', { text: 'Wrong time' }],
  ];
  const call = (token: string, [method, path, body]: (typeof OPERATOR)[number], id: string) =>
    method === 'get' ? get(token, path.replace('ID', id)) : post(token, path.replace('ID', id), body);

  it('a driver is refused on every operator route, also for his own shift', async () => {
    const { id } = await shift();
    for (const route of OPERATOR) expect([route[1], (await call(ali, route, id)).status]).toEqual([route[1], 403]);
    expect((await stored(id)).version).toBe(1);
  });

  it('an operator and an admin are refused on every route of the phone', async () => {
    const { id } = await shift();
    for (const token of [sara, admin]) {
      expect((await get(token, '/mine')).status).toBe(403);
      expect((await post(token, '/mine', { clientId: dynacare })).status).toBe(403);
      for (const [path, body] of DRIVER) expect((await post(token, `/mine/${id}${path}`, body)).status).toBe(403);
    }
    expect((await stored(id)).version).toBe(1);
  });

  it('nobody gets in without signing in', async () => {
    expect((await api.get(`${URL}/live`)).status).toBe(401);
    expect((await api.get(`${URL}/mine`)).status).toBe(401);
  });

  it("another driver's shift and one that does not exist look the same to a driver", async () => {
    const { id } = await shift();
    for (const [path, body] of DRIVER) {
      const theirs = await post(bilal, `/mine/${id}${path}`, body);
      const missing = await post(bilal, `/mine/no-such-shift${path}`, body);
      expect([path, theirs.status]).toEqual([path, 403]);
      expect(missing.status).toBe(403);
      expect(missing.body).toEqual(theirs.body);
    }
    expect((await get(bilal, '/mine')).body.data).toMatchObject({ current: null, recent: [] });
    expect((await stored(id)).version).toBe(1);
  });

  it('a missing shift is a 404 for an operator', async () => {
    for (const route of OPERATOR.filter(([, path]) => path.includes('ID'))) {
      expect([route[1], (await call(sara, route, 'no-such-shift')).status]).toEqual([route[1], 404]);
    }
  });

  it('a body with an unknown key, no reason or an impossible value is a 400', async () => {
    const { id } = await shift();
    const bad: Array<[string, Body]> = [
      ['/ask', { clientId: dynacare, driverId: ref.driverId, status: 'RUNNING' }],
      [`/${id}/refuse`, {}], [`/${id}/start`, {}], [`/${id}/end`, { reason: 'ok' }],
      [`/${id}/correct`, { breakSeconds: -1, reason: 'Lunch' }], [`/${id}/correct`, { breakSeconds: 1.5, reason: 'Lunch' }],
      [`/${id}/reopen`, { reason: '   ' }], [`/${id}/cancel`, { why: 'x' }],
    ];
    for (const [path, body] of bad) expect([path, (await post(sara, path, body)).status]).toEqual([path, 400]);
    const wrong = [{ at: ago(0).toISOString() }, { fix: PLACE }, { occurredAt: 'yesterday' }, { fix: { ...fixAt(ago(0)), lat: 91 } }];
    for (const body of wrong) expect((await post(ali, `/mine/${id}/start`, body)).status).toBe(400);
    expect((await get(sara, '/?state=open')).status).toBe(400);
    expect((await get(sara, '/?cursor=nonsense')).status).toBe(400);
  });
});

describe('two at the same moment', () => {
  it('two operators approve: one did it, the other is told who was first', async () => {
    for (let round = 0; round < 3; round++) {
      const { id } = await shift({ status: 'WAITING', requestedAt: ago(0), expiresAt: hoursAfter(ago(0), 12) });
      const answers = await Promise.all([post(sara, `/${id}/approve`), post(omar, `/${id}/approve`)]);
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const won = answers.find((a) => a.status === 200)!.body;
      const lost = answers.find((a) => a.status === 409)!.body.error;
      expect(won.outcome).toBe('done');
      expect(lost.code).toBe('SHIFT_CHANGED');
      expect(lost.message).toBe(
        `This shift was already approved by ${won.data.approvedBy} at ${dayClock(new Date(won.data.approvedAt))}.`,
      );
      expect(await kinds(id)).toEqual(['APPROVED']);
      await prisma.customerShift.delete({ where: { id } });
    }
  });

  it('one operator pressing twice approves once', async () => {
    const { id } = await shift({ status: 'WAITING' });
    const answers = await Promise.all([post(sara, `/${id}/approve`), post(sara, `/${id}/approve`)]);
    expect(answers.map((a) => a.body.outcome).sort()).toEqual(['alreadyDone', 'done']);
    await expectNews('approved');
  });

  it('dispatch cancels while the driver accepts: it always ends cancelled, and the history says how', async () => {
    for (let round = 0; round < 3; round++) {
      const { id } = await shift({ status: 'ASKED', origin: 'DISPATCH' });
      const [cancelled, accepted] = await Promise.all([post(sara, `/${id}/cancel`), post(ali, `/mine/${id}/accept`)]);
      expect(cancelled.status).toBe(200);
      expect((await stored(id)).status).toBe('CANCELLED');
      if (accepted.status === 200) expect(await kinds(id)).toEqual(['ACCEPTED', 'CANCELLED']);
      else {
        expect(accepted.body.error).toMatchObject({
          code: 'SHIFT_CHANGED', message: expect.stringContaining('cancelled by Sara Khan'),
        });
        expect(await kinds(id)).toEqual(['CANCELLED']);
      }
      await prisma.customerShift.delete({ where: { id } });
    }
  });

  it('the same Start sent twice starts once', async () => {
    const { id } = await shift();
    const at = tap(ago(1));
    const answers = await Promise.all([post(ali, `/mine/${id}/start`, at), post(ali, `/mine/${id}/start`, at)]);
    expect(answers.map((a) => a.body.outcome).sort()).toEqual(['alreadyDone', 'done']);
    expect(await kinds(id)).toEqual(['STARTED']);
  });

  it('the driver and an operator both start it: one start, and nobody is lied to', async () => {
    const { id } = await shift();
    const [phone, desk] = await Promise.all([
      post(ali, `/mine/${id}/start`, tap(ago(0))),
      post(sara, `/${id}/start`, { reason: 'Called in' }),
    ]);
    const row = await stored(id);
    expect(row.status).toBe('RUNNING');
    if (desk.status === 409) {
      expect(desk.body.error.message).toContain('already running. It was started by Test Driver');
      expect(phone.body.outcome).toBe('done');
    } else {
      expect(row.startedBy).toBe('DISPATCH');
      expect(phone.body.outcome).toBe('keptAsHistory');
    }
  });

  it('two operators ask one driver: he has one shift', async () => {
    const ask = (token: string, clientId: string) => post(token, '/ask', { clientId, driverId: ref.driverId });
    const answers = await Promise.all([ask(sara, dynacare), ask(omar, second)]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(answers.find((a) => a.status === 409)!.body.error).toMatchObject({
      code: 'OPEN_SHIFT', message: expect.stringContaining('Test Driver already has an open'),
    });
    const late = await ask(omar, second);
    expect(late.body.error.details.shiftId).toBe(answers.find((a) => a.status === 201)!.body.data.id);
    await expectNews('asked');
  });

  it('the driver presses twice: one request, and both answers show it', async () => {
    for (let round = 0; round < 3; round++) {
      const answers = await Promise.all([0, 1].map(() => post(ali, '/mine', { clientId: dynacare })));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 201]);
      expect(answers[0]!.body.data.id).toBe(answers[1]!.body.data.id);
      await prisma.customerShift.delete({ where: { id: answers[0]!.body.data.id } });
    }
  });
});

describe('a window that was open while somebody else changed the shift', () => {
  const changed = { code: 'SHIFT_CHANGED', message: expect.stringContaining('changed while your window was open') };

  it('does not overwrite their times, break or answer, and works from the new state', async () => {
    const { id } = await shift({ status: 'RUNNING', startedAt: ago(3), startTappedAt: ago(3), startedBy: 'DRIVER' });
    const { version } = (await get(omar, `/${id}`)).body.data;
    await post(sara, `/${id}/correct`, { breakSeconds: 1800, reason: 'Lunch', version }).expect(200);

    const late = await post(omar, `/${id}/end`, { at: ago(1).toISOString(), breakSeconds: 0, reason: 'Called in', version });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatchObject(changed);
    expect(await stored(id)).toMatchObject({ status: 'RUNNING', breakSeconds: 1800 });

    const fresh = (await get(omar, `/${id}`)).body.data.version;
    const ended = await post(omar, `/${id}/end`, { at: ago(1).toISOString(), reason: 'Called in', version: fresh }).expect(200);
    expect(ended.body.data).toMatchObject({ status: 'ENDED', breakSeconds: 1800, paidSeconds: 5400 });

    const seen = ended.body.data.version;
    await post(ali, `/mine/${id}/report`, { text: 'I left at 5' }).expect(200);
    for (const [step, body] of [
      ['correct', { breakSeconds: 0, reason: 'No lunch' }],
      ['resolve-issue', { resolution: 'Fine' }],
    ] as const) {
      const refused = await post(sara, `/${id}/${step}`, { ...body, version: seen });
      expect([refused.status, refused.body.error]).toMatchObject([409, changed]);
    }
    expect(await stored(id)).toMatchObject({ breakSeconds: 1800, issueResolvedAt: null });
    // What they wanted was done already: no reason to send them away.
    await post(sara, `/${id}/resolve-issue`, { resolution: 'Fine' }).expect(200);
    expect((await post(omar, `/${id}/resolve-issue`, { version: seen })).body.outcome).toBe('alreadyDone');
  });
});

describe('a tap that arrives late', () => {
  it('counts from when it was made, however often it is sent', async () => {
    const { id } = await shift();
    const [from, to] = [ago(3), ago(1)];
    for (const outcome of ['done', 'alreadyDone', 'alreadyDone']) {
      expect((await post(ali, `/mine/${id}/start`, tap(from))).body).toMatchObject({
        outcome, data: { status: 'RUNNING', startedAt: from.toISOString() },
      });
    }
    for (const outcome of ['done', 'alreadyDone', 'alreadyDone']) {
      expect((await post(ali, `/mine/${id}/end`, tap(to))).body).toMatchObject({ outcome, data: { paidSeconds: 7200 } });
    }
    // The Start again, now that it is over.
    expect((await post(ali, `/mine/${id}/start`, tap(from))).body).toMatchObject({ outcome: 'alreadyDone', data: { status: 'ENDED' } });
    expect(await kinds(id)).toEqual(['STARTED', 'ENDED']);
  });

  it('made before the yes, by a clock that is wrong, it starts at the yes', async () => {
    const { id, readyAt } = await shift();
    await post(ali, `/mine/${id}/start`, tap(ago(6)));
    expect((await stored(id)).startedAt).toEqual(readyAt);
  });

  it('a Start made in time still starts a shift that expired since', async () => {
    const at = ago(14);
    const { id } = await shift({ status: 'EXPIRED', readyAt: at, expiresAt: hoursAfter(at, 12), closedAt: hoursAfter(at, 12) });
    const res = await post(ali, `/mine/${id}/start`, tap(ago(3)));
    expect(res.body).toMatchObject({ outcome: 'done', data: { status: 'RUNNING' } });
    expect((await stored(id)).closedAt).toBeNull();
  });

  it('a Start made too late is kept and shown to dispatch; one pressed now is refused', async () => {
    const at = ago(14);
    const { id } = await shift({ readyAt: at, expiresAt: hoursAfter(at, 12) });
    const now = await post(ali, `/mine/${id}/start`);
    expect(now.status).toBe(409);
    expect(now.body.error).toMatchObject({ code: 'SHIFT_CHANGED', message: expect.stringContaining('expired') });

    const tapped = ago(1);
    expect((await post(ali, `/mine/${id}/start`, tap(tapped))).body.outcome).toBe('keptAsHistory');
    expect(await stored(id)).toMatchObject({ startedAt: null, startTappedAt: tapped, issueFrom: 'SYSTEM' });
    // Marked expired by the first look, and still in front of dispatch because of the question.
    await get(sara, '/live');
    const live = (await get(sara, '/live')).body.data.shifts;
    expect(live).toMatchObject([{ id, status: 'EXPIRED', issue: { from: 'SYSTEM' } }]);
  });

  it('an End with no Start is refused', async () => {
    const { id } = await shift();
    const res = await post(ali, `/mine/${id}/end`, tap(ago(1)));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NOT_STARTED');
  });

  it('after an operator typed the time it is history, and a question only from 60 seconds apart', async () => {
    for (const [off, asks] of [[59, false], [60, true]] as const) {
      const from = ago(3);
      const { id } = await shift({ status: 'RUNNING', startedAt: from, startedBy: 'DISPATCH', startedByName: 'Sara Khan' });
      const to = ago(1);
      await post(sara, `/${id}/end`, { at: to.toISOString(), reason: 'Called in' });

      const startTap = new Date(from.getTime() + off * 1000);
      const endTap = new Date(to.getTime() - off * 1000);
      expect((await post(ali, `/mine/${id}/start`, tap(startTap, true))).body.outcome).toBe('keptAsHistory');
      expect((await post(ali, `/mine/${id}/end`, tap(endTap, true))).body.outcome).toBe('keptAsHistory');
      expect((await post(ali, `/mine/${id}/end`, tap(endTap, true))).body.outcome).toBe('alreadyDone');

      const row = await stored(id);
      expect(row).toMatchObject({
        status: 'ENDED', startedAt: from, endedAt: to, startTappedAt: startTap, endTappedAt: endTap,
        startLat: PLACE.lat, endLng: PLACE.lng, issueFrom: asks ? 'SYSTEM' : null,
      });
      expect(row.issueText?.split('\n').length ?? 0).toBe(asks ? 2 : 0);
      expect(await kinds(id)).toEqual(['ENDED', 'LATE_TAP', 'LATE_TAP']);
      await prisma.customerShift.delete({ where: { id } });
    }
  });

  it('an End from before the start that was typed is not lost', async () => {
    const { id } = await shift({ status: 'RUNNING', startedAt: ago(1), startedBy: 'DISPATCH' });
    const real = ago(2);
    expect((await post(ali, `/mine/${id}/end`, tap(real))).body).toMatchObject({
      outcome: 'done', data: { status: 'ENDED', paidSeconds: 0 },
    });
    expect(await stored(id)).toMatchObject({ endTappedAt: real, issueFrom: 'SYSTEM' });
  });

  it('a Start whose time another shift already has is kept, and so is its End', async () => {
    await worked(ago(3), ago(2));
    const { id } = await shift();
    const [from, to] = [ago(2.5), ago(1)];
    const first = await post(ali, `/mine/${id}/start`, tap(from, true));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ outcome: 'keptAsHistory', data: { status: 'READY', startedAt: null } });
    expect((await post(ali, `/mine/${id}/start`, tap(from, true))).body.outcome).toBe('alreadyDone');
    expect((await post(ali, `/mine/${id}/end`, tap(to, true))).body.outcome).toBe('keptAsHistory');
    expect(await stored(id)).toMatchObject({
      startTappedAt: from, endTappedAt: to, startLat: PLACE.lat, endLat: PLACE.lat, issueFrom: 'SYSTEM',
    });
    // Nothing stands in the way of a real start.
    expect((await post(ali, `/mine/${id}/start`, tap(ago(0)))).body.data.status).toBe('RUNNING');
  });

  it('a Start that meets another open shift is kept', async () => {
    const at = ago(14);
    const old = await shift({ status: 'EXPIRED', readyAt: at, expiresAt: hoursAfter(at, 12), closedAt: hoursAfter(at, 12) });
    const open = await shift({ status: 'READY', clientId: second });
    expect((await post(ali, `/mine/${old.id}/start`, tap(ago(5)))).body.outcome).toBe('keptAsHistory');
    expect((await stored(old.id)).status).toBe('EXPIRED');
    expect((await get(ali, '/mine')).body.data.current.id).toBe(open.id);
  });

  it('after a reopening the old End again is nothing, and the real one ends it', async () => {
    const { id } = await shift({ status: 'RUNNING', startedAt: ago(3), startTappedAt: ago(3), startedBy: 'DRIVER' });
    const early = ago(2);
    await post(ali, `/mine/${id}/end`, tap(early));
    await post(sara, `/${id}/reopen`, { reason: 'Pressed too early' });
    expect((await post(ali, `/mine/${id}/end`, tap(early))).body).toMatchObject({ outcome: 'alreadyDone', data: { status: 'RUNNING' } });
    const real = ago(1);
    expect((await post(ali, `/mine/${id}/end`, tap(real))).body).toMatchObject({
      outcome: 'done', data: { status: 'ENDED', endedAt: real.toISOString(), paidSeconds: 7200 },
    });
  });

  it('after a reopening that an operator ended by hand, the real End is kept', async () => {
    const { id } = await shift({ status: 'RUNNING', startedAt: ago(4), startTappedAt: ago(4), startedBy: 'DRIVER' });
    await post(ali, `/mine/${id}/end`, tap(ago(3)));
    await post(sara, `/${id}/reopen`, { reason: 'Pressed too early' });
    await post(sara, `/${id}/end`, { at: ago(2).toISOString(), reason: 'Called in' });
    const real = ago(1);
    expect((await post(ali, `/mine/${id}/end`, tap(real))).body.outcome).toBe('keptAsHistory');
    expect(await stored(id)).toMatchObject({ endTappedAt: real, issueFrom: 'SYSTEM' });
  });
});

describe('a driver who was deactivated before the phone could send', () => {
  it('loses no hours: both taps are kept and dispatch is told', async () => {
    const { id } = await shift({ status: 'READY', readyAt: ago(5), expiresAt: hoursAfter(new Date(), 5) });
    await prisma.driver.update({ where: { id: ref.driverId }, data: { active: false } });
    try {
      const now = await post(ali, `/mine/${id}/start`, tap(ago(0)));
      expect([now.status, now.body.error?.code]).toEqual([409, 'DRIVER_INACTIVE']);
      expect((await post(ali, `/mine/${id}/start`, tap(ago(4), true))).body.outcome).toBe('keptAsHistory');
      expect((await post(ali, `/mine/${id}/end`, tap(ago(1), true))).body.outcome).toBe('keptAsHistory');
      const row = await stored(id);
      expect(row).toMatchObject({ status: 'READY', startTappedAt: ago(4), endTappedAt: ago(1), issueFrom: 'SYSTEM', startLat: PLACE.lat });
      expect(row.issueText).toMatch(/Start was pressed[\s\S]*End was pressed/);
    } finally {
      await prisma.driver.update({ where: { id: ref.driverId }, data: { active: true } });
    }
  });
});

describe('time runs out', () => {
  const old = () => ({ requestedAt: ago(13), expiresAt: ago(1) });

  it('looking at the live list closes it, with one line of history', async () => {
    const rows = [
      await shift({ status: 'WAITING', ...old() }),
      await shift({ status: 'ASKED', driverId: ref.driverBId, ...old() }),
    ];
    const looks = await Promise.all([get(sara, '/live'), get(omar, '/live'), get(admin, '/live')]);
    for (const look of looks) expect(look.body.data.shifts).toEqual([]);
    await get(sara, '/live');
    for (const { id, expiresAt } of rows) {
      expect(await stored(id)).toMatchObject({ status: 'EXPIRED', closedAt: expiresAt });
      const events = (await get(sara, `/${id}`)).body.data.events;
      expect(events).toMatchObject([{ kind: 'EXPIRED', by: 'System', role: 'system', at: expiresAt!.toISOString() }]);
    }
  });

  it('a new request closes the old one first, with one line of history', async () => {
    const mine = await shift({ status: 'WAITING', ...old() });
    expect((await get(ali, '/mine')).body.data).toMatchObject({ current: null, recent: [{ id: mine.id, status: 'EXPIRED' }] });
    const next = await post(ali, '/mine', { clientId: dynacare });
    expect(next.status).toBe(201);
    expect(next.body.data.id).not.toBe(mine.id);
    await get(sara, '/live');
    expect(await kinds(mine.id)).toEqual(['EXPIRED']);

    const theirs = await shift({ status: 'READY', driverId: ref.driverBId, ...old() });
    expect((await post(sara, '/ask', { clientId: dynacare, driverId: ref.driverBId })).status).toBe(201);
    expect(await kinds(theirs.id)).toEqual(['EXPIRED']);
  });

  it('a look and a new request at the same moment write that line once', async () => {
    for (let round = 0; round < 5; round++) {
      const mine = await shift({ status: 'WAITING', ...old() });
      const [next] = await Promise.all([post(ali, '/mine', { clientId: dynacare }), get(sara, '/live'), get(omar, '/live')]);
      expect(next.status).toBe(201);
      expect(await kinds(mine.id)).toEqual(['EXPIRED']);
      await post(ali, `/mine/${next.body.data.id}/withdraw`).expect(200);
    }
  });

  it('it cannot be approved, accepted or started any more, and a running shift never expires', async () => {
    const waiting = await shift({ status: 'WAITING', ...old() });
    expect((await post(sara, `/${waiting.id}/approve`)).body.error).toMatchObject({
      code: 'SHIFT_CHANGED', message: expect.stringContaining('expired'),
    });
    await get(sara, '/live');
    expect((await post(sara, `/${waiting.id}/start`, { reason: 'Called in' })).status).toBe(409);
    const running = await shift({ status: 'RUNNING', startedAt: ago(12.5), startedBy: 'DRIVER', ...old() });
    expect((await get(sara, '/live')).body.data.shifts).toMatchObject([{ id: running.id, status: 'RUNNING' }]);
  });
});

describe('the worked times', () => {
  const add = (from: string | Date, to?: string | Date, over: Body = {}) =>
    post(sara, '/manual', {
      clientId: dynacare, driverId: ref.driverId, startedAt: new Date(from).toISOString(),
      ...(to ? { endedAt: new Date(to).toISOString() } : {}), reason: 'Paper sheet', ...over,
    });

  it('of one driver never overlap, but may touch', async () => {
    const first = (await add('2026-01-05T14:00:00Z', '2026-01-05T18:00:00Z')).body.data.id;
    expect((await add('2026-01-05T18:00:00Z', '2026-01-05T20:00:00Z')).status).toBe(201);
    expect((await add('2026-01-05T12:00:00Z', '2026-01-05T14:00:00Z')).status).toBe(201);
    const over = await add('2026-01-05T17:59:59Z', '2026-01-05T18:00:00Z', { clientId: second });
    expect(over.status).toBe(409);
    expect(over.body.error).toEqual({
      code: 'SHIFT_OVERLAP', message: 'These hours overlap another shift of Test Driver. Correct that one first.',
    });
    // Another driver may work the same hours.
    expect((await add('2026-01-05T14:00:00Z', '2026-01-05T18:00:00Z', { driverId: ref.driverBId })).status).toBe(201);
    // Nor may a correction, a reopening or a running start make them overlap.
    const correct = await post(sara, `/${first}/correct`, { endedAt: '2026-01-05T18:00:01Z', reason: 'Gate log' });
    expect(correct.body.error.code).toBe('SHIFT_OVERLAP');
    expect((await post(sara, `/${first}/reopen`, { reason: 'Too early' })).body.error.code).toBe('SHIFT_OVERLAP');
    expect((await add('2026-01-05T13:00:00Z')).body.error.code).toBe('SHIFT_OVERLAP');
    expect((await stored(first)).version).toBe(1);
  });

  it('two that overlap, added at the same moment: one is', async () => {
    const answers = await Promise.all([
      add('2026-01-06T14:00:00Z', '2026-01-06T18:00:00Z'),
      add('2026-01-06T15:00:00Z', '2026-01-06T19:00:00Z'),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
  });

  it('whole days added twice at the same instant, many times: always one, never an error', async () => {
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, i) => {
        const day = `2026-02-${String(1 + Math.floor(i / 2)).padStart(2, '0')}`;
        return add(`${day}T14:00:00Z`, `${day}T18:0${i % 2}:00Z`);
      }),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([...Array(6).fill(201), ...Array(6).fill(409)]);
  });

  it('run past midnight, and are exact on the days the clocks change', async () => {
    const seconds = async (from: string, to: string) => (await add(from, to)).body.data.paidSeconds;
    // 10:02:13 PM to 6:10:18 AM in Toronto.
    expect(await seconds('2026-01-06T03:02:13Z', '2026-01-06T11:10:18Z')).toBe(29_285);
    // 10 PM to 6 AM: an hour longer on November 1, an hour shorter on March 8.
    expect(await seconds('2026-11-01T02:00:00Z', '2026-11-01T11:00:00Z')).toBe(9 * 3600);
    expect(await seconds('2026-03-08T03:00:00Z', '2026-03-08T10:00:00Z')).toBe(7 * 3600);
  });

  it('must hold together: no end before the start, no future, no break longer than the shift', async () => {
    const message = async (res: Promise<{ status: number; body: { error: { message: string } } }>) => {
      const { status, body } = await res;
      return [status, body.error.message];
    };
    const [from, to] = ['2026-01-05T14:00:00Z', '2026-01-05T15:00:00Z'];
    expect(await message(add(to, from))).toEqual([400, 'The end cannot be before the start']);
    expect(await message(add(from, to, { breakSeconds: 3601 }))).toEqual([400, 'The break cannot be longer than the shift']);
    expect(await message(add(hoursAfter(new Date(), 1)))).toEqual([400, 'The start cannot be in the future']);
    expect(await message(add(from, hoursAfter(new Date(), 1)))).toEqual([400, 'The end cannot be in the future']);

    const { id } = await shift({ status: 'RUNNING', startedAt: ago(1), startedBy: 'DRIVER' });
    expect(await message(post(sara, `/${id}/end`, { at: ago(2).toISOString(), reason: 'Called in' }))).toEqual([
      400, 'The end cannot be before the start',
    ]);
    expect(await message(post(sara, `/${id}/end`, { breakSeconds: 7200, reason: 'Called in' }))).toEqual([
      400, 'The break cannot be longer than the shift',
    ]);
    expect((await stored(id)).status).toBe('RUNNING');
  });

  it('the database itself refuses what the rules refuse', async () => {
    await expect(worked(ago(1), ago(2))).rejects.toThrow();
    await expect(worked(ago(2), ago(1), { breakSeconds: 3601 })).rejects.toThrow();
    await expect(shift({ status: 'RUNNING' })).rejects.toThrow();
    await expect(shift({ startLat: 1 })).rejects.toThrow();
    const { id } = await shift();
    await post(ali, `/mine/${id}/start`);
    await expect(prisma.customerShiftEvent.updateMany({ where: { shiftId: id }, data: { reason: 'x' } })).rejects.toThrow();
  });
});

describe('drivers and customers a shift can be for', () => {
  const deactivate = () => prisma.driver.update({ where: { id: ref.driverId }, data: { active: false } });
  const code = async (res: Promise<{ body: { error?: { code: string } } }>) => (await res).body.error?.code;
  const INACTIVE = 'DRIVER_INACTIVE';

  it('a deactivated driver gets nothing new, and can still end', async () => {
    await deactivate();
    const from = ago(3).toISOString();
    expect(await code(post(sara, '/ask', { clientId: dynacare, driverId: ref.driverId }))).toBe(INACTIVE);
    expect(await code(post(ali, '/mine', { clientId: dynacare }))).toBe(INACTIVE);
    expect(await code(post(sara, '/manual', { clientId: dynacare, driverId: ref.driverId, startedAt: from, reason: 'Paper' }))).toBe(INACTIVE);
    expect((await get(ali, '/mine')).body.data.customers).toEqual([]);

    const { id } = await shift({ status: 'ASKED' });
    expect(await code(post(ali, `/mine/${id}/accept`))).toBe(INACTIVE);
    await prisma.customerShift.update({ where: { id }, data: { status: 'WAITING' } });
    expect(await code(post(sara, `/${id}/approve`))).toBe(INACTIVE);
    await prisma.customerShift.update({ where: { id }, data: { status: 'READY', readyAt: ago(4) } });
    expect(await code(post(ali, `/mine/${id}/start`))).toBe(INACTIVE);
    expect(await code(post(sara, `/${id}/start`, { reason: 'Called in' }))).toBe(INACTIVE);
    await prisma.customerShift.update({ where: { id }, data: { status: 'RUNNING', startedAt: ago(2) } });
    expect((await post(ali, `/mine/${id}/end`, tap(ago(1)))).body.data).toMatchObject({ status: 'ENDED', paidSeconds: 3600 });
  });

  it('but the hours he worked before can still be added', async () => {
    await deactivate();
    const res = await post(sara, '/manual', {
      clientId: dynacare, driverId: ref.driverId, startedAt: ago(3).toISOString(), endedAt: ago(1).toISOString(), reason: 'Paper',
    });
    expect(res.status).toBe(201);
  });

  it('a driver without a login cannot be asked, only added by hand', async () => {
    const res = await post(sara, '/ask', { clientId: dynacare, driverId: noLoginId });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'NO_LOGIN', message: expect.stringContaining('Add the shift by hand') });
  });

  it('only an active customer who is billed by the hour', async () => {
    for (const clientId of [plain, dormant]) {
      expect(await code(post(sara, '/ask', { clientId, driverId: ref.driverId }))).toBe('NOT_BY_HOURS');
      expect(await code(post(ali, '/mine', { clientId }))).toBe('NOT_BY_HOURS');
    }
    expect((await post(sara, '/ask', { clientId: 'nobody', driverId: ref.driverId })).status).toBe(404);
    expect((await post(sara, '/ask', { clientId: dynacare, driverId: 'nobody' })).status).toBe(404);
    const list = (await get(sara, '/customers')).body.data as Array<{ id: string }>;
    expect(list.map((c) => c.id).sort()).toEqual([dynacare, second].sort());
    expect(Object.keys(list[0]!).sort()).toEqual(['id', 'name']);
  });

  it('asked for a time that has passed or is weeks away is refused', async () => {
    const ask = (at: Date) => post(sara, '/ask', { clientId: dynacare, driverId: ref.driverId, plannedStartAt: at.toISOString() });
    expect((await ask(ago(13))).status).toBe(400);
    expect((await ask(hoursAfter(new Date(), 15 * 24))).status).toBe(400);
    const planned = hoursAfter(ago(0), 10);
    expect((await ask(planned)).body.data).toMatchObject({
      plannedStartAt: planned.toISOString(), expiresAt: hoursAfter(planned, 12).toISOString(),
    });
  });
});

describe('where it started and ended', () => {
  const position = (secondsAgo: number) =>
    prisma.driverPosition.create({
      data: { driverId: ref.driverId, lat: 44.1, lng: -78.2, accuracyM: 20, recordedAt: ago(0, secondsAgo) },
    });
  const startPoint = async (body: Body) => {
    const { id } = await shift();
    await post(ali, `/mine/${id}/start`, body);
    return (await get(sara, `/${id}`)).body.data.startPoint;
  };

  it('is where the phone says the tap was', async () => {
    await position(5);
    const at = ago(1);
    expect(await startPoint(tap(at, true))).toEqual({ ...PLACE, fixAt: at.toISOString() });
  });

  it('also when the phone sends the place but no time', async () => {
    await position(5);
    expect(await startPoint({ fix: fixAt(ago(0)) })).toMatchObject(PLACE);
  });

  it('is else the live position, when that is from the same two minutes', async () => {
    await position(110);
    expect(await startPoint({})).toMatchObject({ lat: 44.1, lng: -78.2, accuracyM: 20 });
  });

  it('is else not recorded: an old position is no answer, nor is today\'s for yesterday', async () => {
    await position(130);
    expect(await startPoint({})).toBeNull();
    await prisma.customerShift.deleteMany({ where: { clientId: dynacare } });
    await prisma.driverPosition.deleteMany({ where: { driverId: ref.driverId } });
    await position(5);
    expect(await startPoint(tap(ago(1)))).toBeNull();
  });

  it('works the same for an operator who starts or ends it now', async () => {
    await position(5);
    const { id } = await shift();
    await post(sara, `/${id}/start`, { at: ago(1).toISOString(), reason: 'Called in' });
    const ended = await post(sara, `/${id}/end`, { reason: 'Called in' });
    expect(ended.body.data).toMatchObject({ startPoint: null, endPoint: { lat: 44.1, lng: -78.2 } });
  });
});

describe("the driver's phone is told once", () => {
  it('for each thing an operator does', async () => {
    const id = (await post(sara, '/ask', { clientId: dynacare, driverId: ref.driverId })).body.data.id;
    await expectNews('asked');
    await post(sara, `/${id}/remind`);
    await expectNews('reminded');
    expect((await post(omar, `/${id}/remind`)).body.error.code).toBe('JUST_REMINDED');
    await post(sara, `/${id}/start`, { at: ago(2).toISOString(), reason: 'Called in' });
    await expectNews('started');
    await post(sara, `/${id}/end`, { at: ago(1).toISOString(), reason: 'Called in' });
    await expectNews('ended');
    await post(sara, `/${id}/correct`, { breakSeconds: 60, reason: 'Break' });
    await expectNews('corrected');
    await post(sara, `/${id}/reopen`, { reason: 'Too early' });
    await expectNews('reopened');
    await post(sara, `/${id}/cancel`, { reason: 'Mistake' });
    await expectNews('cancelled');

    const waiting = (await post(ali, '/mine', { clientId: dynacare })).body.data.id;
    await post(sara, `/${waiting}/refuse`, { reason: 'No work' });
    await expectNews('refused');
    await post(sara, '/manual', { clientId: dynacare, driverId: ref.driverId, startedAt: ago(0.5).toISOString(), reason: 'No phone' });
    await expectNews('started');
  });

  it('with an id and a word, never the record', async () => {
    const id = (await post(sara, '/ask', { clientId: dynacare, driverId: ref.driverId })).body.data.id;
    await vi.waitFor(() => expect(sendPush).toHaveBeenCalledTimes(1));
    expect(vi.mocked(sendPush).mock.calls[0]).toEqual([
      [
        {
          to: PUSH_TOKEN,
          title: `New ${tag} dynacare shift`,
          body: 'Sara Khan asks you to work. Open the app to accept or decline.',
          data: { kind: 'customer-shift', shiftId: id, news: 'asked' },
        },
      ],
      'jobs',
    ]);
  });

  it('never for what he does himself, a second press, or hours added afterwards', async () => {
    const id = (await post(ali, '/mine', { clientId: dynacare })).body.data.id;
    await post(sara, `/${id}/approve`);
    await expectNews('approved');
    await post(sara, `/${id}/approve`);
    await post(ali, `/mine/${id}/start`);
    await post(ali, `/mine/${id}/end`);
    await post(ali, `/mine/${id}/report`, { text: 'Wrong end' });
    await post(sara, '/manual', {
      clientId: dynacare, driverId: ref.driverId, startedAt: ago(3).toISOString(), endedAt: ago(2).toISOString(), reason: 'Paper',
    });
    const other = (await post(ali, '/mine', { clientId: dynacare })).body.data.id;
    await post(ali, `/mine/${other}/withdraw`);
    await expectNews();
  });

  it('when his problem was looked at, and not when the system had the question', async () => {
    const { id } = await worked(ago(3), ago(2));
    const reported = await post(ali, `/mine/${id}/report`, { text: 'I worked until 5' });
    expect(reported.body.data.issue).toEqual({ text: 'I worked until 5', resolved: false, answer: null });
    expect((await post(ali, `/mine/${id}/report`, { text: 'I worked until 5' })).body).toMatchObject({
      outcome: 'alreadyDone', data: { issue: { text: 'I worked until 5' } },
    });
    expect((await get(sara, '/live')).body.data.shifts).toMatchObject([{ id, issue: { from: 'DRIVER', text: 'I worked until 5' } }]);

    await post(sara, `/${id}/resolve-issue`, { resolution: 'Corrected' });
    await expectNews('answered');
    expect((await post(sara, `/${id}/resolve-issue`)).body.outcome).toBe('alreadyDone');
    expect((await get(sara, '/live')).body.data.shifts).toEqual([]);
    expect((await get(ali, '/mine')).body.data.recent[0].issue).toEqual({
      text: 'I worked until 5', resolved: true, answer: 'Corrected',
    });

    await post(ali, `/mine/${id}/end`, tap(ago(1)));
    expect((await stored(id)).issueFrom).toBe('SYSTEM');
    await post(sara, `/${id}/resolve-issue`, { resolution: 'Fine' });
    await expectNews();
  });
});

describe('what the phone lists', () => {
  it('a shift for two weeks after it ended, also when it was asked for two weeks before', async () => {
    const { id } = await worked(ago(9), ago(1), { requestedAt: ago(15 * 24) });
    const gone = await worked(ago(15 * 24 + 8), ago(15 * 24), { requestedAt: ago(16 * 24) });
    const listed = (await get(ali, '/mine')).body.data.recent.map((s: { id: string }) => s.id);
    expect(listed).toEqual([id]);
    expect(listed).not.toContain(gone.id);
  });

  it('shows the open shift, also after twenty others were added by hand', async () => {
    const open = await shift({ requestedAt: ago(30), expiresAt: hoursAfter(new Date(), 1) });
    for (let i = 0; i < 20; i++) await worked(ago(100 + i * 2), ago(99 + i * 2), { requestedAt: ago(0) });
    const { current, recent } = (await get(ali, '/mine')).body.data;
    expect(current?.id).toBe(open.id);
    expect(recent).toHaveLength(19);
  });
});

describe('the list of past shifts', () => {
  const list = async (query: string) => (await get(sara, `/?clientId=${dynacare}&${query}`)).body;
  const ids = (body: { data: Array<{ id: string }> }) => body.data.map((s) => s.id);

  it('pages through everything once, also when times are equal', async () => {
    const same = ago(50);
    const made = [
      await worked(same, ago(49)),
      await worked(same, ago(49), { driverId: ref.driverBId }),
      ...(await Promise.all(
        ['CANCELLED', 'EXPIRED', 'REFUSED', 'DECLINED', 'CANCELLED'].map((status) =>
          shift({ status, requestedAt: same, readyAt: null, closedAt: same }),
        ),
      )),
      await worked(ago(60), ago(59)),
      await shift({ status: 'RUNNING', startedAt: ago(1), startedBy: 'DRIVER' }),
    ];
    for (const limit of [1, 2, 3, 8]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await list(`limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`);
        expect(page.data.length).toBeLessThanOrEqual(limit);
        seen.push(...ids(page));
        cursor = page.nextCursor;
      } while (cursor);
      // Everything that is over: not the one still running.
      expect([...seen].sort()).toEqual(made.slice(0, -1).map((s) => s.id).sort());
      expect(seen.at(-1)).toBe(made.at(-2)!.id);
    }
  });

  it('filters', async () => {
    // 11:30 PM on January 5 in Toronto.
    const night = await worked(new Date('2026-01-06T04:30:00Z'), new Date('2026-01-06T05:30:00Z'));
    const billed = await worked(new Date('2026-01-08T14:00:00Z'), new Date('2026-01-08T15:00:00Z'), { onInvoice: true });
    const theirs = await worked(ago(3), ago(2), { driverId: ref.driverBId });
    const refused = await shift({ status: 'REFUSED', requestedAt: ago(1), readyAt: null });

    expect(ids(await list('state=ended'))).toEqual([theirs.id, billed.id, night.id]);
    expect(ids(await list('state=closed'))).toEqual([refused.id]);
    expect(ids(await list('billed=yes'))).toEqual([billed.id]);
    expect(ids(await list('state=ended&billed=no'))).toEqual([theirs.id, night.id]);
    expect(ids(await list(`driverId=${ref.driverBId}`))).toEqual([theirs.id]);
    expect(ids(await list('from=2026-01-05&to=2026-01-05'))).toEqual([night.id]);
    expect(ids(await list('from=2026-01-06&to=2026-01-08'))).toEqual([billed.id]);
    expect(ids(await list('q=test%20driver%20b'))).toEqual([theirs.id]);
    expect(ids(await list('q=100%25'))).toEqual([]);
    expect((await get(sara, `/?clientId=${second}`)).body).toEqual({ data: [], nextCursor: null });
  });

  it('counts what is still to be billed', async () => {
    const toBill = async () => (await get(sara, '/live')).body.data.toBill as number;
    const before = await toBill();
    await worked(ago(3), ago(2));
    await worked(ago(5), ago(4), { onInvoice: true });
    expect(await toBill()).toBe(before + 1);
  });
});

describe('the signal to open consoles', () => {
  it('names the shift and says nothing else', async () => {
    const clear = () => prisma.$executeRaw`delete from realtime.messages where topic = 'ops:alerts'`;
    await clear();
    const { id } = await shift({ status: 'WAITING' });
    await post(sara, `/${id}/approve`);
    const rows = await prisma.$queryRaw<Array<{ event: string; private: boolean; payload: Body }>>`
      select event, private, payload from realtime.messages where topic = 'ops:alerts' order by inserted_at`;
    expect(rows.map((r) => ({ ...r, payload: { ...r.payload, id: r.payload.id } }))).toEqual(
      ['insert', 'update'].map((op) => ({
        event: 'shifts.changed',
        private: true,
        payload: expect.objectContaining({ id: expect.any(String), op }),
      })),
    );
    for (const { payload } of rows) {
      const { id: one, op, ids, ...rest } = payload;
      expect(one).toBe(id);
      expect(ids).toEqual([id]);
      expect(op).toBeTruthy();
      // realtime.send adds an id of its own in some versions; nothing else may be there.
      expect(rest).toEqual({});
    }
    await clear();
  });
});
