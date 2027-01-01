/*
 * Customer shifts on an invoice: exact hours, exact money, a shift billed once, and what is
 * printed. Real invoices through the real API.
 */
import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import type { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  TEST_DOMAIN,
  api,
  authHeader,
  ensureConsoleUser,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { hms } from '../src/utils/shiftMoney.js';

vi.mock('../src/utils/push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => undefined),
}));

const tag = `csi${Date.now().toString(36)}`;
const RATE = 45;
const TAX = 13;

let ref: Reference;
let admin = '';
let operator = '';
/** $45 an hour. `exempt` pays no tax, `rateless` has no rate yet. */
let dynacare = '';
let exempt = '';
let rateless = '';
let customers: string[] = [];
let taxBefore = TAX;

type Body = Record<string, unknown>;
const asAdmin = () => authHeader(admin);
const asOperator = () => authHeader(operator);
const inv = (path: string) => `/api/invoices${path}`;

/** Each shift gets its own day, so those of one driver never overlap. */
let day = 0;
async function worked(seconds: number, over: Partial<Prisma.CustomerShiftUncheckedCreateInput> = {}) {
  const startedAt = over.startedAt ? new Date(over.startedAt) : new Date(Date.UTC(2026, 0, 5 + day++, 14, 2, 13));
  const { id } = await prisma.customerShift.create({
    data: {
      clientId: dynacare,
      driverId: ref.driverId,
      origin: 'DISPATCH',
      status: 'ENDED',
      requestedAt: startedAt,
      requestedByUserId: 'test',
      requestedByName: 'Sara Khan',
      approvedByName: 'Sara Khan',
      startedAt,
      startedBy: 'DRIVER',
      endedAt: new Date(startedAt.getTime() + seconds * 1000),
      endedBy: 'DRIVER',
      ...over,
    },
  });
  return id;
}

async function newInvoice(clientId = dynacare, consignmentIds: string[] = []) {
  const res = await api.post(inv('')).set(asAdmin()).send({ clientId, consignmentIds });
  if (res.status !== 201) throw new Error(`invoice: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}
const add = (id: string, ...shiftIds: string[]) =>
  api.post(inv(`/${id}/shift-lines`)).set(asAdmin()).send({ shiftIds });
const edit = (id: string, lineId: string, body: Body) =>
  api.patch(inv(`/${id}/shift-lines/${lineId}`)).set(asAdmin()).send(body);
const remove = (id: string, lineId: string) => api.delete(inv(`/${id}/shift-lines/${lineId}`)).set(asAdmin());
const patch = (id: string, body: Body) => api.patch(inv(`/${id}`)).set(asAdmin()).send(body);
const approve = (id: string) => api.post(inv(`/${id}/approve`)).set(asAdmin());
const shiftPost = (id: string, path: string, body: Body = {}) =>
  api.post(`/api/customer-shifts/${id}${path}`).set(asOperator()).send(body);
const shiftOf = async (id: string, as = asAdmin()) => (await api.get(`/api/customer-shifts/${id}`).set(as)).body.data;
const onInvoice = async (id: string) => (await prisma.customerShift.findUniqueOrThrow({ where: { id } })).onInvoice;
const billing = async (id: string) =>
  (await prisma.customerShiftEvent.findMany({ where: { shiftId: id }, orderBy: { at: 'asc' } })).map((e) => e.kind);

const cents = (n: number) => Math.round(n * 100);
interface Totals {
  shiftTotal: number; shiftCount: number; baseTotal: number; serviceTotal: number; levyTotal: number;
  taxTotal: number; grandTotal: number; discountPct: number; discountAmount: number;
  lines: Array<{ baseAmount: number; taxAmount: number; grandTotal: number }>;
  shiftLines: Array<{
    id: string; shiftId: string; hourlyRate: number | null; amount: number; taxAmount: number; grandTotal: number;
  }>;
}

/** The invoice as it is stored now, after checking that its totals are the sum of its lines. */
async function invoice(id: string) {
  const res = await api.get(inv(`/${id}`)).set(asAdmin());
  expect(res.status).toBe(200);
  const i = res.body as Totals & Body;
  const sum = (values: number[]) => values.reduce((s, v) => s + cents(v), 0);
  expect(cents(i.shiftTotal)).toBe(sum(i.shiftLines.map((l) => l.amount)));
  expect(cents(i.taxTotal)).toBe(sum([...i.lines, ...i.shiftLines].map((l) => l.taxAmount)));
  const before = sum([...i.lines, ...i.shiftLines].map((l) => l.grandTotal));
  expect(cents(i.grandTotal) + cents(i.discountAmount)).toBe(before);
  expect(cents(i.baseTotal) + cents(i.serviceTotal) + cents(i.levyTotal) + cents(i.shiftTotal) + cents(i.taxTotal)).toBe(before);
  expect(i.shiftCount).toBe(i.shiftLines.length);
  return i;
}

beforeAll(async () => {
  ref = await seedReference();
  admin = await getToken();
  operator = (await ensureConsoleUser({ email: `shift-bill@${TEST_DOMAIN}`, name: 'Sara Khan' })).token;
  const customer = async (name: string, data: Partial<Prisma.ClientUncheckedCreateInput>) =>
    (await prisma.client.create({ data: { name: `${tag} ${name}`, code: `${tag}${name}`.toUpperCase(), billByHours: true, ...data } })).id;
  dynacare = await customer('a', { shiftHourlyRate: RATE });
  exempt = await customer('b', { shiftHourlyRate: RATE, taxExempt: true });
  rateless = await customer('c', {});
  customers = [dynacare, exempt, rateless];
  taxBefore = (await api.get(inv('/settings')).set(asAdmin())).body.taxPct;
  await api.put(inv('/settings')).set(asAdmin()).send({ taxPct: TAX }).expect(200);
});

afterEach(async () => {
  await prisma.invoice.deleteMany({ where: { clientId: { in: customers } } });
  await prisma.customerShift.deleteMany({ where: { clientId: { in: customers } } });
  await prisma.consignment.deleteMany({ where: { clientId: { in: customers } } });
  await prisma.client.update({ where: { id: dynacare }, data: { shiftHourlyRate: RATE } });
});

afterAll(async () => {
  await api.put(inv('/settings')).set(asAdmin()).send({ taxPct: taxBefore }).expect(200);
  await prisma.client.deleteMany({ where: { id: { in: customers } } });
});

describe('shifts to choose from', () => {
  const list = async (query: string) => (await api.get(inv(`/shift-candidates?${query}`)).set(asAdmin())).body;

  it('are the ended ones of this customer that no invoice has, each at its price', async () => {
    const night = await worked(3600, { startedAt: new Date('2026-06-02T03:30:00Z') }); // 11:30 PM on June 1
    const long = await worked(29_285, {
      startedAt: new Date('2026-06-03T13:00:00Z'), breakSeconds: 5, startLat: 43.5, startLng: -79.5,
      correctedAt: new Date(), correctedByName: 'Omar', correctReason: 'Gate log',
    });
    await worked(60, { clientId: exempt });
    await worked(60, { status: 'CANCELLED' });
    await worked(60, { status: 'RUNNING', startedAt: new Date('2026-06-05T13:00:00Z'), endedAt: null });
    const billed = await worked(60);
    await add(await newInvoice(), billed).expect(200);

    const { billByHours, hourlyRate, data } = await list(`clientId=${dynacare}`);
    expect(billByHours).toBe(true);
    expect(hourlyRate).toBe(RATE);
    expect(data.map((s: { id: string }) => s.id)).toEqual([night, long]);
    expect(data[1]).toMatchObject({
      driver: { id: ref.driverId, name: 'Test Driver' }, workedSeconds: 29_285, breakSeconds: 5, billedSeconds: 29_280,
      amount: 366, approvedBy: 'Sara Khan', startPoint: { lat: 43.5, lng: -79.5 }, endPoint: null,
      correction: { by: 'Omar', reason: 'Gate log' }, issue: null,
    });
    const ids = async (query: string) => (await list(`clientId=${dynacare}&${query}`)).data.map((s: { id: string }) => s.id);
    expect(await ids('from=2026-06-01&to=2026-06-01')).toEqual([night]);
    expect(await ids('from=2026-06-02')).toEqual([long]);
    expect((await api.get(inv('/shift-candidates?clientId=nobody')).set(asAdmin())).status).toBe(404);
  });

  it('have no amount while the customer has no rate', async () => {
    await worked(3600, { clientId: rateless });
    expect(await list(`clientId=${rateless}`)).toMatchObject({ hourlyRate: null, data: [{ billedSeconds: 3600, amount: 0 }] });
  });
});

describe('the money', () => {
  it('is the exact seconds times the rate, to the cent, plus the tax', async () => {
    const id = await newInvoice();
    const shifts = [await worked(29_280), await worked(1), await worked(29_285), await worked(30_480, { breakSeconds: 1200 })];
    const res = await add(id, ...shifts);
    expect(res.status).toBe(200);
    expect(res.body.shiftLines).toMatchObject([
      { billedSeconds: 29_280, hourlyRate: 45, amount: 366, taxPct: 13, taxAmount: 47.58, grandTotal: 413.58 },
      { billedSeconds: 1, amount: 0.01, taxAmount: 0, grandTotal: 0.01 },
      { billedSeconds: 29_285, amount: 366.06, taxAmount: 47.59, grandTotal: 413.65 },
      { workedSeconds: 30_480, breakSeconds: 1200, billedSeconds: 29_280, amount: 366 },
    ]);
    expect(await invoice(id)).toMatchObject({ shiftTotal: 1098.07, taxTotal: 142.75, grandTotal: 1240.82, shiftCount: 4, consignmentCount: 0 });
    const list = await api.get(inv(`?clientId=${dynacare}`)).set(asAdmin());
    expect(list.body).toMatchObject([{ id, shiftTotal: 1098.07, shiftCount: 4, grandTotal: 1240.82 }]);
  });

  it('stays the sum of its lines through every change', async () => {
    const id = await newInvoice();
    const [first, second] = [await worked(29_280), await worked(7_777)];
    await add(id, first).expect(200);
    await add(id, second).expect(200);
    let now = await invoice(id);
    const line = now.shiftLines.find((l) => l.shiftId === first)!;
    const other = now.shiftLines.find((l) => l.shiftId === second)!;

    expect((await edit(id, line.id, { billedSeconds: 28_800, reason: 'Agreed 8 hours' })).status).toBe(200);
    now = await invoice(id);
    expect(now.shiftLines.find((l) => l.id === line.id)).toMatchObject({
      workedSeconds: 29_280, billedSeconds: 28_800, amount: 360, taxAmount: 46.8,
      edit: { by: 'Test Admin', reason: 'Agreed 8 hours' },
    });
    await edit(id, other.id, { hourlyRate: 47.35, reason: 'Night rate' }).expect(200);
    now = await invoice(id);
    expect(now.shiftLines.find((l) => l.id === other.id)).toMatchObject({ hourlyRate: 47.35, amount: 102.29 });

    await patch(id, { discountPct: 10 }).expect(200);
    now = await invoice(id);
    // 360 + 102.29 and 46.80 + 13.30 of tax are 522.39.
    expect(now).toMatchObject({ shiftTotal: 462.29, taxTotal: 60.1, discountAmount: 52.24, grandTotal: 470.15 });
    await edit(id, other.id, { billedSeconds: 7_200, reason: 'Agreed 2 hours' }).expect(200);
    await invoice(id);

    await remove(id, line.id).expect(200);
    now = await invoice(id);
    expect(now).toMatchObject({ shiftTotal: 94.7, shiftCount: 1, grandTotal: 96.31 });
    expect(await onInvoice(first)).toBe(false);

    await api.delete(inv(`/${id}`)).set(asAdmin()).expect(204);
    expect(await onInvoice(second)).toBe(false);
    expect(await billing(first)).toEqual(['BILLED', 'BILL_CHANGED', 'UNBILLED']);
    expect(await billing(second)).toEqual(['BILLED', 'BILL_CHANGED', 'BILL_CHANGED', 'UNBILLED']);
    // And both can be billed again.
    await add(await newInvoice(), first, second).expect(200);
  });

  it('has no tax for an exempt customer', async () => {
    const id = await newInvoice(exempt);
    await add(id, await worked(29_280, { clientId: exempt })).expect(200);
    expect(await invoice(id)).toMatchObject({ shiftTotal: 366, taxTotal: 0, grandTotal: 366 });
  });

  it('is copied: a new rate for the customer leaves an invoice alone', async () => {
    const id = await newInvoice();
    await add(id, await worked(29_280)).expect(200);
    await prisma.client.update({ where: { id: dynacare }, data: { shiftHourlyRate: 99 } });
    expect(await invoice(id)).toMatchObject({ shiftTotal: 366, shiftLines: [{ hourlyRate: 45 }] });
    await add(id, await worked(3600)).expect(200);
    expect((await invoice(id)).shiftTotal).toBe(465);
  });

  it('adds up with an order on the same invoice', async () => {
    const order = await prisma.consignment.create({
      data: {
        orderNo: `${tag}-1`, clientId: dynacare, status: 'DELIVERED', driverId: ref.driverId, serviceLevelId: ref.serviceLevelId,
        senderName: 'Sender', senderLine1: '1 Pickup Rd', senderCity: 'Toronto',
        receiverName: 'Receiver', receiverLine1: '1 King St W', receiverCity: 'Toronto', receiverPostcode: 'M5V 2T6',
        // Monday morning in Toronto, so nothing is after hours.
        pickupAfter: new Date('2026-03-16T14:00:00Z'), pickupBefore: new Date('2026-03-16T15:00:00Z'),
        deliverAfter: new Date('2026-03-16T15:00:00Z'), deliverBefore: new Date('2026-03-16T18:00:00Z'),
        deliveredAt: new Date('2026-03-16T17:00:00Z'), billableDistanceM: 0,
        items: { create: [{ description: 'Box', qty: 1 }] },
      },
    });
    const id = await newInvoice(dynacare, [order.id]);
    const lineId = (await api.get(inv(`/${id}`)).set(asAdmin())).body.lines[0].id;
    // No rate card, so an admin types the price, while another one adds the shift.
    const shift = await worked(29_280);
    const both = await Promise.all([
      api.patch(inv(`/${id}/lines/${lineId}`)).set(asAdmin()).send({ baseAmount: 100.55 }),
      add(id, shift),
    ]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(await invoice(id)).toMatchObject({
      baseTotal: 100.55, shiftTotal: 366, taxTotal: 60.65, grandTotal: 527.2, consignmentCount: 1, shiftCount: 1,
    });
    await patch(id, { discountPct: 12.5 }).expect(200);
    expect(await invoice(id)).toMatchObject({ discountAmount: 65.9, grandTotal: 461.3 });

    const { lines } = await print(id);
    expect(lines.indexOf(`${tag}-1`)).toBeGreaterThan(-1);
    expect(lines.indexOf('DRIVER SHIFTS')).toBeGreaterThan(lines.indexOf(`${tag}-1`));
    const value = (label: string) => lines[lines.indexOf(label) + 1];
    expect(value('Freight (1 consignment)')).toBe('$100.55');
    expect(value('Driver shifts (1), 8:08:00')).toBe('$366.00');
    expect(value('Sub total')).toBe('$466.55');
    expect(value('Grand total')).toBe('$461.30');

    await api.delete(inv(`/${id}/lines/${lineId}`)).set(asAdmin()).expect(200);
    expect(await invoice(id)).toMatchObject({ baseTotal: 0, grandTotal: 361.88 });
  });
});

describe('a shift is billed once', () => {
  const already = 'A shift of Test Driver is already on an invoice.';

  it('on one invoice or another, and once when it is named twice', async () => {
    const [one, other] = [await newInvoice(), await newInvoice()];
    const shift = await worked(3600);
    expect((await add(one, shift, shift)).body.shiftLines).toHaveLength(1);
    for (const id of [one, other]) {
      const again = await add(id, shift);
      expect(again.status).toBe(409);
      expect(again.body.error.message).toBe(already);
    }
    expect((await invoice(other)).shiftCount).toBe(0);
  });

  it('also by two admins at the same moment', async () => {
    for (let round = 0; round < 4; round++) {
      const ids = [await newInvoice(), await newInvoice()];
      const shift = await worked(3600);
      const answers = await Promise.all(ids.map((id) => add(id, shift)));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      expect(answers.find((a) => a.status === 409)!.body.error.message).toBe(already);
      const totals = await Promise.all(ids.map((id) => invoice(id)));
      expect(totals.map((t) => t.shiftTotal).sort()).toEqual([0, 45]);
      expect(await billing(shift)).toEqual(['BILLED']);
    }
  });

  it('while the invoice that has them is deleted: never an error, never on two', async () => {
    for (let round = 0; round < 6; round++) {
      const [old, next] = [await newInvoice(), await newInvoice()];
      const shifts = [];
      for (let i = 0; i < 12; i++) shifts.push(await worked(3600));
      await add(old, ...shifts).expect(200);
      const [gone, added] = await Promise.all([api.delete(inv(`/${old}`)).set(asAdmin()), add(next, ...shifts)]);
      expect(gone.status).toBe(204);
      expect([200, 409]).toContain(added.status);
      const billed = added.status === 200;
      expect((await invoice(next)).shiftCount).toBe(billed ? 12 : 0);
      expect(await prisma.customerShift.count({ where: { id: { in: shifts }, onInvoice: billed } })).toBe(12);
    }
  });

  it('two different ones, added to one invoice at the same moment, are both in the total', async () => {
    const id = await newInvoice();
    const shifts = [await worked(3600), await worked(7200), await worked(1800)];
    const answers = await Promise.all(shifts.map((s) => add(id, s)));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(await invoice(id)).toMatchObject({ shiftTotal: 157.5, shiftCount: 3 });
  });

  it('only when it ended, belongs to this customer and exists; else nothing is added', async () => {
    const id = await newInvoice();
    const good = await worked(3600);
    const cases: Array<[string, number]> = [
      [await worked(60, { clientId: exempt }), 400],
      [await worked(60, { status: 'RUNNING', startedAt: new Date('2026-08-01T13:00:00Z'), endedAt: null }), 409],
      [await worked(60, { status: 'CANCELLED' }), 409],
      ['no-such-shift', 404],
    ];
    for (const [bad, status] of cases) expect((await add(id, good, bad)).status).toBe(status);
    expect((await invoice(id)).shiftCount).toBe(0);
    expect(await onInvoice(good)).toBe(false);
    expect(await billing(good)).toEqual([]);
    expect((await add('no-such-invoice', good)).status).toBe(404);
  });
});

describe('an invoice that is closed or approved', () => {
  it('closed takes no shift on or off, but the hours can still change; approved is locked', async () => {
    const id = await newInvoice();
    const [on, off] = [await worked(3600), await worked(3600)];
    const lineId = (await add(id, on)).body.shiftLines[0].id as string;

    await patch(id, { status: 'CLOSED' }).expect(200);
    expect((await add(id, off)).status).toBe(409);
    expect((await remove(id, lineId)).status).toBe(409);
    await edit(id, lineId, { billedSeconds: 1800, reason: 'Agreed half' }).expect(200);
    expect((await invoice(id)).shiftTotal).toBe(22.5);

    await approve(id).expect(200);
    for (const res of [
      await add(id, off), await remove(id, lineId), await edit(id, lineId, { billedSeconds: 1, reason: 'Again' }),
      await api.delete(inv(`/${id}`)).set(asAdmin()),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.message).toContain('approved and locked');
    }
    expect(await invoice(id)).toMatchObject({ status: 'APPROVED', shiftTotal: 22.5 });
    expect(await onInvoice(on)).toBe(true);
  });

  it('is never approved with a shift without a rate that is added at the same moment', async () => {
    for (let i = 0; i < 8; i++) {
      const id = await newInvoice(rateless);
      const priced = (await add(id, await worked(3600, { clientId: rateless, startedAt: new Date(Date.UTC(2026, 4, 1 + i, 1)) }))).body.shiftLines[0];
      await api.patch(inv(`/${id}/shift-lines/${priced.id}`)).set(asAdmin()).send({ hourlyRate: 20 }).expect(200);
      const late = await worked(3600, { clientId: rateless, startedAt: new Date(Date.UTC(2026, 4, 1 + i, 9)) });
      await Promise.all([approve(id), add(id, late)]);
      const now = await invoice(id);
      const unpriced = now.shiftLines.some((l) => l.hourlyRate === null);
      expect(now.status === 'APPROVED' && unpriced).toBe(false);
    }
  });

  it('cannot be approved while a shift has no rate; typing the first one needs no reason', async () => {
    const id = await newInvoice(rateless);
    const shift = await worked(3600, { clientId: rateless });
    const line = (await add(id, shift)).body.shiftLines[0];
    expect(line).toMatchObject({ hourlyRate: null, amount: 0 });
    const refused = await approve(id);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain('has no hourly rate yet');

    expect((await edit(id, line.id, { hourlyRate: 40, billedSeconds: 1800 })).status).toBe(400);
    const typed = await edit(id, line.id, { hourlyRate: 40 });
    expect(typed.body.shiftLines[0]).toMatchObject({ hourlyRate: 40, amount: 40, taxAmount: 5.2, edit: null });
    expect((await edit(id, line.id, { hourlyRate: 41 })).body.error.message).toContain('Say why');
    await approve(id).expect(200);
  });

  it('with nothing but shifts on it can be approved and sent', async () => {
    const id = await newInvoice();
    expect((await approve(id)).status).toBe(409);
    await add(id, await worked(3600)).expect(200);
    await approve(id).expect(200);
    // Past "nothing to send": the lab has no mail server.
    const res = await api.post(inv(`/${id}/send`)).set(asAdmin()).send({ to: ['a@b.co'] });
    expect(res.status).toBe(503);
  });

  it('an edit that changes nothing, or is impossible, is refused', async () => {
    const id = await newInvoice();
    const lineId = (await add(id, await worked(3600))).body.shiftLines[0].id as string;
    const bad = [
      { reason: 'Because' }, { billedSeconds: 3600, hourlyRate: 45, reason: 'Because' }, { billedSeconds: 1800 },
      { billedSeconds: -1, reason: 'Because' }, { billedSeconds: 1.5, reason: 'Because' },
      { hourlyRate: 45.123, reason: 'Because' }, { hourlyRate: 0, reason: 'Because' }, { amount: 5, reason: 'Because' },
    ];
    for (const body of bad) expect([body, (await edit(id, lineId, body)).status]).toEqual([body, 400]);
    expect((await edit(id, 'no-such-line', { billedSeconds: 1, reason: 'Because' })).status).toBe(404);
    expect((await edit(await newInvoice(), lineId, { billedSeconds: 1, reason: 'Because' })).status).toBe(404);
    expect((await invoice(id)).shiftTotal).toBe(45);
  });
});

describe('a shift on an invoice', () => {
  it('cannot be corrected, reopened or cancelled until it is taken off', async () => {
    const id = await newInvoice();
    const shift = await worked(3600);
    const lineId = (await add(id, shift)).body.shiftLines[0].id as string;
    const moves: Array<[string, Body]> = [
      ['/correct', { breakSeconds: 60, reason: 'Break' }], ['/reopen', { reason: 'Too early' }], ['/cancel', { reason: 'Mistake' }],
    ];
    for (const [path, body] of moves) {
      const res = await shiftPost(shift, path, body);
      expect([path, res.status, res.body.error.code]).toEqual([path, 409, 'SHIFT_ON_INVOICE']);
    }
    await remove(id, lineId).expect(200);
    expect((await shiftPost(shift, '/correct', moves[0]![1])).body.data).toMatchObject({ paidSeconds: 3540, onInvoice: false });
  });

  it('billed while it is corrected: the invoice has the hours the shift has', async () => {
    for (let round = 0; round < 4; round++) {
      const id = await newInvoice();
      const shift = await worked(3600);
      const [corrected, added] = await Promise.all([
        shiftPost(shift, '/correct', { breakSeconds: 600, reason: 'Break' }),
        add(id, shift),
      ]);
      expect(added.status).toBe(200);
      const { paidSeconds } = await shiftOf(shift);
      expect(added.body.shiftLines[0].billedSeconds).toBe(paidSeconds);
      expect(paidSeconds).toBe(corrected.status === 200 ? 3000 : 3600);
      if (corrected.status !== 200) expect(corrected.body.error.code).toBe('SHIFT_ON_INVOICE');
    }
  });

  it('shows an admin the invoice and the money, and an operator neither', async () => {
    const id = await newInvoice();
    const shift = await worked(29_280);
    const lineId = (await add(id, shift)).body.shiftLines[0].id as string;
    await edit(id, lineId, { hourlyRate: 42.5, reason: 'Agreed at $42.50' }).expect(200);
    await remove(id, lineId).expect(200);
    await add(id, shift).expect(200);

    const seen = await shiftOf(shift, asOperator());
    expect(seen.events.map((e: { kind: string }) => e.kind)).toEqual(['BILLED', 'BILL_CHANGED', 'UNBILLED', 'BILLED']);
    expect(seen).not.toHaveProperty('invoice');
    expect(JSON.stringify(seen)).not.toMatch(/hourlyRate|amount|rate|42\.5|345\.67|366/i);

    const full = await shiftOf(shift);
    const { number } = await prisma.invoice.findUniqueOrThrow({ where: { id } });
    expect(full.invoice).toEqual({ id, number });
    expect(full.events[1]).toMatchObject({
      by: 'Test Admin', role: 'admin', reason: 'Agreed at $42.50',
      before: { invoice: number, billedSeconds: 29_280, hourlyRate: 45, amount: 366 },
      after: { invoice: number, billedSeconds: 29_280, hourlyRate: 42.5, amount: 345.67 },
    });
    for (const path of ['/live', '/', '/customers']) {
      const res = await api.get(`/api/customer-shifts${path}`).set(asOperator());
      expect(JSON.stringify(res.body)).not.toMatch(/hourlyRate|amount/i);
    }
  });

  it('says in its history that the invoice was deleted', async () => {
    const id = await newInvoice();
    const shift = await worked(3600);
    await add(id, shift).expect(200);
    const { number } = await prisma.invoice.findUniqueOrThrow({ where: { id } });
    await api.delete(inv(`/${id}`)).set(asAdmin()).expect(204);
    const { events, invoice: none } = await shiftOf(shift);
    expect(none).toBeNull();
    expect(events.at(-1)).toMatchObject({
      kind: 'UNBILLED', by: 'Test Admin', reason: `Invoice ${number} was deleted`, before: { invoice: number, amount: 45 },
    });
  });
});

describe('who may bill', () => {
  it('not an operator', async () => {
    const id = await newInvoice();
    const shift = await worked(3600);
    const lineId = (await add(id, shift)).body.shiftLines[0].id as string;
    const as = asOperator();
    const answers = [
      await api.get(inv(`/shift-candidates?clientId=${dynacare}`)).set(as),
      await api.post(inv(`/${id}/shift-lines`)).set(as).send({ shiftIds: [shift] }),
      await api.patch(inv(`/${id}/shift-lines/${lineId}`)).set(as).send({ billedSeconds: 1, reason: 'Because' }),
      await api.delete(inv(`/${id}/shift-lines/${lineId}`)).set(as),
    ];
    expect(answers.map((a) => a.status)).toEqual([403, 403, 403, 403]);
    expect((await invoice(id)).shiftCount).toBe(1);
  });

  it('and a customer with shifts cannot be deleted', async () => {
    await worked(3600);
    const res = await api.delete(`/api/clients/${dynacare}`).set(asAdmin());
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(`"${tag} a" has 1 driver shift(s) — deactivate it instead`);
  });
});

/* ------------------------------------------------------------- the PDF */

/**
 * Everything the PDF prints, page by page. pdfkit compresses each page and writes the words
 * as hex between kerning numbers.
 */
function printed(body: Buffer): string[][] {
  const pages: string[][] = [];
  for (const m of body.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
    let page: string;
    try {
      page = inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1');
    } catch {
      continue; // a picture, not a page
    }
    const runs = [...page.matchAll(/\[([^\]]*)\] TJ/g)];
    if (runs.length === 0) continue;
    pages.push(
      runs.map((run) =>
        Buffer.from([...run[1]!.matchAll(/<([0-9a-f]*)>/g)].map((h) => h[1]).join(''), 'hex').toString('latin1'),
      ),
    );
  }
  return pages;
}

async function print(id: string) {
  const res = await api.get(inv(`/${id}/invoice.pdf`)).set(asAdmin()).responseType('blob');
  expect(res.status).toBe(200);
  const body = res.body as Buffer;
  expect(body.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  const pages = printed(body);
  return { pages, lines: pages.flat(), count: Number(/\/Count (\d+)/.exec(body.toString('latin1'))![1]) };
}

describe('the printed invoice', () => {
  it('of one shift has the exact times, both places, the hours, the rate and the amounts', async () => {
    const id = await newInvoice();
    await add(
      id,
      await worked(29_285 + 1800, {
        startedAt: new Date('2026-10-19T13:02:13Z'), breakSeconds: 1800,
        startLat: 43.65107, startLng: -79.347015, endLat: 43.7001234, endLng: -79.4,
      }),
      // Over midnight in Toronto, and no place for its end.
      await worked(7200, { startedAt: new Date('2026-10-21T02:59:59Z'), startLat: 43.1, startLng: -79.2 }),
    ).expect(200);

    const { lines, count } = await print(id);
    expect(count).toBe(1);
    const at = lines.indexOf('DRIVER SHIFTS');
    expect(lines.slice(at + 1, at + 9)).toEqual(['Driver', 'Start', 'End', 'Hours', 'Rate / h', 'Amount', 'Tax', 'Total']);
    expect(lines.slice(at + 9, at + 9 + 21)).toEqual([
      'Test Driver', '9:02:13 AM', '5:40:18 PM', '8:08:05', '$45.00', '$366.06', '$47.59', '$413.65',
      '2026-10-19', '43.651070, -79.347015', '43.700123, -79.400000', '0:30:00 break',
      'Test Driver', '10:59:59 PM', 'Oct 21, 12:59:59 AM', '2:00:00', '$45.00', '$90.00', '$11.70', '$101.70',
      '2026-10-20',
    ]);
    expect(lines).toContain('Location not recorded');
    // Shifts only: nothing about consignments.
    expect(lines.join('\n')).not.toMatch(/consignment/i);
    const value = (label: string) => lines[lines.indexOf(label) + 1];
    expect(value('Driver shifts (2), 10:08:05')).toBe('$456.06');
    expect(value('Sub total')).toBe('$456.06');
    expect(value('Tax 13%')).toBe('$59.29');
    expect(lines).toContain('$515.35');
  });

  it('of many shifts runs over pages, loses none, and adds up to the last odd second', async () => {
    const id = await newInvoice();
    const seconds = Array.from({ length: 75 }, (_, i) => 20_001 + i * 397);
    const rows = seconds.map((s, i) => {
      const startedAt = new Date(Date.UTC(2025, 0, 6 + i, 14, i % 60, (i * 7) % 60));
      return {
        id: randomUUID(), clientId: dynacare, driverId: ref.driverId, origin: 'MANUAL', status: 'ENDED',
        requestedAt: startedAt, requestedByUserId: 'test', requestedByName: 'Sara Khan',
        startedAt, endedAt: new Date(startedAt.getTime() + s * 1000),
        startLat: 43 + i / 1000, startLng: -79 - i / 1000, endLat: 44 + i / 1000, endLng: -78 - i / 1000,
      };
    });
    await prisma.customerShift.createMany({ data: rows });
    await add(id, ...rows.map((r) => r.id)).expect(200);

    const exact = (s: number) => (2n * BigInt(s) * 4500n + 3600n) / 7200n;
    const total = seconds.reduce((sum, s) => sum + exact(s), 0n);
    expect(cents((await invoice(id)).shiftTotal)).toBe(Number(total));

    const { pages, lines, count } = await print(id);
    expect(count).toBeGreaterThanOrEqual(3);
    expect(pages).toHaveLength(count);
    for (const [i, s] of seconds.entries()) {
      const row = lines.indexOf(`${(43 + i / 1000).toFixed(6)}, ${(-79 - i / 1000).toFixed(6)}`);
      expect(lines[row + 1]).toBe(`${(44 + i / 1000).toFixed(6)}, ${(-78 - i / 1000).toFixed(6)}`);
      expect(lines.slice(row - 9, row - 3)).toEqual([
        'Test Driver', expect.stringMatching(/^\d{1,2}:\d\d:\d\d [AP]M$/), expect.stringMatching(/^\d{1,2}:\d\d:\d\d [AP]M$/),
        hms(s), '$45.00', `$${(Number(exact(s)) / 100).toFixed(2)}`,
      ]);
    }
    expect(lines.filter((l) => l === 'Test Driver')).toHaveLength(75);
    // Every page with shifts has their heads, and the last page the whole total.
    for (const page of pages) if (page.includes('Test Driver')) expect(page).toContain('DRIVER SHIFTS');
    expect(pages.at(-1)!.join('\n')).toContain(hms(seconds.reduce((a, b) => a + b, 0)));
  });

  it('cuts off no figure of a whole day at a high rate', async () => {
    const id = await newInvoice();
    await prisma.client.update({ where: { id: dynacare }, data: { shiftHourlyRate: 999.99 } });
    await add(
      id,
      await worked(86_399, {
        startedAt: new Date('2026-11-29T04:59:58Z'), breakSeconds: 36_059,
        startLat: -43.651071, startLng: -179.347015, endLat: -43.651071, endLng: -179.347015,
      }),
    ).expect(200);
    const { lines } = await print(id);
    expect(lines).toEqual(
      expect.arrayContaining([
        'Nov 29, 11:59:57 PM', '-43.651071, -179.347015', '10:00:59 break',
        '13:59:00', '$999.99', '$13,983.19', '$1,817.81', '$15,801.00',
      ]),
    );
    // What does not fit its column ends in an ellipsis.
    expect(lines.filter((l) => l.includes('\x85'))).toEqual([]);
  });
});
