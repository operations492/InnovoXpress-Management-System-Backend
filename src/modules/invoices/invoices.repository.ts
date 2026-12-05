import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';

/* ------------------------------------------------------------- settings */

/**
 * The single settings row, created on first read.
 *
 * `invoices.sql` seeds it, but an environment restored from an older dump
 * would not have it, and a missing settings row should not be the reason an
 * invoice cannot be raised.
 */
export async function getSettings() {
  return prisma.financeSetting.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default' },
  });
}

export function updateSettings(data: Prisma.FinanceSettingUpdateInput) {
  return prisma.financeSetting.update({ where: { id: 'default' }, data });
}

/**
 * Take the next invoice number.
 *
 * One atomic `increment`, taken **outside** any transaction, exactly as order
 * numbers are allocated. Holding the row lock across a whole transaction makes
 * concurrent creates queue and then time out. A failed insert burns a number;
 * gaps in an invoice series are ordinary and auditors expect them.
 */
export async function nextInvoiceNumber(): Promise<string> {
  const row = await prisma.financeSetting.upsert({
    where: { id: 'default' },
    update: { invoiceNextNumber: { increment: 1 } },
    create: { id: 'default', invoiceNextNumber: 1001 },
    select: { invoicePrefix: true, invoiceNextNumber: true },
  });
  // The row now holds the NEXT number, so the one we just claimed is one less.
  return `${row.invoicePrefix}${row.invoiceNextNumber - 1}`;
}

/* ------------------------------------------------------------- selects */

export const invoiceListSelect = {
  id: true,
  number: true,
  invoiceDate: true,
  dueDate: true,
  status: true,
  currency: true,
  taxPct: true,
  baseTotal: true,
  serviceTotal: true,
  levyTotal: true,
  taxTotal: true,
  grandTotal: true,
  notes: true,
  billToName: true,
  billToLine1: true,
  billToLine2: true,
  billToCity: true,
  billToProvince: true,
  billToPostcode: true,
  billToEmail: true,
  createdAt: true,
  approvedAt: true,
  client: {
    select: {
      id: true,
      name: true,
      code: true,
      taxExempt: true,
      // Pre-fill the To and Cc boxes when the invoice is emailed.
      email: true,
      ccEmails: true,
      // The printed bill-to block. Taken live rather than snapshotted: an
      // address correction should show on a reprint, unlike the money.
      line1: true,
      city: true,
      province: true,
      postcode: true,
    },
  },
  createdBy: { select: { id: true, email: true } },
  approvedBy: { select: { id: true, email: true } },
  _count: { select: { lines: true } },
} satisfies Prisma.InvoiceSelect;

const lineSelect = {
  id: true,
  levyPct: true,
  distanceKm: true,
  waitMinutes: true,
  baseAmount: true,
  serviceAmount: true,
  levyAmount: true,
  taxAmount: true,
  grandTotal: true,
  ratingNotes: true,
  edited: true,
  rateCardId: true,
  priceLines: {
    orderBy: { sortOrder: 'asc' },
    select: {
      id: true,
      kind: true,
      key: true,
      label: true,
      detail: true,
      amount: true,
      sortOrder: true,
      editable: true,
    },
  },
  consignment: {
    select: {
      id: true,
      orderNo: true,
      clientReference: true,
      status: true,
      deliveredAt: true,
      pickedUpAt: true,
      waitBasis: true,
      createdAt: true,
      senderName: true,
      senderLine1: true,
      senderCity: true,
      senderProvince: true,
      senderPostcode: true,
      receiverName: true,
      receiverLine1: true,
      receiverCity: true,
      receiverProvince: true,
      receiverPostcode: true,
      items: { select: { qty: true, description: true, weightLb: true } },
    },
  },
} satisfies Prisma.InvoiceLineSelect;

export const invoiceDetailSelect = {
  ...invoiceListSelect,
  lines: { orderBy: { createdAt: 'asc' }, select: lineSelect },
  sends: {
    orderBy: { sentAt: 'desc' },
    select: {
      id: true,
      toEmails: true,
      ccEmails: true,
      sentAt: true,
      sentBy: { select: { email: true } },
    },
  },
} satisfies Prisma.InvoiceSelect;

export type InvoiceListRow = Prisma.InvoiceGetPayload<{ select: typeof invoiceListSelect }>;
export type InvoiceDetailRow = Prisma.InvoiceGetPayload<{ select: typeof invoiceDetailSelect }>;
export type InvoiceLineRow = Prisma.InvoiceLineGetPayload<{ select: typeof lineSelect }>;

/* ------------------------------------------------------------- invoices */

export function listInvoices(where: Prisma.InvoiceWhereInput): Promise<InvoiceListRow[]> {
  return prisma.invoice.findMany({
    where,
    orderBy: [{ invoiceDate: 'desc' }, { number: 'desc' }],
    take: 500,
    select: invoiceListSelect,
  });
}

export function findInvoiceById(id: string): Promise<InvoiceDetailRow | null> {
  return prisma.invoice.findUnique({ where: { id }, select: invoiceDetailSelect });
}

export function createInvoice(data: Prisma.InvoiceUncheckedCreateInput) {
  return prisma.invoice.create({ data, select: { id: true } });
}

export function updateInvoice(id: string, data: Prisma.InvoiceUpdateInput) {
  return prisma.invoice.update({ where: { id }, data, select: { id: true } });
}

export function deleteInvoice(id: string) {
  return prisma.invoice.delete({ where: { id }, select: { id: true } });
}

/** One email of an invoice, written only after the mail server accepted it. */
export function recordSend(data: {
  invoiceId: string;
  toEmails: string[];
  ccEmails: string[];
  sentById: string;
  messageId: string;
}) {
  return prisma.invoiceSend.create({
    data: { ...data, messageId: data.messageId || null },
    select: { id: true },
  });
}

/* ---------------------------------------------------------------- lines */

/**
 * Generous on purpose: a big billing run inserts hundreds of lines, each with
 * its own breakdown. Nothing slow (no pricing, no Google) happens inside.
 */
const LINE_TX_TIMEOUT_MS = 60_000;

/**
 * Raise an invoice and its lines as ONE unit. Before, the header was written
 * first and the lines after it, so a job claimed by someone else in between
 * left an empty invoice behind and burned its number on a retry.
 */
export function createInvoiceWithLines(
  data: Prisma.InvoiceUncheckedCreateInput,
  lines: (invoiceId: string) => Prisma.InvoiceLineUncheckedCreateInput[],
) {
  return prisma.$transaction(
    async (tx) => {
      const created = await tx.invoice.create({ data, select: { id: true } });
      const rows = lines(created.id);
      for (const row of rows) await tx.invoiceLine.create({ data: row, select: { id: true } });
      if (rows.length > 0) await refreshTotals(created.id, tx);
      return created;
    },
    { timeout: LINE_TX_TIMEOUT_MS },
  );
}

/**
 * Add lines to an existing invoice under a lock on its row, re-checking its
 * status AFTER the lock: pricing runs before this and takes a while, and an
 * invoice approved, closed or deleted in that time must not take new jobs.
 * `guard` gets the live status (null = the invoice is gone) and throws to refuse.
 */
export function addLinesLocked(
  invoiceId: string,
  rows: Prisma.InvoiceLineUncheckedCreateInput[],
  guard: (status: string | null) => void,
) {
  return prisma.$transaction(
    async (tx) => {
      const locked = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status::text AS status FROM invoices WHERE id = ${invoiceId} FOR UPDATE
      `;
      guard(locked[0]?.status ?? null);
      for (const data of rows) await tx.invoiceLine.create({ data, select: { id: true } });
      await refreshTotals(invoiceId, tx);
    },
    { timeout: LINE_TX_TIMEOUT_MS },
  );
}

/** Order numbers for ids, so a refusal can name the jobs instead of counting them. */
export async function findOrderNumbers(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.consignment.findMany({
    where: { id: { in: ids } },
    select: { orderNo: true },
    orderBy: { orderNo: 'asc' },
  });
  return rows.map((r) => r.orderNo);
}

export function createLines(rows: Prisma.InvoiceLineUncheckedCreateInput[]) {
  // One line at a time rather than createMany: each carries its own price
  // lines, and a nested write keeps a job and its breakdown in one statement
  // so a half-written line cannot exist.
  return prisma.$transaction(
    rows.map((data) => prisma.invoiceLine.create({ data, select: { id: true } })),
  );
}

export function findLine(invoiceId: string, lineId: string) {
  return prisma.invoiceLine.findFirst({
    where: { id: lineId, invoiceId },
    select: { ...lineSelect, invoiceId: true, consignmentId: true },
  });
}

export function deleteLine(lineId: string) {
  return prisma.invoiceLine.delete({ where: { id: lineId }, select: { id: true } });
}

/** Replace a job's money and its whole breakdown in one go. */
export function replaceLinePrices(
  lineId: string,
  data: Prisma.InvoiceLineUpdateInput,
  priceLines: Omit<Prisma.InvoicePriceLineUncheckedCreateInput, 'invoiceLineId'>[],
) {
  return prisma.$transaction([
    prisma.invoicePriceLine.deleteMany({ where: { invoiceLineId: lineId } }),
    prisma.invoiceLine.update({ where: { id: lineId }, data, select: { id: true } }),
    prisma.invoicePriceLine.createMany({
      data: priceLines.map((p) => ({ ...p, invoiceLineId: lineId })),
    }),
  ]);
}

/**
 * Recompute an invoice's headline totals from the lines beneath it.
 *
 * Under a lock on the invoice row: two changes landing together (an add and a
 * remove) used to sum and write separately, so the slower could write totals
 * that missed the other's change. Serialised, each sums what is committed.
 */
export async function refreshTotals(
  invoiceId: string,
  tx?: Prisma.TransactionClient,
): Promise<{ id: string }> {
  if (!tx) return prisma.$transaction((t) => refreshTotals(invoiceId, t));

  await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${invoiceId} FOR UPDATE`;
  const sum = await tx.invoiceLine.aggregate({
    where: { invoiceId },
    _sum: {
      baseAmount: true,
      serviceAmount: true,
      levyAmount: true,
      taxAmount: true,
      grandTotal: true,
    },
  });

  return tx.invoice.update({
    where: { id: invoiceId },
    data: {
      baseTotal: sum._sum.baseAmount ?? 0,
      serviceTotal: sum._sum.serviceAmount ?? 0,
      levyTotal: sum._sum.levyAmount ?? 0,
      taxTotal: sum._sum.taxAmount ?? 0,
      grandTotal: sum._sum.grandTotal ?? 0,
    },
    select: { id: true },
  });
}

/**
 * Keep a distance pricing had to look up live (the engine was down when the
 * order was logged), so the order never costs a lookup again. Guarded on the
 * same pins and on nothing stored yet.
 */
export function storeBillableDistance(
  id: string,
  pins: { senderLat: number; senderLng: number; receiverLat: number; receiverLng: number },
  metres: number,
) {
  return prisma.consignment.updateMany({
    where: { id, ...pins, billableDistanceM: null },
    data: { billableDistanceM: metres },
  });
}

/* ----------------------------------------------------------- the pool */

/**
 * Delivered jobs for this customer that no invoice has claimed.
 *
 * `invoiceLine: null` is the whole of "uninvoiced" — the unique constraint on
 * `invoice_lines.consignmentId` means a job is on an invoice or it is not, with
 * no third state to get out of step with.
 */
export function findInvoiceableConsignments(args: {
  clientId: string;
  from?: Date;
  to?: Date;
  ids?: string[];
  /** Row cap; the candidate list asks for one more than it shows to know it was cut. */
  take?: number;
}) {
  return prisma.consignment.findMany({
    where: {
      clientId: args.clientId,
      status: 'DELIVERED',
      invoiceLine: null,
      ...(args.ids ? { id: { in: args.ids } } : {}),
      ...(args.from || args.to
        ? { deliveredAt: { ...(args.from ? { gte: args.from } : {}), ...(args.to ? { lte: args.to } : {}) } }
        : {}),
    },
    orderBy: { deliveredAt: 'asc' },
    take: args.take ?? 500,
    select: {
      id: true,
      orderNo: true,
      clientReference: true,
      deliveredAt: true,
      senderName: true,
      senderCity: true,
      senderPostcode: true,
      senderLat: true,
      senderLng: true,
      receiverName: true,
      receiverCity: true,
      receiverPostcode: true,
      receiverLat: true,
      receiverLng: true,
      billableDistanceM: true,
      waitBasis: true,
      pickedUpAt: true,
      pickupAfter: true,
      deliverBefore: true,
      serviceLevelId: true,
      freightItemId: true,
      clientId: true,
      items: { select: { qty: true, weightLb: true } },
      // Ticked when the order was logged. Ids only: the price is read from
      // the rate card at the moment the job is invoiced.
      // The name is for jobs with no rate card: their ticked services are
      // listed at $0 for the operator to price by hand.
      services: { select: { additionalServiceId: true, additionalService: { select: { name: true, defaultRate: true } } } },
    },
  });
}

export type InvoiceableRow = Awaited<ReturnType<typeof findInvoiceableConsignments>>[number];

/**
 * One job, in the same shape, **whether or not it is already on an invoice**.
 *
 * Re-pricing needs this and the pool query cannot give it: that one exists to
 * find work nobody has billed yet, so it filters out exactly the job a reprice
 * is about.
 */
export async function findPriceableConsignment(id: string): Promise<InvoiceableRow | null> {
  const rows = await prisma.consignment.findMany({
    where: { id },
    take: 1,
    select: {
      id: true,
      orderNo: true,
      clientReference: true,
      deliveredAt: true,
      senderName: true,
      senderCity: true,
      senderPostcode: true,
      senderLat: true,
      senderLng: true,
      receiverName: true,
      receiverCity: true,
      receiverPostcode: true,
      receiverLat: true,
      receiverLng: true,
      billableDistanceM: true,
      waitBasis: true,
      pickedUpAt: true,
      pickupAfter: true,
      deliverBefore: true,
      serviceLevelId: true,
      freightItemId: true,
      clientId: true,
      items: { select: { qty: true, weightLb: true } },
      // The name is for jobs with no rate card: their ticked services are
      // listed at $0 for the operator to price by hand.
      services: { select: { additionalServiceId: true, additionalService: { select: { name: true, defaultRate: true } } } },
    },
  });
  return rows[0] ?? null;
}

/* ------------------------------------------------------ pricing inputs */

/**
 * The active rate card for this client on this day, if there is exactly one.
 * `on` is a CALENDAR DAY (midnight UTC, see `businessToday`), not a moment: the
 * card columns are dates, and a moment late on the last day would miss it.
 */
export function findActiveCardFor(clientId: string, on: Date) {
  return prisma.rateCard.findMany({
    where: { clientId, active: true, validFrom: { lte: on }, validTo: { gte: on } },
    orderBy: { validFrom: 'desc' },
    select: {
      id: true,
      name: true,
      levyPct: true,
      currency: true,
      zoneListId: true,
      // This customer's own After hours windows, if any (null = standard).
      weekdayFrom: true,
      weekdayTo: true,
      weekendFrom: true,
      weekendTo: true,
    },
  });
}

/** The charge the system adds itself when a job runs outside business hours. */
export function findAfterHoursService() {
  return prisma.additionalService.findFirst({
    where: { trigger: 'AFTER_HOURS', active: true },
    select: {
      id: true,
      name: true,
      weekdayFrom: true,
      weekdayTo: true,
      weekendFrom: true,
      weekendTo: true,
    },
  });
}

/**
 * When the driver said they had arrived at the drop, and when the proof landed.
 *
 * There is no `atDeliveryAt` column, so arrival is the newest tracking event
 * that moved the job to AT_DELIVERY. Either end missing means no waiting was
 * recorded, which is different from a wait of zero but bills the same.
 */
export type WaitWindow = {
  pickupArrivedAt: Date | null;
  pickupProvedAt: Date | null;
  deliveryArrivedAt: Date | null;
  deliveryProvedAt: Date | null;
};

/** The same, for both stops of many jobs in two queries (the invoice screens list dozens). */
export async function findWaitWindows(ids: string[]): Promise<Map<string, WaitWindow>> {
  const out = new Map<string, WaitWindow>();
  if (ids.length === 0) return out;
  for (const id of ids) {
    out.set(id, {
      pickupArrivedAt: null,
      pickupProvedAt: null,
      deliveryArrivedAt: null,
      deliveryProvedAt: null,
    });
  }
  const [events, proofs] = await Promise.all([
    prisma.trackingEvent.findMany({
      where: { consignmentId: { in: ids }, toStatus: { in: ['AT_PICKUP', 'AT_DELIVERY'] } },
      select: { consignmentId: true, toStatus: true, recordedAt: true },
    }),
    prisma.proofOfDelivery.findMany({
      where: { consignmentId: { in: ids } },
      select: { consignmentId: true, leg: true, capturedAt: true },
    }),
  ]);
  const newest = (a: Date | null, b: Date) => (a && a >= b ? a : b);
  for (const e of events) {
    const w = out.get(e.consignmentId);
    if (!w) continue;
    if (e.toStatus === 'AT_PICKUP') w.pickupArrivedAt = newest(w.pickupArrivedAt, e.recordedAt);
    else w.deliveryArrivedAt = newest(w.deliveryArrivedAt, e.recordedAt);
  }
  for (const p of proofs) {
    const w = out.get(p.consignmentId);
    if (!w) continue;
    if (p.leg === 'PICKUP') w.pickupProvedAt = newest(w.pickupProvedAt, p.capturedAt);
    else w.deliveryProvedAt = newest(w.deliveryProvedAt, p.capturedAt);
  }
  return out;
}

/** What the wait-basis switch needs: the job, and the invoice it is on, if any. */
export function findWaitBasisTarget(id: string) {
  return prisma.consignment.findUnique({
    where: { id },
    select: {
      id: true,
      waitBasis: true,
      pickedUpAt: true,
      deliveredAt: true,
      invoiceLine: {
        select: {
          id: true,
          rateCardId: true,
          invoice: { select: { id: true, status: true, number: true } },
        },
      },
    },
  });
}

export function setWaitBasis(id: string, waitBasis: 'PICKUP' | 'DELIVERY') {
  return prisma.consignment.update({ where: { id }, data: { waitBasis }, select: { id: true } });
}

/** A hand-priced line: only the minutes it shows follow the switch; its amounts are the operator's. */
export function setLineWaitMinutes(lineId: string, waitMinutes: number | null) {
  return prisma.invoiceLine.update({
    where: { id: lineId },
    data: { waitMinutes },
    select: { id: true },
  });
}

export function findClientById(id: string) {
  return prisma.client.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      code: true,
      taxExempt: true,
      paymentTermsDays: true,
      line1: true,
      city: true,
      province: true,
      postcode: true,
      email: true,
    },
  });
}
