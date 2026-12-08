import type { Prisma } from '@prisma/client';
import { AppError } from '../../utils/httpError.js';
import type {
  AddLinesInput,
  BillToOverrideInput,
  CreateInvoiceInput,
  EditLineInput,
  InvoiceCandidatesInput,
  LinePriceSourceInput,
  LineQuoteInput,
  ListInvoicesQuery,
  PreviewInvoiceInput,
  PriceJobsInput,
  UpdateFinanceSettingsInput,
  UpdateInvoiceInput,
} from '../../schemas/invoice.schema.js';
import * as repo from './invoices.repository.js';
import {
  addDays,
  businessToday,
  dayOf,
  dayValue,
  isDayValue,
  rangeEnd,
  rangeStart,
} from '../../utils/businessTime.js';
import { priceMany, waitsOf, type PricedJob, type PricedLine } from './pricing.service.js';
import {
  reapplySources,
  switchSource,
  type ChargedRow,
  type SwitchOptions,
  type SwitchResult,
} from '../quotes/quote.engine.js';

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (d: Prisma.Decimal | number | null) => (d === null ? null : Number(d));

/** Who did it: the signed-in user, for the price log. */
type Actor = { id: string; email: string };

/** A stored `source` column, narrowed. Anything else reads as "typed by hand". */
const sourceOf = (s: string | null): 'CARD' | 'QUOTE' | null =>
  s === 'CARD' || s === 'QUOTE' ? s : null;

/** How a side reads in the price log. */
const srcLabel = (s: 'CARD' | 'QUOTE' | null) =>
  s === 'CARD' ? 'Rate card' : s === 'QUOTE' ? 'Quoted' : 'Typed by hand';

/**
 * The tax % a line is charged at: the one typed for this line, else the
 * invoice's. Reprice, a quote-version pick and "Use rate card price" clear the
 * typed one.
 */
const lineTaxPct = (
  line: { taxPct: Prisma.Decimal | null },
  invoiceTaxPct: Prisma.Decimal | number,
) => (line.taxPct !== null ? Number(line.taxPct) : Number(invoiceTaxPct));

/**
 * The key of the After Hour Charge's price row, or null when there is no such
 * service. That row may be re-priced by hand even when the system added it from
 * the clock; older lines stored it as not editable, so the key decides.
 */
async function afterHoursKey(): Promise<string | null> {
  const s = await repo.findAfterHoursService();
  return s ? `service:${s.id}` : null;
}

/** A line's stored breakdown as the quote engine's rows. */
function chargedRowsOf(line: { priceLines: repo.InvoiceLineRow['priceLines'] }): ChargedRow[] {
  return line.priceLines.map((p) => ({
    kind: p.kind,
    key: p.key,
    label: p.label,
    detail: p.detail,
    amount: Number(p.amount),
    sortOrder: p.sortOrder,
    editable: p.editable,
    cardAmount: num(p.cardAmount),
    quotedAmount: num(p.quotedAmount),
    cardDetail: p.cardDetail,
    quotedDetail: p.quotedDetail,
    source: sourceOf(p.source),
    reason: p.reason,
    reasonBy: p.reasonBy,
  }));
}

/** A priced job's row as the quote engine's row (the quote-only columns null when absent). */
function chargedRowOf(l: PricedLine): ChargedRow {
  return {
    ...l,
    cardAmount: l.cardAmount ?? null,
    quotedAmount: l.quotedAmount ?? null,
    cardDetail: l.cardDetail ?? null,
    quotedDetail: l.quotedDetail ?? null,
    source: l.source ?? null,
    reason: l.reason ?? null,
    reasonBy: l.reasonBy ?? null,
  };
}

/** One price_log row as the console reads it. A 1:1 copy of the quotes module's mapper. */
function toPriceLogDto(r: repo.PriceLogRow) {
  return {
    id: r.id,
    at: r.at,
    event: r.event as 'QUOTE_SAVED' | 'VALUE_CHANGED' | 'LINE_SOURCE_SWITCHED',
    actor: { id: r.actorUserId, name: r.actorName, email: r.actorEmail },
    quoteId: r.quoteId,
    quoteRef: r.quoteRef,
    quoteVersion: r.quoteVersion,
    consignmentId: r.consignmentId,
    orderNo: r.orderNo,
    invoiceId: r.invoiceId,
    invoiceNumber: r.invoiceNumber,
    invoiceLineId: r.invoiceLineId,
    clientName: r.clientName,
    field: r.field,
    label: r.label,
    from: r.fromValue,
    to: r.toValue,
    reason: r.reason,
    amount: num(r.amount),
    message: r.message,
  };
}

/* ---------------------------------------------------------------- DTOs */

/**
 * The billed wait is both stops together: pickup wait plus delivery wait. A
 * stop with no recorded wait adds nothing; with neither recorded there is no
 * figure at all.
 */
function combinedWait(pickup: number | null | undefined, delivery: number | null | undefined) {
  return pickup == null && delivery == null ? null : (pickup ?? 0) + (delivery ?? 0);
}

/**
 * The three wait figures every line and priced job carries. The rate card's
 * free minutes come off the combined wait once, not once per stop; with no
 * card to say how many are free, what is charged is unknown, not zero.
 */
function waitFields(waitMinutes: number | null, freeWaitMinutes: number | null) {
  return {
    /** Pickup and delivery waits combined. */
    waitMinutes,
    /** Free minutes from the rate card that priced it; null when no card did. */
    freeWaitMinutes,
    chargedWaitMinutes:
      waitMinutes === null || freeWaitMinutes === null
        ? null
        : Math.max(0, waitMinutes - freeWaitMinutes),
  };
}

function toLineDto(
  row: repo.InvoiceLineRow,
  invoiceTaxPct: Prisma.Decimal | number,
  w?: repo.WaitWindow,
  ahKey?: string | null,
) {
  const c = row.consignment;
  const waits = waitsOf(w, c);
  return {
    id: row.id,
    consignment: {
      id: c.id,
      orderNo: c.orderNo,
      clientReference: c.clientReference,
      status: c.status,
      deliveredAt: c.deliveredAt,
      pickedUpAt: c.pickedUpAt,
      date: c.createdAt,
      sender: {
        name: c.senderName,
        line1: c.senderLine1,
        city: c.senderCity,
        province: c.senderProvince,
        postcode: c.senderPostcode,
      },
      receiver: {
        name: c.receiverName,
        line1: c.receiverLine1,
        city: c.receiverCity,
        province: c.receiverProvince,
        postcode: c.receiverPostcode,
      },
      // Null when the order has none; also tolerates mocked rows that omit it.
      serviceLevel: c.serviceLevel ? { id: c.serviceLevel.id, name: c.serviceLevel.name } : null,
      qty: c.items.reduce((s, i) => s + i.qty, 0),
      weightLb: round2(c.items.reduce((s, i) => s + Number(i.weightLb ?? 0), 0)),
      items: c.items.map((i) => ({
        qty: i.qty,
        description: i.description,
        weightLb: num(i.weightLb),
      })),
    },
    rateCardId: row.rateCardId,
    levyPct: Number(row.levyPct),
    /** The tax % this line is charged at: typed for it, else the invoice's. */
    taxPct: lineTaxPct(row, invoiceTaxPct),
    distanceKm: num(row.distanceKm),
    // Stored when the line was priced, so they match the waiting charge on it.
    ...waitFields(row.waitMinutes, row.freeWaitMinutes),
    /** Each stop's wait, live: the two parts the combined figure is made of. */
    pickupWaitMinutes: waits.pickup,
    deliveryWaitMinutes: waits.delivery,
    baseAmount: Number(row.baseAmount),
    serviceAmount: Number(row.serviceAmount),
    levyAmount: Number(row.levyAmount),
    taxAmount: Number(row.taxAmount),
    grandTotal: Number(row.grandTotal),
    ratingNotes: row.ratingNotes,
    edited: row.edited,
    /** CARD for every job not priced from a saved quote. */
    priceSource: row.priceSource as 'CARD' | 'QUOTE',
    /** An admin chose "Rate card": the job's quotes are ignored. */
    cardOnly: row.cardOnly,
    /** The quote version an admin picked; null prices from the current version. */
    pickedQuoteId: row.pickedQuoteId,
    quote: row.quote
      ? {
          id: row.quote.id,
          ref: row.quote.ref,
          version: row.quote.version,
          createdAt: row.quote.createdAt,
          createdBy: row.quote.createdByName ?? row.quote.createdByEmail,
        }
      : null,
    /** Why the saved quote was not used (another customer or service level). */
    quoteNote: row.quoteNote,
    cardLevyPct: num(row.cardLevyPct),
    quotedLevyPct: num(row.quotedLevyPct),
    cardGrandTotal: num(row.cardGrandTotal),
    quotedGrandTotal: num(row.quotedGrandTotal),
    priceLines: row.priceLines.map((p) => ({
      id: p.id,
      kind: p.kind,
      key: p.key,
      label: p.label,
      detail: p.detail,
      amount: Number(p.amount),
      sortOrder: p.sortOrder,
      editable: p.editable || (ahKey != null && p.key === ahKey),
      cardAmount: num(p.cardAmount),
      quotedAmount: num(p.quotedAmount),
      source: sourceOf(p.source),
      reason: p.reason,
      reasonBy: p.reasonBy,
    })),
  };
}

/** Quoted prices that differ from the rate card with a reason. Hand edits (source null) are not counted. */
function priceChangesOf(lines: repo.InvoiceDetailRow['lines']): number {
  return lines.reduce(
    (n, l) => n + l.priceLines.filter((p) => p.source === 'QUOTE' && p.reason !== null).length,
    0,
  );
}

/** The detail screen's banner: how much of this invoice came from quotes. */
function quoteSummaryOf(lines: repo.InvoiceDetailRow['lines'], changedPrices: number) {
  const quoted = lines.filter((l) => l.priceSource === 'QUOTE');
  const withCard = quoted.filter((l) => l.cardGrandTotal !== null);
  return {
    quotedJobs: quoted.length,
    changedPrices,
    deltaVsCard: round2(
      withCard.reduce((s, l) => s + Number(l.grandTotal) - Number(l.cardGrandTotal), 0),
    ),
    jobsWithoutCardPrice: quoted.length - withCard.length,
    mismatchedQuotes: lines.filter((l) => l.quoteNote !== null).length,
  };
}

/**
 * Who the invoice is addressed to: the override typed on this invoice when
 * there is one, otherwise the customer's saved details. Cc stays the
 * customer's either way; the override's email (if any) replaces only the To.
 */
function billToOf(row: repo.InvoiceListRow) {
  const c = row.client;
  if (row.billToName) {
    return {
      name: row.billToName,
      email: row.billToEmail ?? c.email,
      ccEmails: c.ccEmails,
      line1: row.billToLine1,
      line2: row.billToLine2,
      cityLine: [row.billToCity, row.billToPostcode, row.billToProvince].filter(Boolean).join(', '),
    };
  }
  return {
    name: c.name,
    email: c.email,
    ccEmails: c.ccEmails,
    line1: c.line1,
    line2: null as string | null,
    cityLine: [c.city, c.postcode, c.province].filter(Boolean).join(', '),
  };
}

function billToColumns(b: BillToOverrideInput | null) {
  return {
    billToName: b?.name ?? null,
    billToLine1: b?.line1 ?? null,
    billToLine2: b?.line2 ?? null,
    billToCity: b?.city ?? null,
    billToProvince: b?.province ?? null,
    billToPostcode: b?.postcode ?? null,
    billToEmail: b?.email ?? null,
  };
}

function toInvoiceDto(
  row: repo.InvoiceListRow | repo.InvoiceDetailRow,
  waits?: Map<string, repo.WaitWindow>,
  priceChangeCount?: number,
  /** The After Hour Charge row's key, so the detail reports it re-priceable. */
  ahKey?: string | null,
) {
  const detail = 'lines' in row ? row.lines : null;
  // The detail counts its own lines; the list is handed one query's answer.
  const changes = detail ? priceChangesOf(detail) : (priceChangeCount ?? 0);
  return {
    id: row.id,
    number: row.number,
    client: { id: row.client.id, name: row.client.name, code: row.client.code },
    billTo: billToOf(row),
    /** What was typed for this invoice only, or null when the customer's details print. */
    billToOverride: row.billToName
      ? {
          name: row.billToName,
          line1: row.billToLine1,
          line2: row.billToLine2,
          city: row.billToCity,
          province: row.billToProvince,
          postcode: row.billToPostcode,
          email: row.billToEmail,
        }
      : null,
    invoiceDate: row.invoiceDate,
    dueDate: row.dueDate,
    status: row.status,
    currency: row.currency,
    taxPct: Number(row.taxPct),
    baseTotal: Number(row.baseTotal),
    serviceTotal: Number(row.serviceTotal),
    levyTotal: Number(row.levyTotal),
    taxTotal: Number(row.taxTotal),
    grandTotal: Number(row.grandTotal),
    notes: row.notes,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt,
    consignmentCount: row._count.lines,
    /** Quoted prices changed from the rate card with a reason (the list's tag). */
    priceChangeCount: changes,
    /**
     * One printed line per distinct levy percentage, which is how the sample
     * invoices read: jobs priced on cards with different levies cannot be
     * collapsed into a single "Levy" figure without losing the rate.
     */
    ...(detail
      ? {
          lines: detail.map((l) => toLineDto(l, row.taxPct, waits?.get(l.consignment.id), ahKey)),
          sends:
            'sends' in row
              ? row.sends.map((s) => ({
                  id: s.id,
                  to: s.toEmails,
                  cc: s.ccEmails,
                  sentAt: s.sentAt,
                  sentBy: s.sentBy.email,
                }))
              : [],
          levyBreakdown: levyByRate(detail),
          quoteSummary: quoteSummaryOf(detail, changes),
          totalQty: detail.reduce(
            (s, l) => s + l.consignment.items.reduce((q, i) => q + i.qty, 0),
            0,
          ),
          totalWeightLb: round2(
            detail.reduce(
              (s, l) => s + l.consignment.items.reduce((w, i) => w + Number(i.weightLb ?? 0), 0),
              0,
            ),
          ),
        }
      : {}),
  };
}

function levyByRate(lines: repo.InvoiceDetailRow['lines']) {
  const by = new Map<number, number>();
  for (const l of lines) {
    const pct = Number(l.levyPct);
    const amount = Number(l.levyAmount);
    if (pct <= 0 || amount === 0) continue;
    by.set(pct, round2((by.get(pct) ?? 0) + amount));
  }
  return [...by.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pct, amount]) => ({ pct, amount, label: `Levy ${pct}%` }));
}

/* ------------------------------------------------------------ guards */

/** One invoice as the detail screen shows it, with each job's waits at both stops. */
async function detailDto(id: string) {
  const row = await invoiceOr404(id);
  const [waits, ahKey] = await Promise.all([
    repo.findWaitWindows(row.lines.map((l) => l.consignment.id)),
    afterHoursKey(),
  ]);
  return toInvoiceDto(row, waits, undefined, ahKey);
}

async function invoiceOr404(id: string) {
  const row = await repo.findInvoiceById(id);
  if (!row) throw AppError.notFound('Invoice not found');
  return row;
}

/**
 * OPEN and CLOSED differ in exactly one way: whether jobs may join or leave.
 * APPROVED freezes everything, and is the only state with a person's name
 * against it — which is the whole reason it cannot be edited through.
 */
function mustBeOpen(row: { status: string; number: string }) {
  if (row.status !== 'OPEN') {
    throw AppError.conflict(
      row.status === 'APPROVED'
        ? `Invoice ${row.number} is approved and locked. Un-approve it first.`
        : `Invoice ${row.number} is closed. Re-open it to change which jobs are on it.`,
    );
  }
}

function mustBeEditable(row: { status: string; number: string }) {
  if (row.status === 'APPROVED') {
    throw AppError.conflict(
      `Invoice ${row.number} is approved and locked. Un-approve it first.`,
    );
  }
}

/* ---------------------------------------------------------- settings */

export async function getFinanceSettings() {
  const s = await repo.getSettings();
  return {
    taxPct: Number(s.taxPct),
    invoicePrefix: s.invoicePrefix,
    invoiceNextNumber: s.invoiceNextNumber,
  };
}

export async function updateFinanceSettings(input: UpdateFinanceSettingsInput) {
  await repo.updateSettings(input);
  return getFinanceSettings();
}

/* ---------------------------------------------------- list, then price */

/** How many candidates one list returns; past it the screen says "narrow the dates". */
const CANDIDATE_LIMIT = 500;

/**
 * What could go on an invoice for this customer, LISTED and not priced.
 *
 * Pricing costs a paid routing lookup per job, so the list no longer prices
 * anything: it is one query and comes back at once. The operator ticks jobs and
 * only those are priced (`priceJobs`). Every eligible job is listed — none is
 * hidden for being hard to price; that is found out when it is ticked.
 */
export async function listInvoiceCandidates(input: InvoiceCandidatesInput) {
  const client = await repo.findClientById(input.clientId);
  if (!client) throw AppError.badRequest('That customer does not exist');

  // Bare days are whole business days; an explicit moment ("last 24 hours") is exact.
  const from = rangeStart(input.from);
  const to = rangeEnd(input.to);
  if (from > to) throw AppError.badRequest('The start date must not be after the end date.');

  const rows = await repo.findInvoiceableConsignments({
    clientId: input.clientId,
    from,
    to,
    take: CANDIDATE_LIMIT + 1,
  });
  const shown = rows.slice(0, CANDIDATE_LIMIT);
  const waits = await repo.findWaitWindows(shown.map((j) => j.id));

  return {
    client: { id: client.id, name: client.name, code: client.code, taxExempt: client.taxExempt },
    jobs: shown.map((j) => {
      const s = summaryOf(j, waits.get(j.id));
      return {
        consignmentId: j.id,
        orderNo: j.orderNo,
        ...s,
        // Not priced yet, so no card has said how many minutes are free.
        ...waitFields(combinedWait(s.pickupWaitMinutes, s.deliveryWaitMinutes), null),
      };
    }),
    /** More than `limit` jobs matched; the oldest `limit` are listed. */
    truncated: rows.length > CANDIDATE_LIMIT,
    limit: CANDIDATE_LIMIT,
  };
}

/**
 * Price just these jobs — the ones an operator ticked — exactly as they would
 * go on the invoice. Nothing is stored.
 *
 * With `invoiceId` the jobs are priced for that existing invoice, at the tax
 * rate it was raised with; otherwise for a new one, at today's rate.
 * Ids that are no longer invoiceable (billed meanwhile, another customer's,
 * not delivered) are returned in `unavailable` rather than dropped silently.
 */
export async function priceJobs(input: PriceJobsInput) {
  let taxPct: number;
  if (input.invoiceId) {
    const inv = await invoiceOr404(input.invoiceId);
    if (inv.client.id !== input.clientId) {
      throw AppError.badRequest('That invoice belongs to another customer');
    }
    taxPct = Number(inv.taxPct);
  } else {
    const client = await repo.findClientById(input.clientId);
    if (!client) throw AppError.badRequest('That customer does not exist');
    const settings = await repo.getSettings();
    taxPct = client.taxExempt ? 0 : Number(settings.taxPct);
  }

  const wanted = unique(input.consignmentIds);
  const rows = await repo.findInvoiceableConsignments({ clientId: input.clientId, ids: wanted });
  const found = new Set(rows.map((r) => r.id));
  const [priced, waits] = await Promise.all([
    priceMany(rows, { taxPct }),
    repo.findWaitWindows(rows.map((r) => r.id)),
  ]);

  return {
    taxPct,
    jobs: priced.map((p, i) => pricedJobDto(p, rows[i]!, waits.get(rows[i]!.id))),
    unavailable: wanted.filter((id) => !found.has(id)),
  };
}

const unique = (ids: string[]) => [...new Set(ids)];

/**
 * Refuse, naming them, when any asked-for job is no longer invoiceable. Before,
 * such jobs were dropped and the rest went on quietly — an invoice short of
 * jobs the operator ticked, with nothing said.
 */
async function refuseUnavailable(wanted: string[], jobs: { id: string }[]) {
  if (jobs.length === wanted.length) return;
  const have = new Set(jobs.map((j) => j.id));
  const gone = wanted.filter((id) => !have.has(id));
  const names = await repo.findOrderNumbers(gone);
  const which = names.length > 0 ? names.join(', ') : `${gone.length} job(s)`;
  throw AppError.conflict(
    `${which} can no longer be invoiced: already on an invoice, not delivered, or another customer's. Refresh the list and try again.`,
  );
}

/** Refuse, naming them, when any ticked job came back unpriceable. Nothing goes on. */
function refuseUnpriced(priced: PricedJob[]) {
  const bad = priced.filter((p) => !p.ok);
  if (bad.length === 0) return;
  throw AppError.badRequest(
    `Could not price ${bad.map((p) => `${p.orderNo} (${p.problem ?? 'unknown reason'})`).join('; ')}. Untick ${bad.length === 1 ? 'it' : 'them'} or fix and try again.`,
  );
}

/**
 * Two operators putting the same job on two invoices at once: the database's
 * unique rule stops the second, which used to surface as "Duplicate value for
 * consignmentId". Say what happened instead.
 */
function explainRace(err: unknown): unknown {
  if ((err as { code?: string } | null)?.code === 'P2002') {
    return AppError.conflict(
      'One of those jobs was put on another invoice while this was being priced. Refresh the list and try again.',
    );
  }
  return err;
}

/* ----------------------------------------------------------- preview */

/**
 * What could go on an invoice for this customer, priced but not committed.
 *
 * Jobs that cannot be priced are returned too, with the reason, rather than
 * being filtered out. A job silently missing from a billing run is how revenue
 * goes astray; a job listed with "no delivery postcode" gets fixed. (No rate
 * card is not a failure: such a job comes back OK at $0, to be priced by hand.)
 */
export async function previewInvoice(input: PreviewInvoiceInput) {
  const client = await repo.findClientById(input.clientId);
  if (!client) throw AppError.badRequest('That customer does not exist');

  const settings = await repo.getSettings();
  const taxPct = client.taxExempt ? 0 : Number(settings.taxPct);

  // Whole business days, both ends inclusive, in BUSINESS_TIME_ZONE: an
  // operator picking "the 1st to the 7th" means everything delivered from
  // 00:00 on the 1st to the last moment of the 7th, Toronto time, not UTC.
  // The picker sends plain days, which arrive here as midnight UTC; an
  // explicit moment ("last 24 hours") is honoured exactly.
  const jobs = await repo.findInvoiceableConsignments({
    clientId: input.clientId,
    from: rangeStart(input.from),
    to: rangeEnd(input.to),
  });
  const [priced, waits] = await Promise.all([
    priceMany(jobs, { taxPct }),
    repo.findWaitWindows(jobs.map((j) => j.id)),
  ]);

  return {
    client: { id: client.id, name: client.name, code: client.code, taxExempt: client.taxExempt },
    taxPct,
    jobs: priced.map((p, i) => pricedJobDto(p, jobs[i]!, waits.get(jobs[i]!.id))),
    totals: totalsOf(priced.filter((p) => p.ok)),
  };
}

/** A priced job as the console shows it: the price, the order, and its waits. */
function pricedJobDto(p: PricedJob, job: repo.InvoiceableRow, w?: repo.WaitWindow) {
  return {
    ...p,
    ...summaryOf(job, w),
    // Last, so the combined minutes and free minutes are the ones it was priced on.
    ...waitFields(p.waitMinutes, p.freeWaitMinutes),
  };
}

function summaryOf(job: repo.InvoiceableRow, w?: repo.WaitWindow) {
  const waits = waitsOf(w, job);
  return {
    /** Each stop's wait; the billed wait is the two combined. */
    pickupWaitMinutes: waits.pickup,
    deliveryWaitMinutes: waits.delivery,
    clientReference: job.clientReference,
    deliveredAt: job.deliveredAt,
    senderName: job.senderName,
    receiverName: job.receiverName,
    receiverCity: job.receiverCity,
    qty: job.items.reduce((s, i) => s + i.qty, 0),
    weightLb: round2(job.items.reduce((s, i) => s + Number(i.weightLb ?? 0), 0)),
  };
}

function totalsOf(priced: PricedJob[]) {
  const sum = (pick: (p: PricedJob) => number) => round2(priced.reduce((s, p) => s + pick(p), 0));
  return {
    count: priced.length,
    baseTotal: sum((p) => p.baseAmount),
    serviceTotal: sum((p) => p.serviceAmount),
    levyTotal: sum((p) => p.levyAmount),
    taxTotal: sum((p) => p.taxAmount),
    grandTotal: sum((p) => p.grandTotal),
  };
}

/* ------------------------------------------------------------ create */

export async function createInvoice(input: CreateInvoiceInput, actorId: string) {
  const client = await repo.findClientById(input.clientId);
  if (!client) throw AppError.badRequest('That customer does not exist');

  /*
   * An empty invoice is a legitimate thing to raise: the customer is being
   * billed this cycle and the work is still going out of the door, so the
   * header exists first and jobs join it later.
   *
   * Asking for *specific* jobs and getting none is still an error, though —
   * that means every id was wrong, already billed, or not delivered, and
   * silently handing back an empty invoice would look like it had worked.
   */
  const wanted = unique(input.consignmentIds);

  const jobs =
    wanted.length === 0
      ? []
      : await repo.findInvoiceableConsignments({ clientId: input.clientId, ids: wanted });
  // Every ticked job goes on, or none does and the operator is told which.
  await refuseUnavailable(wanted, jobs);

  const settings = await repo.getSettings();
  const taxPct = client.taxExempt ? 0 : Number(settings.taxPct);
  const priced = jobs.length === 0 ? [] : await priceMany(jobs, { taxPct });
  refuseUnpriced(priced);

  // Both are calendar days (midnight UTC), so they print the same day on any
  // machine; "today" is the business's today, not the server's.
  const invoiceDate = input.invoiceDate ?? businessToday();
  const dueDate = dayValue(addDays(dayOf(invoiceDate), client.paymentTermsDays));

  // The number is taken outside the insert on purpose; see the repository.
  const number = await repo.nextInvoiceNumber();

  // Header, lines and totals in one transaction: a clash on any job leaves
  // no empty invoice behind.
  let created: { id: string };
  try {
    created = await repo.createInvoiceWithLines(
      {
        number,
        clientId: client.id,
        invoiceDate,
        dueDate,
        status: 'OPEN',
        taxPct,
        createdById: actorId,
        ...(input.notes ? { notes: input.notes } : {}),
      },
      (invoiceId) => priced.map((p) => lineCreate(invoiceId, p)),
    );
  } catch (err) {
    throw explainRace(err);
  }

  return detailDto(created.id);
}

function lineCreate(invoiceId: string, p: PricedJob): Prisma.InvoiceLineUncheckedCreateInput {
  return {
    invoiceId,
    consignmentId: p.consignmentId,
    rateCardId: p.rateCardId,
    levyPct: p.levyPct,
    distanceKm: p.distanceKm,
    waitMinutes: p.waitMinutes,
    freeWaitMinutes: p.freeWaitMinutes,
    baseAmount: p.baseAmount,
    serviceAmount: p.serviceAmount,
    levyAmount: p.levyAmount,
    taxAmount: p.taxAmount,
    grandTotal: p.grandTotal,
    ratingNotes: notesOf(p),
    // CARD and nulls for every job not priced from a saved quote.
    priceSource: p.priceSource ?? 'CARD',
    quoteId: p.quoteId ?? null,
    quoteNote: p.quoteNote ?? null,
    cardLevyPct: p.cardLevyPct ?? null,
    quotedLevyPct: p.quotedLevyPct ?? null,
    cardGrandTotal: p.cardGrandTotal ?? null,
    quotedGrandTotal: p.quotedGrandTotal ?? null,
    cardFreeWaitMinutes: p.cardFreeWaitMinutes ?? null,
    quotedFreeWaitMinutes: p.quotedFreeWaitMinutes ?? null,
    priceLines: { create: p.lines.map(priceLineCreate) },
  };
}

/**
 * A priced job's notes with its warnings. Warnings travel with the line. "The
 * routing engine was unreachable, so distance was not charged" used to be
 * shown once and thrown away, leaving an under-billed line with nothing on it
 * to say why.
 */
function notesOf(p: PricedJob) {
  return [p.ratingNotes, ...p.warnings.map((w) => `! ${w}`)].filter(Boolean).join('\n');
}

function priceLineCreate(l: PricedLine) {
  return {
    kind: l.kind,
    key: l.key,
    label: l.label,
    detail: l.detail,
    amount: l.amount,
    sortOrder: l.sortOrder,
    editable: l.editable,
    cardAmount: l.cardAmount ?? null,
    quotedAmount: l.quotedAmount ?? null,
    cardDetail: l.cardDetail ?? null,
    quotedDetail: l.quotedDetail ?? null,
    source: l.source ?? null,
    reason: l.reason ?? null,
    reasonBy: l.reasonBy ?? null,
  };
}

/* -------------------------------------------------------------- read */

export async function listInvoices(q: ListInvoicesQuery) {
  const where: Prisma.InvoiceWhereInput = {
    ...(q.clientId ? { clientId: q.clientId } : {}),
    ...(q.status ? { status: q.status } : {}),
    // invoiceDate is a calendar day, so "to the 7th" runs up to (not into) the
    // 8th — which also catches older invoices stamped with a time on the 7th.
    ...(q.from || q.to
      ? {
          invoiceDate: {
            ...(q.from ? { gte: q.from } : {}),
            ...(q.to
              ? isDayValue(q.to)
                ? { lt: dayValue(addDays(dayOf(q.to), 1)) }
                : { lte: q.to }
              : {}),
          },
        }
      : {}),
    ...(q.q
      ? {
          OR: [
            { number: { contains: q.q, mode: 'insensitive' } },
            { client: { name: { contains: q.q, mode: 'insensitive' } } },
            { client: { code: { contains: q.q, mode: 'insensitive' } } },
            // An invoice billed to someone other than its customer is found by that name too.
            { billToName: { contains: q.q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const rows = await repo.listInvoices(where);
  const counts = await repo.countPriceChanges(rows.map((r) => r.id));
  return rows.map((r) => toInvoiceDto(r, undefined, counts.get(r.id) ?? 0));
}

export async function getInvoice(id: string) {
  return detailDto(id);
}

/* ------------------------------------------------------------ mutate */

export async function updateInvoice(id: string, input: UpdateInvoiceInput) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);
  const { billTo, ...rest } = input;
  await repo.updateInvoice(id, {
    ...rest,
    ...(billTo !== undefined ? billToColumns(billTo) : {}),
  });
  return detailDto(id);
}

export async function addLines(id: string, input: AddLinesInput) {
  const row = await invoiceOr404(id);
  mustBeOpen(row);

  const wanted = unique(input.consignmentIds);
  const jobs = await repo.findInvoiceableConsignments({ clientId: row.client.id, ids: wanted });
  await refuseUnavailable(wanted, jobs);

  const priced = await priceMany(jobs, { taxPct: Number(row.taxPct) });
  refuseUnpriced(priced);

  // Pricing took a while: re-check the invoice under a lock before writing.
  try {
    await repo.addLinesLocked(
      id,
      priced.map((p) => lineCreate(id, p)),
      (status) => {
        if (status === null) throw AppError.notFound('That invoice was deleted meanwhile');
        mustBeOpen({ status, number: row.number });
      },
    );
  } catch (err) {
    throw explainRace(err);
  }
  return detailDto(id);
}

export async function removeLine(id: string, lineId: string) {
  const row = await invoiceOr404(id);
  mustBeOpen(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');

  await repo.deleteLine(lineId);
  await repo.refreshTotals(id);
  return detailDto(id);
}

/**
 * Override one job's carriage amounts, its manual lines, or its levy and tax
 * RATES.
 *
 * Everything downstream is recomputed from what is left: change the base and
 * the levy follows, change either and the tax follows. Nothing recalculates
 * the *rate*, because the whole point of an override is that the rate card got
 * it wrong. The levy % and tax % may be typed; the levy, tax and total AMOUNTS
 * never are — they are always computed from the rates.
 */
export async function editLine(id: string, lineId: string, input: EditLineInput) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');
  const ahKey = input.serviceAmounts?.length ? await afterHoursKey() : null;

  /*
   * The quote-only columns are null on every rate-card job, so carrying them
   * through changes nothing there. On a quoted job they are kept even on a
   * row edited by hand, so the panel can still offer "Use card price" and
   * "Use quoted price" to undo the edit.
   */
  const noQuote = {
    cardAmount: null,
    quotedAmount: null,
    cardDetail: null,
    quotedDetail: null,
    source: null,
    reason: null,
    reasonBy: null,
  } as const;

  const kept = line.priceLines
    .filter((p) => p.kind !== 'LEVY' && p.kind !== 'TAX' && p.kind !== 'MANUAL')
    .map((p) => ({
      kind: p.kind,
      key: p.key,
      label: p.label,
      detail: p.detail,
      amount: Number(p.amount),
      sortOrder: p.sortOrder,
      editable: p.editable,
      cardAmount: num(p.cardAmount),
      quotedAmount: num(p.quotedAmount),
      cardDetail: p.cardDetail,
      quotedDetail: p.quotedDetail,
      source: sourceOf(p.source),
      reason: p.reason,
      reasonBy: p.reasonBy,
    }));

  /*
   * The console sends a whole group (base + distance + waiting, or every
   * service) when one value in it changes. Only a value that actually differs
   * counts as typed by hand; an unchanged one keeps its working, its charged
   * side and its quote reason, or saving a manual line would quietly strip the
   * quoted price changes the Approve check is there to show.
   */
  const unchanged = (stored: number, sent: number) => round2(stored) === round2(sent);

  const set = (kind: 'BASE' | 'DISTANCE' | 'WAITING', amount: number | undefined) => {
    if (amount === undefined) return;
    const found = kept.find((p) => p.kind === kind);
    if (found) {
      if (unchanged(found.amount, amount)) return;
      found.amount = amount;
      // The old detail described arithmetic that no longer produced this
      // number, so it would read as a lie. Say who changed it instead.
      found.detail = 'edited by hand';
      // Typed by hand: neither side is charged any more, so it is no longer a
      // quoted price change.
      found.source = null;
    } else {
      kept.push({
        kind,
        key: kind.toLowerCase(),
        label: kind === 'BASE' ? 'Base rate' : kind === 'DISTANCE' ? 'Distance' : 'Waiting',
        detail: 'added by hand',
        amount,
        sortOrder: kept.length,
        editable: true,
        ...noQuote,
      });
    }
  };

  set('BASE', input.baseAmount);
  set('DISTANCE', input.distanceAmount);
  set('WAITING', input.waitingAmount);

  /*
   * Service charges, corrected one by one.
   *
   * Refused rather than ignored when the line is not editable: a charge the
   * system added must keep agreeing with the rule that produced it, and
   * silently dropping the change would leave the operator believing they had
   * made one. The After Hour Charge is the exception — its rate may be typed
   * even when the system added it from the clock.
   */
  for (const s of input.serviceAmounts ?? []) {
    const row = kept.find((p) => p.key === s.key && p.kind === 'SERVICE');
    if (!row) throw AppError.badRequest(`No service charge "${s.key}" on this job`);
    if (!row.editable && row.key !== ahKey) {
      throw AppError.badRequest(`"${row.label}" is added by the system and cannot be re-priced`);
    }
    if (unchanged(row.amount, s.amount)) continue;
    row.amount = s.amount;
    row.detail = 'edited by hand';
    row.source = null;
  }

  const manual =
    input.manualLines?.map((m, i) => ({
      kind: 'MANUAL' as const,
      key: `manual:${i}`,
      label: m.label,
      detail: 'added by hand',
      amount: m.amount,
      sortOrder: 500 + i,
      editable: true,
      ...noQuote,
    })) ??
    line.priceLines
      .filter((p) => p.kind === 'MANUAL')
      .map((p) => ({
        kind: 'MANUAL' as const,
        key: p.key,
        label: p.label,
        detail: p.detail,
        amount: Number(p.amount),
        sortOrder: p.sortOrder,
        editable: true,
        ...noQuote,
      }));

  const rebuilt = [...kept, ...manual].sort((a, b) => a.sortOrder - b.sortOrder);

  const sumOf = (...kinds: string[]) =>
    round2(rebuilt.filter((p) => kinds.includes(p.kind)).reduce((s, p) => s + p.amount, 0));

  const baseAmount = sumOf('BASE', 'DISTANCE', 'WAITING');
  const serviceAmount = sumOf('SERVICE', 'MANUAL');

  // The levy rides on the carriage only, exactly as the quote engine has it.
  // Its % may be typed; as with amounts, only a value that differs counts.
  const storedLevyPct = Number(line.levyPct);
  const levyTyped = input.levyPct !== undefined && !unchanged(storedLevyPct, input.levyPct);
  const levyPct = input.levyPct ?? storedLevyPct;
  const levyAmount = round2((baseAmount * levyPct) / 100);
  // A quoted job keeps its levy row even at $0, with both sides' amounts and
  // which is charged, so "Use card price" for the levy is never lost.
  const oldLevy =
    line.priceSource === 'QUOTE' ? line.priceLines.find((p) => p.kind === 'LEVY') : undefined;
  if (oldLevy || levyAmount !== 0 || (levyTyped && baseAmount !== 0)) {
    rebuilt.push({
      kind: 'LEVY',
      key: 'levy',
      label: `Levy ${levyPct}%`,
      detail: `${levyPct}% of ${baseAmount.toFixed(2)} base price`,
      amount: levyAmount,
      sortOrder: 900,
      editable: false,
      ...noQuote,
      ...(oldLevy
        ? {
            cardAmount: num(oldLevy.cardAmount),
            quotedAmount: num(oldLevy.quotedAmount),
            source: sourceOf(oldLevy.source),
            reason: oldLevy.reason,
            reasonBy: oldLevy.reasonBy,
          }
        : {}),
      // A typed % is neither side's: no longer a quoted price change.
      ...(levyTyped ? { source: null } : {}),
    });
  }

  // The line's own tax % when one was typed, else the invoice's.
  const taxPct = input.taxPct ?? lineTaxPct(line, row.taxPct);
  const subTotal = round2(baseAmount + serviceAmount + levyAmount);
  const taxAmount = taxPct > 0 ? round2((subTotal * taxPct) / 100) : 0;
  if (taxAmount !== 0) {
    const oldTax = line.priceLines.find((p) => p.kind === 'TAX');
    rebuilt.push({
      kind: 'TAX',
      key: 'tax',
      label: 'Tax',
      detail: `${taxPct}% of ${subTotal.toFixed(2)} sub total`,
      amount: taxAmount,
      sortOrder: 950,
      editable: false,
      ...noQuote,
      cardAmount: oldTax ? num(oldTax.cardAmount) : null,
    });
  }

  const saved = await repo.replaceLinePrices(
    lineId,
    line.updatedAt,
    {
      // Rates are stored only when typed; a Reprice puts the system's back.
      ...(input.levyPct !== undefined ? { levyPct } : {}),
      ...(input.taxPct !== undefined ? { taxPct: input.taxPct } : {}),
      baseAmount,
      serviceAmount,
      levyAmount,
      taxAmount,
      grandTotal: round2(subTotal + taxAmount),
      edited: true,
    },
    rebuilt,
  );
  if (!saved) throw lineChanged();
  await repo.refreshTotals(id);
  return detailDto(id);
}

/**
 * `replaceLinePrices` wrote nothing: the line changed after this request read
 * it (two admins, two tabs, or a Reprice beside a switch). Nothing was logged
 * either, so refreshing and trying again is always safe.
 */
const lineChanged = () =>
  AppError.conflict(
    "Someone else changed this job's prices while you were working. Refresh and try again.",
  );

/**
 * One `price_log` row for a change made on an invoice line. `message` is the
 * one-line sentence the history lists show.
 */
function lineLog(args: {
  actor: Actor | undefined;
  actorName: string | null;
  quote: { id: string; ref: string; version: number } | null;
  invoice: { id: string; number: string; client: { id: string; name: string } };
  line: { id: string; consignmentId: string; orderNo: string };
  field: string;
  label: string;
  fromValue: string;
  toValue: string;
  reason: string | null;
  amount: number;
}): Prisma.PriceLogCreateManyInput {
  const { invoice, line, label, fromValue, toValue, reason } = args;
  return {
    event: 'LINE_SOURCE_SWITCHED',
    actorUserId: args.actor?.id ?? null,
    actorName: args.actorName,
    actorEmail: args.actor?.email ?? null,
    quoteId: args.quote?.id ?? null,
    quoteRef: args.quote?.ref ?? null,
    quoteVersion: args.quote?.version ?? null,
    consignmentId: line.consignmentId,
    orderNo: line.orderNo,
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    invoiceLineId: line.id,
    clientId: invoice.client.id,
    clientName: invoice.client.name,
    field: args.field,
    label,
    fromValue,
    toValue,
    reason,
    amount: args.amount,
    message: `${invoice.number} · ${line.orderNo} · ${label}: ${fromValue} → ${toValue}${reason ? ` (${reason})` : ''}`,
  };
}

/**
 * Throw away the hand edits on one job and ask the rate card — or its saved
 * quote — again, in the way the line is set to be priced: from the version an
 * admin picked, from the rate card only, or (neither) from the current quote.
 *
 * On a quoted job the admin's explicit card/quoted choices survive a reprice;
 * any that can no longer be applied are logged, in the same transaction. A
 * rate-card job repriced from the rate card is exactly what it always was.
 */
export async function repriceLine(id: string, lineId: string, actor?: Actor) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');

  await repriceCore(row, line, actor, { cardOnly: line.cardOnly, pickedQuoteId: line.pickedQuoteId });
  await repo.refreshTotals(id);
  return detailDto(id);
}

/** How a line is to be priced: from the rate card only, or from this quote version (null = current). */
type RepriceMode = { cardOnly: boolean; pickedQuoteId: string | null };
/** What a reprice came out as: the new grand total, and what actually priced the job. */
type RepriceOutcome = { grandTotal: number; priceSource: string; quoteId: string | null };

type InvoiceRow = Awaited<ReturnType<typeof invoiceOr404>>;
type LineRow = NonNullable<Awaited<ReturnType<typeof repo.findLine>>>;

/**
 * Reprice one line and store the result, with its log rows, in one write. The
 * invoice's totals are the caller's to refresh — "Use rate card price" reprices
 * every line and refreshes them once.
 *
 * A Reprice, a version pick and "Use rate card price" all put the system's
 * rates back, so a tax % typed for the line is cleared. `extraLogs` is handed
 * the outcome — the new grand total, what priced the job (CARD or QUOTE) and
 * the quote that did — and its rows are written in the same transaction.
 */
async function repriceCore(
  row: InvoiceRow,
  line: LineRow,
  actor: Actor | undefined,
  mode: RepriceMode,
  extraLogs: (outcome: RepriceOutcome) =>
    | Prisma.PriceLogCreateManyInput[]
    | Promise<Prisma.PriceLogCreateManyInput[]> = () => [],
): Promise<void> {
  // Not the pool query: that one filters out anything already invoiced, which
  // is precisely the job being re-priced.
  const job = await repo.findPriceableConsignment(line.consignmentId);
  if (!job) {
    throw AppError.conflict('That job can no longer be priced from a rate card.');
  }

  const [p] = await priceMany([job], {
    taxPct: Number(row.taxPct),
    ...(mode.cardOnly ? { cardOnly: new Set([line.consignmentId]) } : {}),
    ...(mode.pickedQuoteId
      ? { pickedQuotes: new Map([[line.consignmentId, mode.pickedQuoteId]]) }
      : {}),
  });
  if (mode.cardOnly) {
    // "Rate card" means the card's price, or nothing: a $0 line to price by
    // hand is not what was asked for.
    if (!p.ok || p.rateCardId === null) {
      throw AppError.conflict(
        `${line.consignment.orderNo}: no rate card price — ${p.problem ?? 'no rate card in force for this customer'}`,
      );
    }
  } else {
    if (!p.ok) throw AppError.conflict(p.problem ?? 'That job could not be re-priced.');
    // Still no card: "re-pricing" would only reset the hand-entered prices to $0.
    // Once the customer has an active card, Reprice prices it from that card.
    // A job priced from its quote needs no card.
    if (p.rateCardId === null && p.priceSource !== 'QUOTE') {
      throw AppError.conflict(
        `There is still no active rate card for this customer, so ${p.orderNo} is priced by hand. Edit its prices instead.`,
      );
    }
  }

  const newSource = p.priceSource ?? 'CARD';
  let rows: PricedLine[] = p.lines;
  let money = {
    levyPct: p.levyPct,
    freeWaitMinutes: p.freeWaitMinutes,
    baseAmount: p.baseAmount,
    serviceAmount: p.serviceAmount,
    levyAmount: p.levyAmount,
    taxAmount: p.taxAmount,
    grandTotal: p.grandTotal,
  };
  const lost: { key: string; label: string; from: string; to: string }[] = [];

  // The admin's per-row picks belong to one quote version: re-applied while the
  // same version prices it, never carried to another (that starts clean).
  if (
    line.priceSource === 'QUOTE' &&
    newSource === 'QUOTE' &&
    (line.quoteId ?? null) === (p.quoteId ?? null)
  ) {
    const opts: SwitchOptions = {
      cardLevyPct: p.cardLevyPct ?? null,
      quotedLevyPct: p.quotedLevyPct ?? p.levyPct,
      currentLevyPct: p.levyPct,
      cardFreeWaitMinutes: p.cardFreeWaitMinutes ?? null,
      quotedFreeWaitMinutes: p.quotedFreeWaitMinutes ?? p.freeWaitMinutes ?? 0,
      currentFreeWaitMinutes: p.freeWaitMinutes ?? 0,
      taxPct: Number(row.taxPct),
    };
    const re = reapplySources(
      line.priceLines.map((pl) => ({
        key: pl.key,
        label: pl.label,
        source: sourceOf(pl.source),
        amount: Number(pl.amount),
      })),
      p.lines.map(chargedRowOf),
      opts,
    );
    if (re.result) {
      rows = re.result.rows;
      money = {
        levyPct: re.result.levyPct,
        freeWaitMinutes: re.result.freeWaitMinutes,
        baseAmount: re.result.baseAmount,
        serviceAmount: re.result.serviceAmount,
        levyAmount: re.result.levyAmount,
        taxAmount: re.result.taxAmount,
        grandTotal: re.result.grandTotal,
      };
    }
    lost.push(...re.lost);
  }

  const moved = line.priceSource !== newSource;
  const logs: Prisma.PriceLogCreateManyInput[] = [];
  if (lost.length > 0 || moved) {
    // The quote the job is now priced from, else the one it was.
    const newQuote = newSource === 'QUOTE' && p.quoteId ? await repo.findQuoteRef(p.quoteId) : null;
    const quote = newQuote ?? line.quote;
    const actorName = actor ? await repo.findUserName(actor.id) : null;
    const base = {
      actor,
      actorName,
      quote: quote ? { id: quote.id, ref: quote.ref, version: quote.version } : null,
      invoice: row,
      line: { id: line.id, consignmentId: line.consignmentId, orderNo: line.consignment.orderNo },
    };
    for (const l of lost) {
      logs.push(
        lineLog({
          ...base,
          field: l.key,
          label: l.label,
          fromValue: l.from,
          toValue: l.to,
          reason: 'Repriced — the earlier choice is no longer available',
          amount: money.grandTotal,
        }),
      );
    }
    if (moved) {
      const side = (s: string, ref: string | undefined) =>
        s === 'QUOTE' ? `Quote ${ref ?? ''}`.trim() : 'Rate card';
      logs.push(
        lineLog({
          ...base,
          field: 'priceSource',
          label: 'Priced from',
          fromValue: side(line.priceSource, line.quote?.ref),
          toValue: side(newSource, newQuote?.ref),
          reason: 'Repriced',
          amount: p.grandTotal,
        }),
      );
    }
  }

  logs.push(
    ...(await extraLogs({
      grandTotal: money.grandTotal,
      priceSource: newSource,
      quoteId: newSource === 'QUOTE' ? (p.quoteId ?? null) : null,
    })),
  );

  const saved = await repo.replaceLinePrices(
    line.id,
    line.updatedAt,
    {
      // A disconnect only when something is connected (a quoted job may have no card).
      ...(p.rateCardId
        ? { rateCard: { connect: { id: p.rateCardId } } }
        : line.rateCardId
          ? { rateCard: { disconnect: true } }
          : {}),
      levyPct: money.levyPct,
      distanceKm: p.distanceKm,
      waitMinutes: p.waitMinutes,
      freeWaitMinutes: money.freeWaitMinutes,
      baseAmount: money.baseAmount,
      serviceAmount: money.serviceAmount,
      levyAmount: money.levyAmount,
      taxAmount: money.taxAmount,
      grandTotal: money.grandTotal,
      // With its warnings, as when the line was added ("the picked quote was
      // not found, so the current one priced it" must not be thrown away).
      ratingNotes: notesOf(p),
      edited: false,
      // The system's tax % again, not one typed for the line.
      taxPct: null,
      priceSource: newSource,
      ...(p.quoteId
        ? { quote: { connect: { id: p.quoteId } } }
        : line.quoteId
          ? { quote: { disconnect: true } }
          : {}),
      cardOnly: mode.cardOnly,
      ...(mode.pickedQuoteId
        ? { pickedQuote: { connect: { id: mode.pickedQuoteId } } }
        : line.pickedQuoteId
          ? { pickedQuote: { disconnect: true } }
          : {}),
      quoteNote: p.quoteNote ?? null,
      cardLevyPct: p.cardLevyPct ?? null,
      quotedLevyPct: p.quotedLevyPct ?? null,
      cardGrandTotal: p.cardGrandTotal ?? null,
      quotedGrandTotal: p.quotedGrandTotal ?? null,
      cardFreeWaitMinutes: p.cardFreeWaitMinutes ?? null,
      quotedFreeWaitMinutes: p.quotedFreeWaitMinutes ?? null,
    },
    rows.map(priceLineCreate),
    logs,
  );
  if (!saved) throw lineChanged();
}

/**
 * Price one job from a chosen version of its quote, or — `quoteId: null` —
 * from the rate card only, ignoring its quotes. Admin only (the route says so).
 * The choice is stored on the line, so a later Reprice keeps using it; like a
 * Reprice it throws away the hand edits. The pick and its log row are written
 * in one transaction. The row records what priced the job before and what
 * prices it now — the outcome, not the request — and is not written when they
 * are the same (re-picking the same thing still reprices).
 */
export async function setLineQuote(
  id: string,
  lineId: string,
  input: LineQuoteInput,
  actor: Actor,
) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');

  const q = input.quoteId ? await repo.findQuoteForPick(input.quoteId) : null;
  if (input.quoteId && (!q || q.consignmentId !== line.consignmentId)) {
    throw AppError.badRequest('That quote is not for this job');
  }

  const mode: RepriceMode = input.quoteId
    ? { cardOnly: false, pickedQuoteId: input.quoteId }
    : { cardOnly: true, pickedQuoteId: null };

  const actorName = await repo.findUserName(actor.id);
  // What actually priced the line: a CARD line can still carry a quote that
  // did not match, so the quote alone does not say it priced the job.
  const fromValue =
    line.priceSource === 'QUOTE' && line.quote
      ? `${line.quote.ref} v${line.quote.version}`
      : 'Rate card';
  await repriceCore(row, line, actor, mode, async (out) => {
    // The version that priced it now, which is not always the one picked (a
    // picked version not found falls back to the current one).
    const used =
      out.priceSource === 'QUOTE' && out.quoteId
        ? out.quoteId === q?.id
          ? q
          : await repo.findQuoteRef(out.quoteId)
        : null;
    const toValue = used
      ? `${used.ref} v${used.version}`
      : out.priceSource === 'QUOTE'
        ? 'Quote'
        : 'Rate card';
    if (fromValue === toValue) return [];
    const quote = used ?? q ?? line.quote;
    return [
      lineLog({
        actor,
        actorName,
        quote: quote ? { id: quote.id, ref: quote.ref, version: quote.version } : null,
        invoice: row,
        line: { id: line.id, consignmentId: line.consignmentId, orderNo: line.consignment.orderNo },
        field: 'quoteVersion',
        label: 'Quote version',
        fromValue,
        toValue,
        reason: null,
        amount: out.grandTotal,
      }),
    ];
  });
  await repo.refreshTotals(id);
  return detailDto(id);
}

/**
 * "Use rate card price": reprice every job on the invoice from the rate card
 * only, exactly as if it had no quote, and keep that choice on each line. Admin
 * only (the route says so).
 *
 * One line at a time, each read fresh. A job the card cannot price (no card in
 * force, no rate for its level or zone…) is skipped, left exactly as it was,
 * and reported with the reason — the rest still go through.
 *
 * The run is long, so the invoice's status is re-read before each line: once
 * it has been approved (or deleted) meanwhile, the run stops and every line
 * not yet done is reported as skipped, unchanged.
 */
export async function useCardPrices(id: string, actor: Actor) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);

  let priced = 0;
  let stopped = false;
  const skipped: Array<{ lineId: string; orderNo: string; reason: string }> = [];
  for (const [i, l] of row.lines.entries()) {
    const live = await repo.findInvoiceStatus(id);
    if (!live || live.status === 'APPROVED') {
      stopped = true;
      for (const rest of row.lines.slice(i)) {
        skipped.push({
          lineId: rest.id,
          orderNo: rest.consignment.orderNo,
          reason: 'Invoice was approved while pricing — not changed',
        });
      }
      break;
    }
    const line = await repo.findLine(id, l.id);
    // Taken off the invoice meanwhile: nothing to price.
    if (!line) continue;
    try {
      await repriceCore(row, line, actor, { cardOnly: true, pickedQuoteId: null });
      priced++;
    } catch (err) {
      // A refusal (4xx) is the reason to show. Anything else is a fault: logged
      // here, and not passed on raw (a database message is no use on screen).
      if (!(err instanceof AppError)) {
        console.error(`useCardPrices: invoice ${id} line ${l.id} could not be priced`, err);
      }
      skipped.push({
        lineId: l.id,
        orderNo: l.consignment.orderNo,
        reason: err instanceof AppError ? err.message : 'Could not be priced — server error',
      });
    }
  }

  // Nothing written before a stop: nothing to total, and the invoice may be locked.
  if (!stopped || priced > 0) await repo.refreshTotals(id);
  return { invoice: await detailDto(id), priced, skipped };
}

/**
 * Charge one row of a quoted job from the rate card or from the quote. Admin
 * only (the route says so). Levy and tax follow; the line's levy % and free
 * waiting minutes follow the side their row is charged from. The change and
 * its log row are written in one transaction.
 */
export async function setLinePriceSource(
  id: string,
  lineId: string,
  input: LinePriceSourceInput,
  actor: Actor,
) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');
  if (line.priceSource !== 'QUOTE') throw AppError.conflict('This job is not priced from a quote.');

  const rows = chargedRowsOf(line);
  const target = rows.find((r) => r.key === input.key);
  if (!target) throw AppError.notFound(`No price line "${input.key}" on this job`);
  // A hand-edited row has source null, so switching it is never a no-op.
  if (target.source === input.source) return detailDto(id);

  let res: SwitchResult;
  try {
    res = switchSource(rows, input.key, input.source, {
      cardLevyPct: num(line.cardLevyPct),
      quotedLevyPct: Number(line.quotedLevyPct ?? line.levyPct),
      currentLevyPct: Number(line.levyPct),
      cardFreeWaitMinutes: line.cardFreeWaitMinutes,
      quotedFreeWaitMinutes: line.quotedFreeWaitMinutes ?? line.freeWaitMinutes ?? 0,
      currentFreeWaitMinutes: line.freeWaitMinutes ?? 0,
      // A tax % typed for this line stays; switching a row is not a reprice.
      taxPct: lineTaxPct(line, row.taxPct),
    });
  } catch (err) {
    const code = err instanceof Error ? err.message : '';
    if (code === 'NO_CARD_AMOUNT') throw AppError.conflict('There is no rate card price for this line.');
    if (code === 'NO_QUOTED_AMOUNT') throw AppError.conflict('This line is not in the quote.');
    if (code === 'NOT_SWITCHABLE') {
      throw AppError.badRequest('Only base, distance, waiting, services and levy can be switched.');
    }
    if (code === 'NO_SUCH_LINE') throw AppError.notFound(`No price line "${input.key}" on this job`);
    throw err;
  }

  const after = res.rows.find((r) => r.key === input.key) ?? target;
  const log = lineLog({
    actor,
    actorName: await repo.findUserName(actor.id),
    quote: line.quote ? { id: line.quote.id, ref: line.quote.ref, version: line.quote.version } : null,
    invoice: row,
    line: { id: lineId, consignmentId: line.consignmentId, orderNo: line.consignment.orderNo },
    field: input.key,
    label: target.label,
    fromValue: `${srcLabel(target.source)} $${target.amount.toFixed(2)}`,
    toValue: `${srcLabel(input.source)} $${after.amount.toFixed(2)}`,
    reason: null,
    amount: res.grandTotal,
  });

  const saved = await repo.replaceLinePrices(
    lineId,
    line.updatedAt,
    {
      levyPct: res.levyPct,
      freeWaitMinutes: res.freeWaitMinutes,
      baseAmount: res.baseAmount,
      serviceAmount: res.serviceAmount,
      levyAmount: res.levyAmount,
      taxAmount: res.taxAmount,
      grandTotal: res.grandTotal,
    },
    res.rows.map(priceLineCreate),
    [log],
  );
  if (!saved) throw lineChanged();
  await repo.refreshTotals(id);
  return detailDto(id);
}

/** One job's price history (quotes saved for it, switches on any invoice), newest first. */
export async function getLinePriceLog(id: string, lineId: string) {
  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');
  const rows = await repo.findPriceLogByConsignment(line.consignmentId);
  return { rows: rows.map(toPriceLogDto) };
}

/* ----------------------------------------------------------- approval */

export async function approveInvoice(id: string, actorId: string) {
  const row = await invoiceOr404(id);
  if (row.status === 'APPROVED') {
    throw AppError.conflict(`Invoice ${row.number} is already approved.`);
  }
  if (row.lines.length === 0) {
    throw AppError.conflict('An invoice with no jobs on it cannot be approved.');
  }
  // A job added with no rate card goes on with its carriage at $0 for a person
  // to price. Locking it there would bill the customer nothing for the work
  // itself. The CARRIAGE (base) is checked, not the total: an automatic After
  // Hour Charge can make the total non-zero while the job is still unpriced.
  // A job priced from its quote is priced, card or no card.
  const unpriced = row.lines.filter(
    (l) => l.rateCardId === null && Number(l.baseAmount) === 0 && l.priceSource !== 'QUOTE',
  );
  if (unpriced.length > 0) {
    throw AppError.conflict(
      `${unpriced.map((l) => l.consignment.orderNo).join(', ')} ${
        unpriced.length === 1 ? 'has' : 'have'
      } no rate card and no base price yet. Price ${unpriced.length === 1 ? 'it' : 'them'} by hand before approving.`,
    );
  }

  await repo.updateInvoice(id, {
    status: 'APPROVED',
    approvedBy: { connect: { id: actorId } },
    approvedAt: new Date(),
  });
  return detailDto(id);
}

/**
 * Back to CLOSED, with the stamps cleared.
 *
 * Clearing them is the point: an invoice that was approved, changed and
 * re-approved must show the second approval, not the first. Leaving the
 * original name attached would put someone's signature on numbers they never
 * saw.
 */
export async function unapproveInvoice(id: string) {
  const row = await invoiceOr404(id);
  if (row.status !== 'APPROVED') {
    throw AppError.conflict(`Invoice ${row.number} is not approved.`);
  }

  await repo.updateInvoice(id, {
    status: 'CLOSED',
    approvedBy: { disconnect: true },
    approvedAt: null,
  });
  return detailDto(id);
}

export async function deleteInvoice(id: string) {
  const row = await invoiceOr404(id);
  if (row.status === 'APPROVED') {
    throw AppError.conflict(
      `Invoice ${row.number} is approved and locked and cannot be deleted. Un-approve it first.`,
    );
  }
  await repo.deleteInvoice(id);
}
