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
  RateTermsInput,
  UpdateFinanceSettingsInput,
  UpdateInvoiceInput,
} from '../../schemas/invoice.schema.js';
import * as repo from './invoices.repository.js';
import { servicesFor } from '../rateCards/rateCards.service.js';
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
import { billed, toShiftLineDto } from './invoices.shifts.dto.js';
import { findActor } from './invoices.shifts.repository.js';
import {
  reapplySources,
  round2 as engineRound2,
  switchSource,
  type ChargedRow,
  type SwitchOptions,
  type SwitchResult,
} from '../quotes/quote.engine.js';

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (d: Prisma.Decimal | number | null) => (d === null ? null : Number(d));
/** A nullable column as a number; also null when a (mocked) row leaves the column out. */
const optNum = (d: Prisma.Decimal | number | null | undefined) => (d == null ? null : Number(d));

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

/**
 * One side's distance and waiting terms as stored on a line. A field is null
 * where the side never said (a line priced before terms were kept, or a side
 * that did not price the job).
 */
type RateTerms = {
  freeKm: number | null;
  ratePerKm: number | null;
  freeWaitMinutes: number | null;
  waitRatePerMinute: number | null;
};

/** A quote priced the job, or one is attached to it: the line has a quote side. */
const isQuotedLine = (l: { priceSource: string; quoteId: string | null }) =>
  l.priceSource === 'QUOTE' || l.quoteId != null;

/**
 * Both sides' terms for the line panel. The card side is null when none of its
 * four is known; the quote side exists on a quoted job only. On a job that is
 * not quoted the card's free minutes are the line's own.
 */
function rateTermsOf(row: repo.InvoiceLineRow): { card: RateTerms | null; quote: RateTerms | null } {
  const quoted = isQuotedLine(row);
  const card: RateTerms = {
    freeKm: optNum(row.cardFreeKm),
    ratePerKm: optNum(row.cardRatePerKm),
    freeWaitMinutes: (quoted ? row.cardFreeWaitMinutes : row.freeWaitMinutes) ?? null,
    waitRatePerMinute: optNum(row.cardWaitRatePerMinute),
  };
  return {
    card: Object.values(card).every((v) => v === null) ? null : card,
    quote: quoted
      ? {
          freeKm: optNum(row.quotedFreeKm),
          ratePerKm: optNum(row.quotedRatePerKm),
          freeWaitMinutes: row.quotedFreeWaitMinutes ?? null,
          waitRatePerMinute: optNum(row.quotedWaitRatePerMinute),
        }
      : null,
  };
}

/**
 * Did the card a line names actually price the job, and if not, why?
 *
 * A line names its customer's card even when that card priced nothing and the
 * Generic card could not either, so `cardChanged` can still notice the card
 * being fixed. The console must not read that as "priced by this card".
 */
type CardPricing = { rateCardPriced: boolean; rateCardProblem: string | null };

const NO_CARD: CardPricing = { rateCardPriced: false, rateCardProblem: null };
const CARD_PRICED: CardPricing = { rateCardPriced: true, rateCardProblem: null };

/** The sentence priceQuotedJob writes into a quoted job's notes when its card priced nothing. */
const NOTES_CARD_MISS = /^No rate card price for this job: (.+)\.$/m;

/**
 * A card's miss as one short sentence naming the card. The rate-card engine
 * says "This card has no rate to Peel on Expedite"; the line says "Apple
 * Express has no rate to Peel on Expedite". A postcode sentence already reads
 * on its own. With no reason recorded, a plain fallback.
 */
function cardProblemText(cardName: string | null | undefined, raw: string | null | undefined): string {
  const name = cardName?.trim() || 'The rate card';
  const text = (raw ?? '').trim().replace(/\.$/, '');
  if (!text) return `${name} has no price for this job`;
  return text.replace(/^This card\b/, name);
}

/**
 * A stored line. Only a job priced from its quote can be stored naming a card
 * that priced nothing: every other job is refused unless a card priced it
 * (refuseUnpriced on add, repriceLine's conflicts), and a quoted line stores the
 * card's total exactly when the card priced it (`cardGrandTotal`, from the quote
 * engine's `cardUsable`; nothing edits it by hand). Card terms and row card
 * amounts are not used: terms can be typed, and a quoted row carries a standard
 * price on the card side when no card priced it. The reason is the one the
 * pricing wrote into the notes.
 */
function cardPricingOfLine(row: repo.InvoiceLineRow): CardPricing {
  const card = row.rateCard ?? null;
  if (row.rateCardId === null || card === null) return NO_CARD;
  if (row.priceSource !== 'QUOTE' || row.cardGrandTotal != null) return CARD_PRICED;
  const noted = row.ratingNotes ? (NOTES_CARD_MISS.exec(row.ratingNotes)?.[1] ?? null) : null;
  return { rateCardPriced: false, rateCardProblem: cardProblemText(card.name, noted) };
}

/** A priced job: the card's terms are set exactly when it matched a rate (termsOf). */
function cardPricingOfJob(p: PricedJob): CardPricing {
  if (p.rateCardId === null) return NO_CARD;
  if (p.cardTerms != null) return CARD_PRICED;
  return {
    rateCardPriced: false,
    rateCardProblem: cardProblemText(p.rateCardName, p.cardProblem ?? (p.ok ? null : p.problem)),
  };
}

/**
 * Dispatch moved the order off Delivered after it was invoiced. The invoice is not
 * changed by that. Tolerates mocked rows that leave the status out.
 */
const movedOffDelivered = (c: { status: string }) => Boolean(c.status) && c.status !== 'DELIVERED';

function mustStillBeDelivered(c: { status: string; orderNo: string }): void {
  if (!movedOffDelivered(c)) return;
  throw new AppError(
    409,
    'JOB_NOT_DELIVERED',
    `${c.orderNo} is no longer Delivered. Its price is kept as invoiced.`,
  );
}

function toLineDto(
  row: repo.InvoiceLineRow,
  invoiceTaxPct: Prisma.Decimal | number,
  w?: repo.WaitWindow,
  ahKey?: string | null,
) {
  const c = row.consignment;
  // Once the order has been moved back its live waits no longer match the total
  // stored below, so the two parts are left blank rather than contradict it.
  const waits = movedOffDelivered(c) ? { pickup: null, delivery: null } : waitsOf(w);
  // Tolerates mocked rows that leave the card out.
  const card = row.rateCard ?? null;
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
    /**
     * The card on the card side: the customer's own, or the Generic card. Also
     * the customer's card when it was tried and priced nothing (nor could the
     * Generic card): `rateCardPriced` false, `rateCardProblem` saying why.
     */
    rateCard: card ? { id: card.id, name: card.name, isGeneric: card.isGeneric } : null,
    ...cardPricingOfLine(row),
    /**
     * The card's prices have changed since this line was priced from it, so a
     * Reprice would give a different answer. False for lines priced before
     * revisions were kept.
     */
    cardChanged:
      row.rateCardId !== null && row.cardRevision != null && card !== null && card.revision !== row.cardRevision,
    /** The free km, rate per km, free minutes and rate per minute each side priced with. */
    rateTerms: rateTermsOf(row),
    levyPct: Number(row.levyPct),
    /** The tax % this line is charged at: typed for it, else the invoice's. */
    taxPct: lineTaxPct(row, invoiceTaxPct),
    distanceKm: num(row.distanceKm),
    // Stored when the line was priced, so they match the waiting charge on it.
    ...waitFields(row.waitMinutes, row.freeWaitMinutes),
    /**
     * Each stop's wait, live: the two parts the combined figure is made of.
     * Null for a job that is no longer Delivered.
     */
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
          /** Display only: the quote's own discount never prices the invoice. */
          discountPct: Number(row.quote.discountPct),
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
    /** Driver shifts billed by the hour, before tax. */
    shiftTotal: Number(row.shiftTotal ?? 0),
    taxTotal: Number(row.taxTotal),
    /** Net of the invoice discount: what the customer pays. */
    grandTotal: Number(row.grandTotal),
    /** Invoice-level discount, % off the total after tax. */
    discountPct: Number(row.discountPct),
    discountAmount: Number(row.discountAmount),
    /** The total after tax before the discount: the sum of the lines. */
    totalBeforeDiscount: round2(Number(row.grandTotal) + Number(row.discountAmount)),
    notes: row.notes,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt,
    consignmentCount: row._count.lines,
    shiftCount: row._count.shiftLines ?? 0,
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
          shiftLines: 'shiftLines' in row ? row.shiftLines.map(toShiftLineDto) : [],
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
export function mustBeOpen(row: { status: string; number: string }) {
  if (row.status !== 'OPEN') {
    throw AppError.conflict(
      row.status === 'APPROVED'
        ? `Invoice ${row.number} is approved and locked. Un-approve it first.`
        : `Invoice ${row.number} is closed. Re-open it to change which jobs are on it.`,
    );
  }
}

export function mustBeEditable(row: { status: string; number: string }) {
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
  // The card's raw reason leaves as `rateCardProblem`, worded for the console.
  const { cardProblem: _cardProblem, ...priced } = p;
  return {
    ...priced,
    /**
     * The card on the card side: the customer's own or the Generic card; null
     * when no card was tried. Also the customer's card when it was tried and
     * priced nothing (nor could the Generic card), so check `rateCardPriced`.
     */
    rateCard:
      p.rateCardId !== null
        ? { id: p.rateCardId, name: p.rateCardName ?? '', isGeneric: p.rateCardIsGeneric === true }
        : null,
    ...cardPricingOfJob(p),
    ...summaryOf(job, w),
    // Last, so the combined minutes and free minutes are the ones it was priced on.
    ...waitFields(p.waitMinutes, p.freeWaitMinutes),
  };
}

function summaryOf(job: repo.InvoiceableRow, w?: repo.WaitWindow) {
  const waits = waitsOf(w);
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
    ...pricedTermsColumns(p),
    priceLines: { create: p.lines.map(priceLineCreate) },
  };
}

/**
 * What a priced job stores about the terms it was priced on: the revision of
 * the card that priced it (so the line can say when that card has changed
 * since) and each side's distance and waiting rates. Written on insert and on
 * every reprice, so a reprice also puts back any terms typed for the line. The
 * free waiting minutes are stored with the line's other wait figures.
 */
function pricedTermsColumns(p: PricedJob) {
  return {
    cardRevision: p.rateCardRevision ?? null,
    cardFreeKm: p.cardTerms?.freeKm ?? null,
    cardRatePerKm: p.cardTerms?.ratePerKm ?? null,
    cardWaitRatePerMinute: p.cardTerms?.waitRatePerMinute ?? null,
    quotedFreeKm: p.quotedTerms?.freeKm ?? null,
    quotedRatePerKm: p.quotedTerms?.ratePerKm ?? null,
    quotedWaitRatePerMinute: p.quotedTerms?.waitRatePerMinute ?? null,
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
  const data = {
    ...rest,
    ...(billTo !== undefined ? billToColumns(billTo) : {}),
  };
  // A new discount moves the headline total: save it and recompute grandTotal
  // and discountAmount in one transaction, so the two never disagree.
  if (input.discountPct !== undefined) await repo.updateInvoiceAndRefreshTotals(id, data);
  else await repo.updateInvoice(id, data);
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
 * A line's carriage and service totals from its rows: the one sum a hand edit
 * and a reprice that keeps added lines both use. The carriage (base, distance,
 * waiting) is what the levy rides on; services and lines added by hand are not
 * levied.
 */
function carriageAndServices(rows: { kind: string; amount: number }[]) {
  const sumOf = (...kinds: string[]) =>
    round2(rows.filter((p) => kinds.includes(p.kind)).reduce((s, p) => s + p.amount, 0));
  return { baseAmount: sumOf('BASE', 'DISTANCE', 'WAITING'), serviceAmount: sumOf('SERVICE', 'MANUAL') };
}

/** Tax on everything above it — carriage, services, added lines and levy — and the line's total. */
function taxOnSubTotal(baseAmount: number, serviceAmount: number, levyAmount: number, taxPct: number) {
  const subTotal = round2(baseAmount + serviceAmount + levyAmount);
  const taxAmount = taxPct > 0 ? round2((subTotal * taxPct) / 100) : 0;
  return { subTotal, taxAmount, grandTotal: round2(subTotal + taxAmount) };
}

/** The Tax row a line's own arithmetic writes, keeping the card's tax beside it. */
function taxRowOf(taxPct: number, subTotal: number, taxAmount: number, cardAmount: number | null) {
  return {
    kind: 'TAX' as const,
    key: 'tax',
    label: 'Tax',
    detail: `${taxPct}% of ${subTotal.toFixed(2)} sub total`,
    amount: taxAmount,
    sortOrder: 950,
    editable: false,
    cardAmount,
    quotedAmount: null,
    cardDetail: null,
    quotedDetail: null,
    source: null,
    reason: null,
    reasonBy: null,
  };
}

/** The price lines an operator added to a job by hand, exactly as stored. */
function manualRowsOf(line: { priceLines: repo.InvoiceLineRow['priceLines'] }) {
  return line.priceLines
    .filter((p) => p.kind === 'MANUAL')
    .map((p) => ({
      kind: 'MANUAL' as const,
      key: p.key,
      label: p.label,
      detail: p.detail,
      amount: Number(p.amount),
      sortOrder: p.sortOrder,
      editable: p.editable ?? true,
      cardAmount: optNum(p.cardAmount),
      quotedAmount: optNum(p.quotedAmount),
      cardDetail: p.cardDetail ?? null,
      quotedDetail: p.quotedDetail ?? null,
      source: sourceOf(p.source ?? null),
      reason: p.reason ?? null,
      reasonBy: p.reasonBy ?? null,
    }));
}

/** The working a hand edit writes on a row it typed; the PDF prints exactly these. */
const HAND_MARKERS = new Set(['edited by hand', 'added by hand']);

/**
 * Whether a job still carries a hand change, judged only from what its line
 * stores: the one rule a hand edit and a reprice share for `edited`.
 *
 * - A price line added by hand (`MANUAL`) remains.
 * - A priced row still carries the marker a hand edit writes ("edited by hand"
 *   over a priced row, "added by hand" for a carriage row the job did not
 *   have) and is charged from neither side. Once typed over, the system's
 *   price for the row is not kept anywhere, so only a reprice (or an admin's
 *   card/quoted switch, which writes the side's working back) clears it.
 * - A tax % typed for the line that is not the invoice's.
 * - A levy % that is none of the priced levy %s the line stores. Only a
 *   quoted job stores them (each side's); with none there is nothing to
 *   compare with, and the caller has to say whether one was typed.
 *
 * Typed distance and waiting terms leave no trace here: they overwrite the
 * very columns a reprice writes. The caller accounts for those too.
 */
function carriesHandChange(
  rows: ReadonlyArray<{ kind: string; detail: string | null; source?: string | null }>,
  rates: { taxPct: number | null; invoiceTaxPct: number; levyPct: number; pricedLevyPcts: Array<number | null> },
): boolean {
  if (rows.some((r) => r.kind === 'MANUAL')) return true;
  const typed = rows.some(
    (r) =>
      r.kind !== 'LEVY' &&
      r.kind !== 'TAX' &&
      (r.source ?? null) === null &&
      r.detail != null &&
      HAND_MARKERS.has(r.detail),
  );
  if (typed) return true;
  if (rates.taxPct !== null && round2(rates.taxPct) !== round2(rates.invoiceTaxPct)) return true;
  const priced = rates.pricedLevyPcts.filter((p): p is number => p !== null);
  return priced.length > 0 && !priced.some((p) => round2(p) === round2(rates.levyPct));
}

/** One price row as stored or about to be, for telling whether a save changed anything. */
type RowLike = {
  kind: string;
  key: string;
  label: string;
  detail: string | null;
  amount: Prisma.Decimal | number;
  sortOrder: number;
  editable: boolean;
  cardAmount?: Prisma.Decimal | number | null;
  quotedAmount?: Prisma.Decimal | number | null;
  cardDetail?: string | null;
  quotedDetail?: string | null;
  source?: string | null;
  reason?: string | null;
  reasonBy?: string | null;
};

/**
 * Whether two row sets carry the same priced and added rows. Levy and tax are
 * left out: they are worked out again on every save (a first save may only
 * reword them), and a change to their rates is caught on its own.
 */
function sameRows(a: readonly RowLike[], b: readonly RowLike[]): boolean {
  const money = (d: Prisma.Decimal | number | null | undefined) => {
    const n = optNum(d);
    return n === null ? null : round2(n);
  };
  const print = (rows: readonly RowLike[]) =>
    rows
      .filter((r) => r.kind !== 'LEVY' && r.kind !== 'TAX')
      .map((r) =>
        JSON.stringify([
          r.kind,
          r.key,
          r.label,
          r.detail ?? null,
          money(r.amount),
          r.sortOrder,
          r.editable ?? null,
          money(r.cardAmount),
          money(r.quotedAmount),
          r.cardDetail ?? null,
          r.quotedDetail ?? null,
          r.source ?? null,
          r.reason ?? null,
          r.reasonBy ?? null,
        ]),
      )
      .sort()
      .join('\n');
  return print(a) === print(b);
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
 *
 * A side's distance and waiting terms may be typed too (`rateTerms`): they are
 * stored, and that side's Distance and Waiting rows are worked out from them.
 * The Distance and Waiting AMOUNTS are never typed: one that differs from the
 * stored amount is a 400.
 */
export async function editLine(id: string, lineId: string, input: EditLineInput) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');
  const terms = input.rateTerms ?? {};
  const quoted = isQuotedLine(line);
  if (terms.quote && !quoted) {
    throw AppError.badRequest('This job has no quote, so it has no quoted terms to change.');
  }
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

  /*
   * Distance and Waiting are worked out from their terms and never typed, the
   * same as the levy and tax amounts. An amount sent for one is accepted only
   * when it is the stored amount (an older console resends the whole group
   * unchanged) and is then ignored; any other is refused before anything is
   * written. A row with no stored amount counts as 0.
   */
  for (const [kind, sent] of [
    ['DISTANCE', input.distanceAmount],
    ['WAITING', input.waitingAmount],
  ] as const) {
    if (sent === undefined) continue;
    const stored = kept.find((p) => p.kind === kind)?.amount ?? 0;
    if (!unchanged(stored, sent)) {
      throw AppError.badRequest(
        'Distance and Waiting are worked out from their terms — change Free km / Price per km or Free waiting / Waiting price per min instead.',
      );
    }
  }

  if (input.baseAmount !== undefined) {
    const amount = input.baseAmount;
    const found = kept.find((p) => p.kind === 'BASE');
    if (found) {
      if (!unchanged(found.amount, amount)) {
        found.amount = amount;
        // The old detail described arithmetic that no longer produced this
        // number, so it would read as a lie. Say who changed it instead.
        found.detail = 'edited by hand';
        // Typed by hand: neither side is charged any more, so it is no longer
        // a quoted price change.
        found.source = null;
      }
    } else {
      kept.push({
        kind: 'BASE',
        key: 'base',
        label: 'Base rate',
        detail: 'added by hand',
        amount,
        sortOrder: kept.length,
        editable: true,
        ...noQuote,
      });
    }
  }

  /*
   * Terms typed for a side work its Distance and Waiting rows out again —
   * where that side sets the row's charged amount. A row with no figure to
   * work from (no distance or no wait recorded) keeps its stored amount.
   */
  const distanceKm = optNum(line.distanceKm);
  const waitMinutes = line.waitMinutes ?? null;
  const fromQuote = line.priceSource === 'QUOTE';
  const sentSides = (['card', 'quote'] as const).filter((s) => terms[s] !== undefined);

  /*
   * A job priced from its quote keeps both sides on each row, and charges each
   * row from one of them (`source`): a side's terms change that side's amount,
   * and the charged amount only when the row is charged from that side. On any
   * other job the card side is the row's own amount. The row keeps its source
   * either way, and its working in the format the PDF reads back.
   */
  const termsData: Prisma.InvoiceLineUpdateInput = {};
  let freeWaitMinutes: number | undefined;

  const applyTerms = (side: 'card' | 'quote', t: RateTermsInput) => {
    const charged = side === 'card' ? 'CARD' : 'QUOTE';
    const chargedHere = (r: { source: 'CARD' | 'QUOTE' | null }) =>
      fromQuote ? r.source === charged : side === 'card';
    const rows = [
      { kind: 'DISTANCE' as const, label: 'Distance', figure: distanceKm, unit: 'km', free: t.freeKm, rate: t.ratePerKm },
      { kind: 'WAITING' as const, label: 'Waiting', figure: waitMinutes, unit: 'min', free: t.freeWaitMinutes, rate: t.waitRatePerMinute },
    ];
    for (const w of rows) {
      if (w.figure === null) continue;
      // Rounded exactly as the card (quoteRateCard) and the quote engine round
      // it, so the same terms always give the same cent they were priced at.
      const amount = engineRound2(Math.max(0, w.figure - w.free) * w.rate);
      const detail = `${w.figure} ${w.unit}, ${w.free} free x ${w.rate}`;
      const found = kept.find((p) => p.kind === w.kind);
      if (found) {
        if (side === 'quote') {
          found.quotedAmount = amount;
          found.quotedDetail = detail;
        } else if (fromQuote || found.cardAmount !== null) {
          found.cardAmount = amount;
          found.cardDetail = detail;
        }
        if (chargedHere(found)) {
          found.amount = amount;
          found.detail = detail;
        }
      } else if (amount !== 0 && (fromQuote ? side === 'quote' : side === 'card')) {
        // No such row yet, and this side is the one the job is charged from.
        kept.push({
          kind: w.kind,
          key: w.kind.toLowerCase(),
          label: w.label,
          detail,
          amount,
          sortOrder: kept.length,
          editable: true,
          ...noQuote,
          ...(fromQuote ? { quotedAmount: amount, quotedDetail: detail, source: 'QUOTE' as const } : {}),
        });
      }
    }

    // The line's free minutes are those of the side its Waiting row is charged
    // from, so the charged minutes it reports agree with that row.
    const waitRow = kept.find((p) => p.kind === 'WAITING');
    if (waitRow ? chargedHere(waitRow) : fromQuote ? side === 'quote' : side === 'card') {
      freeWaitMinutes = t.freeWaitMinutes;
    }

    if (side === 'card') {
      Object.assign(termsData, {
        cardFreeKm: t.freeKm,
        cardRatePerKm: t.ratePerKm,
        cardWaitRatePerMinute: t.waitRatePerMinute,
        // On a job that is not quoted the card's free minutes are the line's own.
        ...(quoted ? { cardFreeWaitMinutes: t.freeWaitMinutes } : {}),
      });
    } else {
      Object.assign(termsData, {
        quotedFreeKm: t.freeKm,
        quotedRatePerKm: t.ratePerKm,
        quotedFreeWaitMinutes: t.freeWaitMinutes,
        quotedWaitRatePerMinute: t.waitRatePerMinute,
      });
    }
  };

  if (terms.card) applyTerms('card', terms.card);
  if (terms.quote) applyTerms('quote', terms.quote);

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
    })) ?? manualRowsOf(line);

  const rebuilt = [...kept, ...manual].sort((a, b) => a.sortOrder - b.sortOrder);

  const { baseAmount, serviceAmount } = carriageAndServices(rebuilt);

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
  const { subTotal, taxAmount, grandTotal } = taxOnSubTotal(baseAmount, serviceAmount, levyAmount, taxPct);
  if (taxAmount !== 0) {
    const oldTax = line.priceLines.find((p) => p.kind === 'TAX');
    rebuilt.push(taxRowOf(taxPct, subTotal, taxAmount, oldTax ? num(oldTax.cardAmount) : null));
  }

  /*
   * `edited`: does the job still carry a hand change once this is saved? A
   * save that changes nothing leaves the flag exactly as it was. Otherwise the
   * saved line is judged by `carriesHandChange`, plus the two hand changes
   * that leave no trace — typed distance/waiting terms, and a levy % typed on
   * a job that stores no priced levy % — which keep the line edited until a
   * reprice: typed in this save, or (an earlier `edited` that nothing stored
   * explains) in an earlier one.
   */
  const invoiceTaxPct = Number(row.taxPct);
  const storedTaxPct = optNum(line.taxPct);
  const pricedLevyPcts = quoted
    ? [optNum(line.cardLevyPct), optNum(line.quotedLevyPct) ?? storedLevyPct]
    : [];
  const storedTerms = rateTermsOf(line);
  const termsTyped = sentSides.some((s) => {
    const was = storedTerms[s];
    const t = terms[s]!;
    return !(
      was !== null &&
      was.freeKm === t.freeKm &&
      was.ratePerKm === t.ratePerKm &&
      was.freeWaitMinutes === t.freeWaitMinutes &&
      was.waitRatePerMinute === t.waitRatePerMinute
    );
  });
  const taxTyped = input.taxPct !== undefined && !unchanged(lineTaxPct(line, row.taxPct), input.taxPct);
  const changed = termsTyped || levyTyped || taxTyped || !sameRows(line.priceLines, rebuilt);
  const tracelessBefore =
    line.edited &&
    !carriesHandChange(line.priceLines, {
      taxPct: storedTaxPct,
      invoiceTaxPct,
      levyPct: storedLevyPct,
      pricedLevyPcts,
    });
  const edited = changed
    ? carriesHandChange(rebuilt, { taxPct: input.taxPct ?? storedTaxPct, invoiceTaxPct, levyPct, pricedLevyPcts }) ||
      termsTyped ||
      (levyTyped && pricedLevyPcts.length === 0) ||
      tracelessBefore
    : line.edited;

  const saved = await repo.replaceLinePrices(
    lineId,
    line.updatedAt,
    {
      // Rates are stored only when typed; a Reprice puts the system's back.
      ...(input.levyPct !== undefined ? { levyPct } : {}),
      ...(input.taxPct !== undefined ? { taxPct: input.taxPct } : {}),
      // Terms are stored only when typed, like the rates; a Reprice puts both sides' back.
      ...termsData,
      ...(freeWaitMinutes !== undefined ? { freeWaitMinutes } : {}),
      baseAmount,
      serviceAmount,
      levyAmount,
      taxAmount,
      grandTotal,
      edited,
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
 * Price lines added by hand are kept as they are (see `repriceCore`).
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
 *
 * Refused for a job that is no longer Delivered: its delivery date and waits
 * may be gone, so a fresh price would be for work that was never finished.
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
  mustStillBeDelivered(line.consignment);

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

  /*
   * Lines an operator added by hand are not the card's or the quote's to put
   * back, so a reprice keeps them exactly as they are and takes them into the
   * totals the way a hand edit does: not levied, taxed with the rest. Only the
   * priced rows are rebuilt; the levy rides on the carriage, so it stands.
   */
  const manual = manualRowsOf(line);
  if (manual.length > 0) {
    const kept: PricedLine[] = [...rows.filter((r) => r.kind !== 'TAX'), ...manual].sort(
      (a, b) => a.sortOrder - b.sortOrder,
    );
    const { baseAmount, serviceAmount } = carriageAndServices(kept);
    // The line's own tax % goes in a reprice, so the invoice's applies.
    const taxPct = Number(row.taxPct);
    const t = taxOnSubTotal(baseAmount, serviceAmount, money.levyAmount, taxPct);
    if (t.taxAmount !== 0) {
      const pricedTax = rows.find((r) => r.kind === 'TAX');
      kept.push(taxRowOf(taxPct, t.subTotal, t.taxAmount, pricedTax?.cardAmount ?? null));
    }
    rows = kept;
    money = { ...money, baseAmount, serviceAmount, taxAmount: t.taxAmount, grandTotal: t.grandTotal };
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
          // The line's new total: the priced one, plus any lines added by hand.
          amount: money.grandTotal,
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
      // Judged as a hand edit judges it: the rates are the system's again and no
      // priced row is typed, so only kept lines added by hand leave it edited.
      edited: carriesHandChange(rows, {
        taxPct: null,
        invoiceTaxPct: Number(row.taxPct),
        levyPct: money.levyPct,
        pricedLevyPcts: [money.levyPct],
      }),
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
      // The card's revision and both sides' terms again: typed terms go too.
      ...pricedTermsColumns(p),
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
  mustStillBeDelivered(line.consignment);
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

/**
 * No card, or no service level: `servicesFor` with an id that names no card or
 * no level lists every active service at its standard price, with no card's
 * price beside it.
 */
const NONE = '';

/**
 * The service charges that could be added to one job, each at the price it
 * would be charged, starting from the card that actually priced the job's card
 * side (`line.rateCardId`), not whatever card is in force for the customer now:
 *
 * - the customer's own card: that card's price for the job's service level,
 *   else the Generic card's, else the service's standard price;
 * - the Generic card, or no card at all: the Generic card's price (the one that
 *   priced it, or the one in force on the delivery day), else standard.
 *
 * A service priced nowhere is left out, and so is the After Hour Charge (the
 * clock adds it, not a tick). With no service level on the job, standard prices
 * only. `onJob` marks the ones the job is already charged for. `rateCard` is
 * that starting card, null when the line has none.
 */
export async function listLineServiceOptions(invoiceId: string, lineId: string) {
  await invoiceOr404(invoiceId);
  const line = await repo.findLine(invoiceId, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');

  const c = line.consignment;
  const levelId = c.serviceLevel?.id ?? null;
  // The card that priced the card side: the customer's own, the Generic one, or none.
  const start = line.rateCardId ? (line.rateCard ?? null) : null;
  const own = start && start.isGeneric !== true ? start : null;
  // The Generic card to fall back on: the one that priced the job, else the one
  // in force on the business day the job was delivered, as pricing reads it.
  const generic = !levelId
    ? null
    : start && start.isGeneric === true
      ? start
      : await repo.findGenericCard(businessToday(c.deliveredAt ?? new Date()));

  const [ownList, genericList, standardList] = await Promise.all([
    own && levelId ? servicesFor(own.id, levelId) : null,
    generic && levelId ? servicesFor(generic.id, levelId) : null,
    servicesFor(NONE, levelId ?? NONE),
  ]);
  /** The prices a card has added for this level, by service. */
  const pricesOf = (list: typeof standardList | null) =>
    new Map(
      (list ?? []).flatMap((s) =>
        s.override?.rate != null ? [[s.id, s.override.rate] as const] : [],
      ),
    );
  const ownPrices = pricesOf(ownList);
  const genericPrices = pricesOf(genericList);
  const charged = new Set(line.priceLines.filter((p) => p.kind === 'SERVICE').map((p) => p.key));

  const services = standardList
    .filter((s) => s.trigger === 'MANUAL')
    .flatMap((s) => {
      const priced: { rate: number; source: 'CARD' | 'GENERIC' | 'STANDARD' } | null =
        ownPrices.has(s.id)
          ? { rate: ownPrices.get(s.id)!, source: 'CARD' }
          : genericPrices.has(s.id)
            ? { rate: genericPrices.get(s.id)!, source: 'GENERIC' }
            : s.defaultRate != null
              ? { rate: s.defaultRate, source: 'STANDARD' }
              : null;
      if (!priced) return [];
      return [{ id: s.id, name: s.name, ...priced, onJob: charged.has(`service:${s.id}`) }];
    });

  return {
    rateCard: start ? { id: start.id, name: start.name, isGeneric: start.isGeneric === true } : null,
    services,
  };
}

/* ----------------------------------------------------------- approval */

export async function approveInvoice(id: string, actorId: string) {
  const row = await invoiceOr404(id);
  if (row.status === 'APPROVED') {
    throw AppError.conflict(`Invoice ${row.number} is already approved.`);
  }
  if (row.lines.length === 0 && row.shiftLines.length === 0) {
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

  if (!(await repo.approveInvoice(id, actorId))) {
    throw AppError.conflict('A driver shift on this invoice has no hourly rate yet. Type it before approving.');
  }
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

export async function deleteInvoice(id: string, actorId: string) {
  const row = await invoiceOr404(id);
  const actor = await findActor(actorId);
  const deleted = await repo.deleteInvoice(id, (l) => ({
    ...actor,
    shiftId: l.shiftId,
    kind: 'UNBILLED',
    reason: `Invoice ${row.number} was deleted`,
    before: billed(row.number, l),
  }));
  if (!deleted) {
    throw AppError.conflict(
      `Invoice ${row.number} is approved and locked and cannot be deleted. Un-approve it first.`,
    );
  }
}
