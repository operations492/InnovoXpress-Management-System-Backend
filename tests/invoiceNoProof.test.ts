/**
 * What an operator's correction does to the money.
 *
 * Waiting runs from the last arrival BEFORE a stop's current proof; a stop with
 * no current proof is charged none, and the line says so. A job that is no
 * longer Delivered keeps the price it was invoiced at and refuses a new one.
 *
 * Real card, orders and invoices through the real services. The orders are
 * written straight to the database: how they got into these states is tested
 * elsewhere.
 */
import { randomUUID } from 'node:crypto';
import type { ConsignmentStatus, PodLeg } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/config/prisma.js';
import * as invoices from '../src/modules/invoices/invoices.service.js';
import { waitsOf } from '../src/modules/invoices/pricing.service.js';

const NO_PICKUP = 'No pickup proof, so no pickup waiting is charged';
const NO_DELIVERY = 'No delivery proof, so no delivery waiting is charged';

/** The card: $100 flat, 15 free minutes a job, then $2 a minute. No levy, no tax. */
const BASE = 100;
const FREE_MIN = 15;
const PER_MIN = 2;

const tag = `np${Date.now().toString(36)}`;
const actor = { id: randomUUID(), email: `${tag}@test.innovoxpress.local` };
const orderIds: string[] = [];
const invoiceIds: string[] = [];

let clientId = '';
/** A customer no card can price: the job goes on by hand. */
let cardlessId = '';
let driverId = '';
let serviceLevelId = '';
let cardId = '';
let zoneListId = '';
let seq = 0;

/** A weekday, 10:00 in Toronto being 15:00 UTC, so nothing here is after hours. */
const at = (hhmm: string) => new Date(`2026-03-10T${hhmm}:00.000Z`);

type Step = [ConsignmentStatus, string];
type Proof = { leg: PodLeg; at: string; supersededAt?: string; lateAs?: 'COUNTED' };

/** Pickup 45 min (15:00 to 15:45), delivery 20 min (17:00 to 17:20). */
const PICKUP_STEPS: Step[] = [['AT_PICKUP', '15:00'], ['PICKED_UP', '15:45']];
const DELIVERY_STEPS: Step[] = [
  ['EN_ROUTE_TO_DELIVERY', '16:00'],
  ['AT_DELIVERY', '17:00'],
  ['DELIVERED', '17:20'],
];
const PICKUP: Proof = { leg: 'PICKUP', at: '15:45' };
const DELIVERY: Proof = { leg: 'DELIVERY', at: '17:20' };

async function order(o: {
  steps: Step[];
  proofs: Proof[];
  clientId?: string;
  pickedUpAt?: string;
  deliveredAt?: string;
}): Promise<string> {
  const row = await prisma.consignment.create({
    data: {
      orderNo: `${tag}-${++seq}`,
      clientId: o.clientId ?? clientId,
      status: 'DELIVERED',
      driverId,
      serviceLevelId,
      senderName: 'Sender',
      senderLine1: '1 Pickup Rd',
      senderCity: 'Toronto',
      receiverName: 'Receiver',
      receiverLine1: '1 King St W',
      receiverCity: 'Toronto',
      receiverPostcode: 'M5V 2T6',
      pickupAfter: at('15:00'),
      pickupBefore: at('16:00'),
      deliverAfter: at('16:00'),
      deliverBefore: at('18:00'),
      pickedUpAt: at(o.pickedUpAt ?? '15:45'),
      deliveredAt: at(o.deliveredAt ?? '17:20'),
      // Known, so pricing never asks the routing engine.
      billableDistanceM: 0,
      items: { create: [{ description: 'Box', qty: 1 }] },
      trackingEvents: {
        create: o.steps.map(([toStatus, hhmm]) => ({ toStatus, driverId, recordedAt: at(hhmm) })),
      },
      proofs: {
        create: o.proofs.map((p, i) => ({
          leg: p.leg,
          capturedAt: at(p.at),
          supersededAt: p.supersededAt ? at(p.supersededAt) : null,
          supersededReason: p.supersededAt ? 'Moved back by dispatch' : null,
          lateAs: p.lateAs ?? null,
          photoPath: `${tag}/${seq}/${p.leg}/photo-${i}.jpg`,
          photoMime: 'image/jpeg',
          photoBytes: 1,
          signaturePath: `${tag}/${seq}/${p.leg}/signature-${i}.png`,
          signatureMime: 'image/png',
          signatureBytes: 1,
        })),
      },
    },
    select: { id: true },
  });
  orderIds.push(row.id);
  return row.id;
}

/** A saved quote the rate card does not agree with: $300 flat, no free minutes, $3 a minute. */
function quoteFor(consignmentId: string) {
  return prisma.quote.create({
    data: {
      ref: `Q-${String(Date.now()).slice(-6)}${++seq}`,
      version: 1,
      consignmentId,
      clientId,
      clientName: 'Customer',
      clientCode: 'C',
      serviceLevelId,
      serviceLevelName: 'Level',
      pickupLine1: '1 Pickup Rd',
      pickupCity: 'Toronto',
      pickupLat: 43.6,
      pickupLng: -79.4,
      dropLine1: '1 King St W',
      dropCity: 'Toronto',
      dropPostcode: 'M5V 2T6',
      dropLat: 43.6,
      dropLng: -79.4,
      distanceKm: 0,
      distanceSource: 'TYPED',
      match: 'NO_MATCH',
      matchReason: 'NO_CARD',
      matchMessage: 'No card',
      pricedOn: new Date('2026-03-10'),
      base: 300,
      freeKm: 0,
      ratePerKm: 0,
      freeWaitMinutes: 0,
      waitRatePerMinute: 3,
      levyPct: 0,
      taxPct: 0,
      baseAmount: 300,
      distanceAmount: 0,
      serviceAmount: 0,
      levyAmount: 0,
      subTotal: 300,
      taxAmount: 0,
      total: 300,
      inputsKey: 'k',
      calcHash: 'h',
      createdByEmail: actor.email,
    },
    select: { id: true },
  });
}

async function invoice(ids: string[], forClient = clientId) {
  const dto = await invoices.createInvoice({ clientId: forClient, consignmentIds: ids }, actor.id);
  invoiceIds.push(dto.id);
  return dto;
}

type InvoiceDto = Awaited<ReturnType<typeof invoices.getInvoice>>;
const linesOf = (dto: InvoiceDto) => ('lines' in dto ? dto.lines : undefined) ?? [];
const lineOf = (dto: InvoiceDto, consignmentId: string) => {
  const line = linesOf(dto).find((l) => l.consignment.id === consignmentId);
  if (!line) throw new Error('that job is not on the invoice');
  return line;
};

beforeAll(async () => {
  const level = await prisma.serviceLevel.findFirst({ where: { active: true }, select: { id: true } });
  if (!level) throw new Error('No service level in the catalogue');
  serviceLevelId = level.id;

  await prisma.user.create({ data: { id: actor.id, email: actor.email, name: 'Biller', role: 'admin' } });
  driverId = (await prisma.driver.create({ data: { name: `${tag} driver` }, select: { id: true } })).id;
  const customer = (code: string) =>
    prisma.client.create({
      data: { name: `${tag} ${code}`, code: `${tag}${code}`.toUpperCase(), taxExempt: true },
      select: { id: true },
    });
  clientId = (await customer('a')).id;
  cardlessId = (await customer('b')).id;

  const list = await prisma.zoneList.create({
    data: { name: `${tag} zones`, zones: { create: [{ name: 'Downtown' }] } },
    select: { id: true, zones: { select: { id: true } } },
  });
  zoneListId = list.id;
  const zoneId = list.zones[0]!.id;
  await prisma.zonePostalRule.create({ data: { zoneId, zoneListId, code: 'M5V', codeType: 'FSA' } });

  cardId = (
    await prisma.rateCard.create({
      data: {
        name: `${tag} card`,
        zoneListId,
        validFrom: new Date('2020-01-01'),
        validTo: new Date('2040-12-31'),
        rates: {
          create: [
            {
              serviceLevelId,
              toZoneId: zoneId,
              baseRate: BASE,
              freeWaitMinutes: FREE_MIN,
              waitRatePerMinute: PER_MIN,
            },
          ],
        },
        clients: { create: [{ clientId }] },
      },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
  await prisma.consignment.deleteMany({ where: { id: { in: orderIds } } });
  if (cardId) await prisma.rateCard.deleteMany({ where: { id: cardId } });
  if (zoneListId) await prisma.zoneList.deleteMany({ where: { id: zoneListId } });
  await prisma.client.deleteMany({ where: { id: { in: [clientId, cardlessId] } } });
  if (driverId) await prisma.driver.deleteMany({ where: { id: driverId } });
  await prisma.user.deleteMany({ where: { id: actor.id } });
});

/** One job priced as the "add jobs" screen shows it. */
async function priced(id: string, forClient = clientId) {
  const { jobs } = await invoices.priceJobs({ clientId: forClient, consignmentIds: [id] });
  return jobs[0]!;
}

const noProofWarnings = (warnings: string[]) => warnings.filter((w) => /proof/i.test(w));

describe('waitsOf', () => {
  const window = {
    pickupArrivedAt: at('15:00'),
    pickupProvedAt: at('15:45'),
    deliveryArrivedAt: at('17:00'),
    deliveryProvedAt: at('17:20'),
  };

  it('measures arrival to proof at each stop', () => {
    expect(waitsOf(window)).toEqual({ pickup: 45, delivery: 20 });
  });

  it('is 0 without a proof, and "not recorded" when only the arrival is missing', () => {
    expect(waitsOf({ ...window, pickupProvedAt: null })).toEqual({ pickup: 0, delivery: 20 });
    expect(waitsOf({ ...window, deliveryArrivedAt: null })).toEqual({ pickup: 45, delivery: null });
  });

  it('is 0 for a proof that came late, whose time is when dispatch ended the stop', () => {
    expect(waitsOf({ ...window, pickupProofLate: true })).toEqual({ pickup: 0, delivery: 20 });
    expect(waitsOf({ ...window, deliveryProofLate: true })).toEqual({ pickup: 45, delivery: 0 });
  });

  it('knows nothing about a job it was given no window for', () => {
    expect(waitsOf(undefined)).toEqual({ pickup: null, delivery: null });
  });
});

describe('waiting on an ordinary job is what it always was', () => {
  it('charges both stops past the free minutes, with no note about proofs', async () => {
    const id = await order({ steps: [...PICKUP_STEPS, ...DELIVERY_STEPS], proofs: [PICKUP, DELIVERY] });
    const job = await priced(id);
    expect(job).toMatchObject({ pickupWaitMinutes: 45, deliveryWaitMinutes: 20, waitMinutes: 65 });
    expect(job.grandTotal).toBe(BASE + (65 - FREE_MIN) * PER_MIN);
    expect(noProofWarnings(job.warnings)).toEqual([]);
  });

  it('leaves a stop with a proof but no recorded arrival as not measured', async () => {
    const id = await order({ steps: [['PICKED_UP', '15:45'], ...DELIVERY_STEPS], proofs: [PICKUP, DELIVERY] });
    const job = await priced(id);
    expect(job).toMatchObject({ pickupWaitMinutes: null, deliveryWaitMinutes: 20, waitMinutes: 20 });
    expect(noProofWarnings(job.warnings)).toEqual([]);
  });
});

describe('waiting on an order dispatch corrected', () => {
  it('ignores an arrival recorded after the proof', async () => {
    const id = await order({
      // Moved back by mistake at 18:00 and forward again with the earlier proof.
      steps: [...PICKUP_STEPS, ['AT_PICKUP', '18:00'], ...DELIVERY_STEPS],
      proofs: [PICKUP, DELIVERY],
    });
    expect(await priced(id)).toMatchObject({ pickupWaitMinutes: 45, deliveryWaitMinutes: 20 });
  });

  it('measures the attempt that was proved, not the one in history', async () => {
    const id = await order({
      steps: [
        ['AT_PICKUP', '12:00'],
        ['PICKED_UP', '13:00'],
        ['ASSIGNED', '13:30'], // restarted
        ...PICKUP_STEPS,
        ...DELIVERY_STEPS,
      ],
      proofs: [{ leg: 'PICKUP', at: '13:00', supersededAt: '13:30' }, PICKUP, DELIVERY],
    });
    expect(await priced(id)).toMatchObject({ pickupWaitMinutes: 45, deliveryWaitMinutes: 20 });
  });

  it('never bills the hours between two attempts', async () => {
    const id = await order({
      steps: [
        ...PICKUP_STEPS,
        ['AT_DELIVERY', '16:00'],
        ['PICKED_UP', '16:30'], // restarted, and the second arrival was never tapped
        ['DELIVERED', '23:00'],
      ],
      proofs: [PICKUP, { leg: 'DELIVERY', at: '23:00' }],
      deliveredAt: '23:00',
    });
    expect(await priced(id)).toMatchObject({ pickupWaitMinutes: 45, deliveryWaitMinutes: null });
  });

  it('charges no waiting at a stop with no proof, and the invoice line says why', async () => {
    // Delivered by dispatch at 22:00, five hours after the driver arrived.
    const id = await order({
      steps: [...PICKUP_STEPS, ['AT_DELIVERY', '17:00'], ['DELIVERED', '22:00']],
      proofs: [PICKUP],
      deliveredAt: '22:00',
    });

    const job = await priced(id);
    expect(job).toMatchObject({ pickupWaitMinutes: 45, deliveryWaitMinutes: 0, waitMinutes: 45 });
    expect(job.warnings.join('\n')).toContain(NO_DELIVERY);
    expect(job.warnings.join('\n')).not.toContain(NO_PICKUP);

    const line = lineOf(await invoice([id]), id);
    expect(line.grandTotal).toBe(BASE + (45 - FREE_MIN) * PER_MIN);
    expect(line.ratingNotes).toContain(`! ${NO_DELIVERY}`);
  });

  it('charges no waiting for a proof that came late, and says that instead', async () => {
    // Marked Delivered by dispatch at 22:00; the phone sent both proofs afterwards.
    const id = await order({
      steps: [['AT_PICKUP', '15:00'], ['DELIVERED', '22:00']],
      proofs: [{ leg: 'PICKUP', at: '22:00', lateAs: 'COUNTED' }, DELIVERY],
      pickedUpAt: '22:00',
      deliveredAt: '22:00',
    });

    const job = await priced(id);
    expect(job).toMatchObject({ pickupWaitMinutes: 0, waitMinutes: 0, grandTotal: BASE });
    expect(job.warnings.join('\n')).toContain('The pickup proof came in late, so no pickup waiting is charged');
    expect(job.warnings.join('\n')).not.toContain(NO_PICKUP);
  });

  it('treats a proof kept in history as no proof', async () => {
    const id = await order({
      steps: [...PICKUP_STEPS, ...DELIVERY_STEPS],
      proofs: [
        { ...PICKUP, supersededAt: '18:00' },
        { ...DELIVERY, supersededAt: '18:00' },
      ],
    });
    const job = await priced(id);
    expect(job).toMatchObject({ pickupWaitMinutes: 0, deliveryWaitMinutes: 0, waitMinutes: 0 });
    expect(job.grandTotal).toBe(BASE);
    expect(noProofWarnings(job.warnings)).toHaveLength(2);
  });

  it('shows the same 0 in the list of jobs to pick from', async () => {
    const id = await order({ steps: PICKUP_STEPS, proofs: [PICKUP] });
    const { jobs } = await invoices.listInvoiceCandidates({ clientId, from: at('00:00'), to: at('23:59') });
    expect(jobs.find((j) => j.consignmentId === id)).toMatchObject({
      pickupWaitMinutes: 45,
      deliveryWaitMinutes: 0,
      waitMinutes: 45,
    });
  });

  it('says it on a job priced from its quote, once', async () => {
    const id = await order({ steps: [...PICKUP_STEPS, ['AT_DELIVERY', '17:00']], proofs: [PICKUP] });
    await quoteFor(id);
    const job = await priced(id);
    expect(job.priceSource).toBe('QUOTE');
    expect(job.grandTotal).toBe(300 + 45 * 3);
    expect(job.warnings.filter((w) => w.includes(NO_DELIVERY))).toHaveLength(1);

    const line = lineOf(await invoice([id]), id);
    expect((line.ratingNotes ?? '').split(NO_DELIVERY)).toHaveLength(2);
  });

  it('says it on a job priced by hand', async () => {
    const id = await order({ clientId: cardlessId, steps: PICKUP_STEPS, proofs: [PICKUP] });
    const job = await priced(id, cardlessId);
    expect(job).toMatchObject({ ok: true, rateCardId: null, waitMinutes: 45 });
    expect(job.warnings.join('\n')).toContain(NO_DELIVERY);
  });
});

describe('a job that is no longer Delivered', () => {
  const REFUSED = { status: 409, code: 'JOB_NOT_DELIVERED' };
  const both = () => order({ steps: [...PICKUP_STEPS, ...DELIVERY_STEPS], proofs: [PICKUP, DELIVERY] });

  /** Dispatch restarts the delivery: the delivery proof goes to history and its time is cleared. */
  async function restartDelivery(id: string) {
    await prisma.proofOfDelivery.updateMany({
      where: { consignmentId: id, leg: 'DELIVERY' },
      data: { supersededAt: new Date(), supersededReason: 'Wrong door' },
    });
    await prisma.consignment.update({ where: { id }, data: { status: 'PICKED_UP', deliveredAt: null } });
  }

  const stored = (consignmentId: string) =>
    prisma.invoiceLine.findFirstOrThrow({ where: { consignmentId }, include: { priceLines: true } });

  it('keeps its price, and refuses Reprice and a quote pick', async () => {
    const id = await both();
    const quote = await quoteFor(id);
    const inv = await invoice([id]);
    const line = lineOf(inv, id);
    expect(line.pickupWaitMinutes).toBe(45);
    expect(line.deliveryWaitMinutes).toBe(20);

    await restartDelivery(id);
    const before = await stored(id);

    const orderNo = line.consignment.orderNo;
    await expect(invoices.repriceLine(inv.id, line.id, actor)).rejects.toMatchObject({
      ...REFUSED,
      message: `${orderNo} is no longer Delivered. Its price is kept as invoiced.`,
    });
    await expect(
      invoices.setLineQuote(inv.id, line.id, { quoteId: quote.id }, actor),
    ).rejects.toMatchObject(REFUSED);
    await expect(
      invoices.setLineQuote(inv.id, line.id, { quoteId: null }, actor),
    ).rejects.toMatchObject(REFUSED);
    expect(await stored(id)).toEqual(before);

    // The screen gets the new status and the stored total, but no live split
    // that would contradict it.
    const after = lineOf(await invoices.getInvoice(inv.id), id);
    expect(after.consignment.status).toBe('PICKED_UP');
    expect(after).toMatchObject({
      pickupWaitMinutes: null,
      deliveryWaitMinutes: null,
      waitMinutes: 65,
      grandTotal: line.grandTotal,
    });
  });

  it('refuses to switch a row between the card and the quoted price', async () => {
    const id = await both();
    await quoteFor(id);
    const inv = await invoice([id]);
    const line = lineOf(inv, id);
    expect(line.priceSource).toBe('QUOTE');
    await restartDelivery(id);
    const before = await stored(id);

    await expect(
      invoices.setLinePriceSource(inv.id, line.id, { key: 'base', source: 'CARD' }, actor),
    ).rejects.toMatchObject(REFUSED);
    expect(await stored(id)).toEqual(before);
  });

  it.each(['FAILED', 'CANCELLED'] as const)('refuses Reprice once it is %s', async (status) => {
    const id = await both();
    const inv = await invoice([id]);
    // Its times and proofs are kept, so only the status tells.
    await prisma.consignment.update({ where: { id }, data: { status } });
    await expect(
      invoices.repriceLine(inv.id, lineOf(inv, id).id, actor),
    ).rejects.toMatchObject(REFUSED);
  });

  it('is skipped by "Use rate card price" while the others go through', async () => {
    const [stays, moved] = [await both(), await both()];
    await quoteFor(stays);
    await quoteFor(moved);
    const inv = await invoice([stays, moved]);
    const quotedTotal = lineOf(inv, moved).grandTotal;
    await restartDelivery(moved);

    const res = await invoices.useCardPrices(inv.id, actor);
    expect(res.priced).toBe(1);
    expect(res.skipped).toEqual([
      expect.objectContaining({
        lineId: lineOf(inv, moved).id,
        reason: expect.stringContaining('is no longer Delivered'),
      }),
    ]);
    expect(lineOf(res.invoice, stays).priceSource).toBe('CARD');
    expect(lineOf(res.invoice, moved)).toMatchObject({ priceSource: 'QUOTE', grandTotal: quotedTotal });
  });

  it('can still be approved, and repriced again once it is delivered', async () => {
    const id = await both();
    const inv = await invoice([id]);
    await restartDelivery(id);
    expect((await invoices.approveInvoice(inv.id, actor.id)).status).toBe('APPROVED');
    await invoices.unapproveInvoice(inv.id);

    await prisma.consignment.update({
      where: { id },
      data: { status: 'DELIVERED', deliveredAt: at('19:00') },
    });
    const line = lineOf(await invoices.repriceLine(inv.id, lineOf(inv, id).id, actor), id);
    // Delivered by dispatch this time, so only the pickup wait is left.
    expect(line).toMatchObject({ waitMinutes: 45, grandTotal: BASE + (45 - FREE_MIN) * PER_MIN });
    expect(line.ratingNotes).toContain(NO_DELIVERY);
  });

  it('is not offered for a new invoice, and is refused by name', async () => {
    const id = await both();
    await restartDelivery(id);
    expect((await invoices.priceJobs({ clientId, consignmentIds: [id] })).unavailable).toEqual([id]);
    await expect(
      invoices.createInvoice({ clientId, consignmentIds: [id] }, actor.id),
    ).rejects.toMatchObject({ status: 409 });
  });
});
