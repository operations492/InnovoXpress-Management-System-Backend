import { Prisma, type InvoiceStatus } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { applyDiscount } from '../../utils/discount.js';
import { arrivalBefore, type StatusEvent } from '../../utils/stopWait.js';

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
  shiftTotal: true,
  taxTotal: true,
  grandTotal: true,
  // Invoice-level discount (% off the total after tax) and the money it took
  // off; `grandTotal` is already net of it.
  discountPct: true,
  discountAmount: true,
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
  _count: { select: { lines: true, shiftLines: true } },
} satisfies Prisma.InvoiceSelect;

const lineSelect = {
  id: true,
  levyPct: true,
  distanceKm: true,
  // Pickup + delivery wait combined; the free minutes the rate allowed off it.
  waitMinutes: true,
  freeWaitMinutes: true,
  baseAmount: true,
  serviceAmount: true,
  levyAmount: true,
  taxAmount: true,
  grandTotal: true,
  ratingNotes: true,
  edited: true,
  rateCardId: true,
  // The card that priced the card side (a customer's or the Generic one) as
  // it is now; `cardRevision` is its revision when the line was priced, so
  // the two differing means the card changed since.
  rateCard: { select: { id: true, name: true, isGeneric: true, revision: true } },
  cardRevision: true,
  // Each side's distance and waiting terms (free km, rate per km, rate per
  // waiting minute; the free minutes are `freeWaitMinutes` / the card and
  // quoted ones below). Null where that side did not price the job.
  cardFreeKm: true,
  cardRatePerKm: true,
  cardWaitRatePerMinute: true,
  quotedFreeKm: true,
  quotedRatePerKm: true,
  quotedWaitRatePerMinute: true,
  // Quoted jobs only (CARD + nulls for everything else): which side is
  // charged, the quote it came from, and each side's levy, total and free
  // waiting minutes so a switch between them is exact.
  priceSource: true,
  quoteId: true,
  quoteNote: true,
  cardLevyPct: true,
  quotedLevyPct: true,
  cardGrandTotal: true,
  quotedGrandTotal: true,
  cardFreeWaitMinutes: true,
  quotedFreeWaitMinutes: true,
  // The admin's choices, kept so Reprice, totals and the PDF honour them:
  // which saved version prices the job (null = the current one), whether
  // quotes are ignored for it (rate card only), and a tax % typed for this
  // line (null = the invoice's).
  pickedQuoteId: true,
  cardOnly: true,
  taxPct: true,
  quote: {
    select: {
      id: true,
      ref: true,
      version: true,
      createdAt: true,
      createdByName: true,
      createdByEmail: true,
      // Display only (a UI note); never read by invoice pricing.
      discountPct: true,
    },
  },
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
      cardAmount: true,
      quotedAmount: true,
      cardDetail: true,
      quotedDetail: true,
      source: true,
      reason: true,
      reasonBy: true,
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
      serviceLevel: { select: { id: true, name: true } },
      items: { select: { qty: true, description: true, weightLb: true } },
    },
  },
} satisfies Prisma.InvoiceLineSelect;

/** Who allowed a shift, and whether anything was wrong with it. */
export const shiftBackgroundSelect = {
  origin: true,
  approvedByName: true,
  startTappedAt: true,
  endTappedAt: true,
  correctedAt: true,
  correctedByName: true,
  correctReason: true,
  issueAt: true,
  issueFrom: true,
  issueText: true,
  issueResolvedAt: true,
  issueResolvedByName: true,
  issueResolution: true,
} satisfies Prisma.CustomerShiftSelect;

const shiftLineSelect = {
  id: true,
  shiftId: true,
  driverName: true,
  startedAt: true,
  endedAt: true,
  startLat: true,
  startLng: true,
  endLat: true,
  endLng: true,
  workedSeconds: true,
  breakSeconds: true,
  billedSeconds: true,
  hourlyRate: true,
  amount: true,
  taxPct: true,
  taxAmount: true,
  grandTotal: true,
  editedAt: true,
  editedByName: true,
  editReason: true,
  shift: { select: { driverId: true, ...shiftBackgroundSelect } },
} satisfies Prisma.InvoiceShiftLineSelect;

export const invoiceDetailSelect = {
  ...invoiceListSelect,
  lines: { orderBy: { createdAt: 'asc' }, select: lineSelect },
  shiftLines: { orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], select: shiftLineSelect },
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

/**
 * Just the status and number, for a long run that must re-check, between
 * writes, that the invoice has not been approved (or deleted) meanwhile.
 */
export function findInvoiceStatus(
  id: string,
): Promise<{ status: InvoiceStatus | string; number: string } | null> {
  return prisma.invoice.findUnique({ where: { id }, select: { status: true, number: true } });
}

export function createInvoice(data: Prisma.InvoiceUncheckedCreateInput) {
  return prisma.invoice.create({ data, select: { id: true } });
}

export function updateInvoice(id: string, data: Prisma.InvoiceUpdateInput) {
  return prisma.invoice.update({ where: { id }, data, select: { id: true } });
}

/**
 * False when a shift without a rate is on it. Under the same lock that adding a shift
 * takes, so one that is added at this moment is either seen here or refused there.
 */
export function approveInvoice(id: string, actorId: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM invoices WHERE "id" = ${id} FOR UPDATE`;
    if (await tx.invoiceShiftLine.count({ where: { invoiceId: id, hourlyRate: null } })) return false;
    await tx.invoice.update({
      where: { id },
      data: { status: 'APPROVED', approvedBy: { connect: { id: actorId } }, approvedAt: new Date() },
      select: { id: true },
    });
    return true;
  });
}

/**
 * Save a header change that moves the headline total (the discount) and
 * recompute the totals in the same transaction, so `discountPct`,
 * `discountAmount` and `grandTotal` always commit together.
 */
export function updateInvoiceAndRefreshTotals(id: string, data: Prisma.InvoiceUpdateInput) {
  return prisma.$transaction(async (tx) => {
    await tx.invoice.update({ where: { id }, data, select: { id: true } });
    return refreshTotals(id, tx);
  });
}

/**
 * The jobs and shifts on it go back to "not billed". `released` writes that into each
 * shift's own history, in the same transaction. False when it was approved meanwhile.
 */
export function deleteInvoice(
  id: string,
  released: (line: {
    shiftId: string;
    billedSeconds: number;
    hourlyRate: Prisma.Decimal | null;
    amount: Prisma.Decimal;
  }) => Prisma.CustomerShiftEventCreateManyInput,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const [invoice] = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT "status"::text AS "status" FROM invoices WHERE "id" = ${id} FOR UPDATE`;
    if (invoice?.status === 'APPROVED') return false;
    const shifts = await tx.invoiceShiftLine.findMany({
      where: { invoiceId: id },
      select: { shiftId: true, billedSeconds: true, hourlyRate: true, amount: true },
    });
    if (shifts.length > 0) await tx.customerShiftEvent.createMany({ data: shifts.map(released) });
    await tx.invoice.delete({ where: { id }, select: { id: true } });
    return true;
  });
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
    // `updatedAt` is the version `replaceLinePrices` checks before writing.
    select: { ...lineSelect, invoiceId: true, consignmentId: true, updatedAt: true },
  });
}

export function deleteLine(lineId: string) {
  return prisma.invoiceLine.delete({ where: { id: lineId }, select: { id: true } });
}

/**
 * Replace a job's money and its whole breakdown in one go.
 *
 * `logs` are `price_log` rows written in the SAME transaction, so a price
 * change and the record of it commit together or not at all.
 *
 * Optimistic, under a lock on the line row: `readAt` is the line's `updatedAt`
 * as the caller read it (`findLine`), and every caller builds the WHOLE row set
 * from that read. If the line changed since — another admin's switch, a
 * Reprice, a hand edit — nothing is written and `false` comes back, so a stale
 * row set never silently undoes a newer change while that change's append-only
 * log row stays behind. The lock also keeps two writers from interleaving their
 * delete-and-recreate into one line with both sets of rows.
 */
export function replaceLinePrices(
  lineId: string,
  readAt: Date,
  data: Prisma.InvoiceLineUpdateInput,
  priceLines: Omit<Prisma.InvoicePriceLineUncheckedCreateInput, 'invoiceLineId'>[],
  logs: Prisma.PriceLogCreateManyInput[] = [],
): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM invoice_lines WHERE id = ${lineId} FOR UPDATE`;
      const live = await tx.invoiceLine.findUnique({
        where: { id: lineId },
        select: { updatedAt: true },
      });
      if (!live || live.updatedAt.getTime() !== readAt.getTime()) return false;

      await tx.invoicePriceLine.deleteMany({ where: { invoiceLineId: lineId } });
      // Prisma's @updatedAt moves the version on, so a writer that read before
      // this commit is refused above.
      await tx.invoiceLine.update({ where: { id: lineId }, data, select: { id: true } });
      await tx.invoicePriceLine.createMany({
        data: priceLines.map((p) => ({ ...p, invoiceLineId: lineId })),
      });
      if (logs.length > 0) await tx.priceLog.createMany({ data: logs });
      return true;
    },
    { timeout: LINE_TX_TIMEOUT_MS },
  );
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
  // Read under the lock just taken, so a discount changed concurrently is
  // either fully before this sum or waits for it.
  const head = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { discountPct: true },
  });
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

  // The invoice discount comes off the total AFTER tax: the lines (and the
  // base / service / levy / tax totals) stay at full price, and only the
  // headline grand total is reduced. `grandTotal + discountAmount` is the
  // sum of the lines again.
  const shifts = await tx.invoiceShiftLine.aggregate({
    where: { invoiceId },
    _sum: { amount: true, taxAmount: true, grandTotal: true },
  });
  const plus = (a: Prisma.Decimal | null, b: Prisma.Decimal | null) =>
    new Prisma.Decimal(a ?? 0).plus(b ?? 0);
  const linesTotal = Number(plus(sum._sum.grandTotal, shifts._sum.grandTotal));
  const d = applyDiscount(linesTotal, Number(head?.discountPct ?? 0));

  return tx.invoice.update({
    where: { id: invoiceId },
    data: {
      baseTotal: sum._sum.baseAmount ?? 0,
      serviceTotal: sum._sum.serviceAmount ?? 0,
      levyTotal: sum._sum.levyAmount ?? 0,
      shiftTotal: shifts._sum.amount ?? 0,
      taxTotal: plus(sum._sum.taxAmount, shifts._sum.taxAmount),
      grandTotal: d.total,
      discountAmount: d.discountAmount,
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
      pickedUpAt: true,
      pickupAfter: true,
      deliverBefore: true,
      // No freight item: pricing never uses it (a rate is card + level + zone).
      serviceLevelId: true,
      clientId: true,
      // Names only, for the note on a job whose saved quote is for another
      // customer or service level.
      client: { select: { name: true } },
      serviceLevel: { select: { name: true } },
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
      pickedUpAt: true,
      pickupAfter: true,
      deliverBefore: true,
      serviceLevelId: true,
      clientId: true,
      client: { select: { name: true } },
      serviceLevel: { select: { name: true } },
      items: { select: { qty: true, weightLb: true } },
      // The name is for jobs with no rate card: their ticked services are
      // listed at $0 for the operator to price by hand.
      services: { select: { additionalServiceId: true, additionalService: { select: { name: true, defaultRate: true } } } },
    },
  });
  return rows[0] ?? null;
}

/* ------------------------------------------------------ pricing inputs */

/** What pricing reads of a card: the same for a customer's card and the Generic one. */
const pricingCardSelect = {
  id: true,
  name: true,
  levyPct: true,
  currency: true,
  // Null on a card still being set up: it prices nothing, so the job falls
  // through to the Generic card.
  zoneListId: true,
  isGeneric: true,
  // Stored on the invoice line, so a line can tell its card changed since.
  revision: true,
} satisfies Prisma.RateCardSelect;

export type PricingCardRow = Prisma.RateCardGetPayload<{ select: typeof pricingCardSelect }>;

/**
 * The active rate card for this client on this day, if there is exactly one.
 * Cards are shared, so "this client's" means linked to it through
 * `rate_card_clients`. `on` is a CALENDAR DAY (midnight UTC, see
 * `businessToday`), not a moment: the card columns are dates, and a moment
 * late on the last day would miss it.
 */
export function findActiveCardFor(clientId: string, on: Date): Promise<PricingCardRow[]> {
  return prisma.rateCard.findMany({
    where: {
      clients: { some: { clientId } },
      active: true,
      validFrom: { lte: on },
      validTo: { gte: on },
    },
    orderBy: { validFrom: 'desc' },
    select: pricingCardSelect,
  });
}

/**
 * The Generic rate card, when it is switched on and in force on this calendar
 * day (same rule as `findActiveCardFor`); null otherwise. There is at most one
 * (a unique partial index on `isGeneric`).
 */
export function findGenericCard(on: Date): Promise<PricingCardRow | null> {
  return prisma.rateCard.findFirst({
    where: { isGeneric: true, active: true, validFrom: { lte: on }, validTo: { gte: on } },
    orderBy: { validFrom: 'desc' },
    select: pricingCardSelect,
  });
}

/**
 * The After Hour Charge as this card adds it to one service level, or null
 * when the level does not list it — which on a card means "never charge after
 * hours on this level". The row's own ranges are the level's after-hours time;
 * all empty (and `weekendAllDay` false) means "use the service's standard
 * times" (see `levelAfterHours`). `rate` is the card's price for it.
 */
export function findLevelAfterHours(rateCardId: string, serviceLevelId: string) {
  return prisma.rateCardService.findFirst({
    where: {
      rateCardId,
      serviceLevelId,
      additionalService: { trigger: 'AFTER_HOURS', active: true },
    },
    orderBy: { id: 'asc' },
    select: {
      rate: true,
      weekdayFrom: true,
      weekdayTo: true,
      weekendFrom: true,
      weekendTo: true,
      weekendAllDay: true,
    },
  });
}

/**
 * The charge the system adds itself when a job is booked inside an
 * after-hours range: its standard ranges (used with no card, or by a card
 * level that lists it without times of its own) and its standard price (what
 * a job with no rate card is charged for it).
 */
export function findAfterHoursService() {
  return prisma.additionalService.findFirst({
    where: { trigger: 'AFTER_HOURS', active: true },
    select: {
      id: true,
      name: true,
      defaultRate: true,
      weekdayFrom: true,
      weekdayTo: true,
      weekendFrom: true,
      weekendTo: true,
      weekendAllDay: true,
    },
  });
}

/**
 * When the driver arrived at each stop, and when that stop's proof landed.
 *
 * There is no arrival column, so arrival is read from the tracking events: the
 * last one at or before the stop's CURRENT proof (`arrivalBefore`). A proof
 * kept in history ends no wait, and a stop with no current proof has no window
 * at all: both of its ends are null. A proof that came late has both ends, and is
 * marked: its time is when dispatch ended the stop, not when the driver did.
 */
export type WaitWindow = {
  pickupArrivedAt: Date | null;
  pickupProvedAt: Date | null;
  pickupProofLate?: boolean;
  deliveryArrivedAt: Date | null;
  deliveryProvedAt: Date | null;
  deliveryProofLate?: boolean;
};

/** Both stops of many jobs in two queries (the invoice screens list dozens). */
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
      // Every step, not only the arrivals: one that moved the order back
      // before a stop cancels the arrival recorded there earlier.
      where: { consignmentId: { in: ids } },
      select: { consignmentId: true, toStatus: true, recordedAt: true },
    }),
    prisma.proofOfDelivery.findMany({
      where: { consignmentId: { in: ids }, supersededAt: null },
      select: { consignmentId: true, leg: true, capturedAt: true, lateAs: true },
    }),
  ]);
  const eventsOf = new Map<string, StatusEvent[]>();
  for (const e of events) {
    const own = eventsOf.get(e.consignmentId);
    if (own) own.push(e);
    else eventsOf.set(e.consignmentId, [e]);
  }
  for (const p of proofs) {
    const w = out.get(p.consignmentId);
    if (!w) continue;
    const arrivedAt = arrivalBefore(eventsOf.get(p.consignmentId) ?? [], p.leg, p.capturedAt);
    if (p.leg === 'PICKUP') {
      w.pickupArrivedAt = arrivedAt;
      w.pickupProvedAt = p.capturedAt;
      w.pickupProofLate = p.lateAs !== null;
    } else {
      w.deliveryArrivedAt = arrivedAt;
      w.deliveryProvedAt = p.capturedAt;
      w.deliveryProofLate = p.lateAs !== null;
    }
  }
  return out;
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

/* ------------------------------------------------------------- quotes */

const currentQuoteSelect = {
  id: true,
  ref: true,
  version: true,
  consignmentId: true,
  clientId: true,
  clientName: true,
  serviceLevelId: true,
  serviceLevelName: true,
  distanceKm: true,
  base: true,
  freeKm: true,
  ratePerKm: true,
  freeWaitMinutes: true,
  waitRatePerMinute: true,
  levyPct: true,
  afterHoursIncluded: true,
  // DISPLAY ONLY — a note that the quote carried a discount. A quote's discount
  // never carries into invoice pricing: nothing that prices a line reads it.
  discountPct: true,
  createdByName: true,
  createdByEmail: true,
  services: { select: { additionalServiceId: true, name: true, isAfterHours: true, price: true } },
  changes: { select: { field: true, label: true, reason: true, automatic: true } },
} satisfies Prisma.QuoteSelect;

export type CurrentQuoteRow = Prisma.QuoteGetPayload<{ select: typeof currentQuoteSelect }>;

/**
 * Each job's current saved quote, if it has one. A partial unique index allows
 * at most one current quote per order, so the map is unambiguous.
 */
export async function findCurrentQuotes(consignmentIds: string[]): Promise<Map<string, CurrentQuoteRow>> {
  const out = new Map<string, CurrentQuoteRow>();
  if (consignmentIds.length === 0) return out;
  const rows = await prisma.quote.findMany({
    where: { consignmentId: { in: consignmentIds }, isCurrent: true },
    select: currentQuoteSelect,
  });
  for (const r of rows) if (r.consignmentId) out.set(r.consignmentId, r);
  return out;
}

/**
 * Particular saved versions, current or not, keyed by QUOTE id: the ones an
 * admin picked to price their jobs. The caller checks each still belongs to
 * the job it was picked for.
 */
export async function findQuotesByIds(ids: string[]): Promise<Map<string, CurrentQuoteRow>> {
  const out = new Map<string, CurrentQuoteRow>();
  if (ids.length === 0) return out;
  const rows = await prisma.quote.findMany({
    where: { id: { in: ids } },
    select: currentQuoteSelect,
  });
  for (const r of rows) out.set(r.id, r);
  return out;
}

/** One quote, enough to check a version picked for a line is that job's. */
export function findQuoteForPick(
  id: string,
): Promise<{ id: string; ref: string; version: number; consignmentId: string | null } | null> {
  return prisma.quote.findUnique({
    where: { id },
    select: { id: true, ref: true, version: true, consignmentId: true },
  });
}

/** The ref and version of one quote, for the log of a job repriced onto it. */
export function findQuoteRef(id: string) {
  return prisma.quote.findUnique({ where: { id }, select: { id: true, ref: true, version: true } });
}

/**
 * How many quoted prices differ from the rate card with a reason, per invoice:
 * the list screen's "N price changes" tag. A hand-edited row has `source`
 * null, so it is not counted.
 */
export async function countPriceChanges(invoiceIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (invoiceIds.length === 0) return out;
  const rows = await prisma.$queryRaw<Array<{ invoiceId: string; n: number }>>`
    SELECT l."invoiceId", COUNT(*)::int AS n
    FROM invoice_price_lines p
    JOIN invoice_lines l ON l.id = p."invoiceLineId"
    WHERE l."invoiceId" IN (${Prisma.join(invoiceIds)})
      AND p.source = 'QUOTE'
      AND p.reason IS NOT NULL
    GROUP BY l."invoiceId"
  `;
  for (const r of rows) out.set(r.invoiceId, Number(r.n));
  return out;
}

/** A person's display name for the price log, or null when the profile is gone. */
export async function findUserName(userId: string): Promise<string | null> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  return u?.name ?? null;
}

/** One order's price history, newest first. Append-only: never updated or deleted. */
export function findPriceLogByConsignment(consignmentId: string, take = 200) {
  return prisma.priceLog.findMany({
    where: { consignmentId },
    orderBy: { at: 'desc' },
    take,
  });
}

export type PriceLogRow = Awaited<ReturnType<typeof findPriceLogByConsignment>>[number];
