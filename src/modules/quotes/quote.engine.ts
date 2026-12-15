/**
 * The quote pricing engine — pure.
 *
 * This file imports only the shared, pure discount helper — nothing that does I/O. It is the single formula source for quotes (`priceQuote`,
 * `changeImpacts`) and for invoice lines priced from a quote (`priceQuotedJob`, `switchSource`, `reapplySources`).
 * Hashing and value-field rules live in `quotes.rules.ts`; everything that reads the database lives elsewhere.
 *
 * Parity: for the same card values, distance, waiting, services and tax, `priceQuote` returns the same amounts as
 * the rate-card path (`quoteRateCard` in rateCards.service.ts) — same `round2`, levy on base + distance + waiting,
 * tax on everything above it, total = round2(sum of lines). Labels and details differ on purpose.
 *
 * Discount: a quote may carry a discount % on its TOTAL, taken AFTER tax (`applyDiscount`). It is not a line —
 * `lines`, `subTotal` and `taxAmount` are exactly what they were without it; only `total` drops, and
 * `totalBeforeDiscount` keeps the old figure. The card side is never discounted.
 */

import { applyDiscount } from '../../utils/discount.js';

/** Identical to rateCards.service.ts — the card path's rounding. */
export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export type LineKind = 'BASE' | 'DISTANCE' | 'WAITING' | 'SERVICE' | 'LEVY' | 'TAX' | 'MANUAL';

export interface QuoteValues {
  base: number;
  freeKm: number;
  ratePerKm: number;
  freeWaitMinutes: number;
  waitRatePerMinute: number;
  levyPct: number;
}

/** The value fields, in display order. */
const VALUE_FIELDS = ['base', 'freeKm', 'ratePerKm', 'freeWaitMinutes', 'waitRatePerMinute', 'levyPct'] as const;

export interface EngineService {
  key: string;
  label: string;
  detail: string | null;
  price: number;
}

export interface PriceQuoteInput {
  values: QuoteValues;
  /** km used, already 2dp */
  distanceKm: number;
  /** null = quote (no waiting line, waiting never in total) */
  waitMinutes: number | null;
  /** display order; After Hour row last when included */
  services: EngineService[];
  taxPct: number;
  /** % off the total after tax, 0–100; absent / null / 0 = no discount */
  discountPct?: number | null;
}

export interface EngineLine {
  key: string;
  kind: LineKind;
  label: string;
  detail: string | null;
  amount: number;
}

export interface PriceQuoteResult {
  lines: EngineLine[];
  baseAmount: number;
  distanceAmount: number;
  waitingAmount: number;
  serviceAmount: number;
  levyAmount: number;
  subTotal: number;
  taxAmount: number;
  /** round2(sum of lines), tax included — what `total` was before discounts existed */
  totalBeforeDiscount: number;
  /** the % applied (clamped 0–100), 0 when none */
  discountPct: number;
  /** taken off `totalBeforeDiscount`, 2dp */
  discountAmount: number;
  /** after the discount */
  total: number;
}

/** 32.4 → "32.4", 30 → "30". */
export const fmtNum = (n: number): string => String(Number(n.toFixed(2)));

/** 2.5 → "2.50", 2.125 → "2.1250". */
export const fmtRate = (n: number): string => (round2(n) === n ? n.toFixed(2) : n.toFixed(4));

const sumAmounts = (rows: { amount: number }[]): number => rows.reduce((acc, r) => acc + r.amount, 0);

export function priceQuote(i: PriceQuoteInput): PriceQuoteResult {
  const v = i.values;
  const lines: EngineLine[] = [];

  // 1. Base
  const baseAmount = round2(v.base);
  lines.push({ key: 'base', kind: 'BASE', label: 'Base price', detail: null, amount: baseAmount });

  // 2. Distance
  const billable = Math.max(0, i.distanceKm - v.freeKm);
  const distanceAmount = round2(billable * v.ratePerKm);
  const distanceDetail =
    i.distanceKm <= v.freeKm
      ? `${fmtNum(i.distanceKm)} km, within ${fmtNum(v.freeKm)} free km`
      : `${fmtNum(i.distanceKm)} km − ${fmtNum(v.freeKm)} free × $${fmtRate(v.ratePerKm)}`;
  lines.push({ key: 'distance', kind: 'DISTANCE', label: 'Distance', detail: distanceDetail, amount: distanceAmount });

  // 3. Waiting — only on a real job; a quote never includes waiting in its total.
  let waitingAmount = 0;
  if (i.waitMinutes !== null) {
    waitingAmount = round2(Math.max(0, i.waitMinutes - v.freeWaitMinutes) * v.waitRatePerMinute);
    lines.push({
      key: 'waiting',
      kind: 'WAITING',
      label: 'Waiting',
      detail: `${i.waitMinutes} min − ${v.freeWaitMinutes} free × $${fmtRate(v.waitRatePerMinute)}`,
      amount: waitingAmount,
    });
  }

  // 4. Services, in the order given
  for (const s of i.services) {
    lines.push({ key: s.key, kind: 'SERVICE', label: s.label, detail: s.detail, amount: round2(s.price) });
  }

  // 5. Levy on base + distance + waiting
  let levyAmount = 0;
  if (v.levyPct > 0) {
    const carriage = round2(baseAmount + distanceAmount + waitingAmount);
    levyAmount = round2((carriage * v.levyPct) / 100);
    lines.push({
      key: 'levy',
      kind: 'LEVY',
      label: `Levy ${v.levyPct}%`,
      detail: `${v.levyPct}% of $${carriage.toFixed(2)} (base + distance${i.waitMinutes !== null ? ' + waiting' : ''})`,
      amount: levyAmount,
    });
  }

  // 6. Sub total
  const subTotal = round2(sumAmounts(lines));

  // 7. Tax on everything above it
  let taxAmount = 0;
  if (i.taxPct > 0) {
    taxAmount = round2((subTotal * i.taxPct) / 100);
    lines.push({
      key: 'tax',
      kind: 'TAX',
      label: `Tax ${i.taxPct}%`,
      detail: `${i.taxPct}% of $${subTotal.toFixed(2)}`,
      amount: taxAmount,
    });
  }

  // 8. Totals
  const serviceAmount = round2(sumAmounts(lines.filter((l) => l.kind === 'SERVICE')));
  const total = round2(sumAmounts(lines));

  // 9. Discount — off the total after tax; never a line.
  const d = applyDiscount(total, i.discountPct);

  return {
    lines,
    baseAmount,
    distanceAmount,
    waitingAmount,
    serviceAmount,
    levyAmount,
    subTotal,
    taxAmount,
    totalBeforeDiscount: total,
    discountPct: d.discountPct,
    discountAmount: d.discountAmount,
    total: d.total,
  };
}

// ── Change impacts ───────────────────────────────────────────────────────────

export interface ImpactInput {
  card: QuoteValues;
  final: QuoteValues;
  distanceKm: number;
  taxPct: number;
  /** Non-After-Hour services in the quote, with card and final price. */
  services: { key: string; cardPrice: number; price: number }[];
  /** Present whenever the After Hour service exists. `cardIncluded` = the rate card's own rule
   *  (`lockedOn || suggested === true`, the rule the invoice's card path applies); `included` = the operator's choice. */
  afterHours?: { key: string; cardPrice: number; price: number; cardIncluded: boolean; included: boolean };
}

/** total(with only that one thing at final, everything else at card) − cardTotal, incl. tax, round2.
 *  Keys: value field names, 'service:<id>', and 'afterHours'. */
export function changeImpacts(i: ImpactInput): Record<string, number> {
  type Priced = { key: string; price: number };
  const totalOf = (values: QuoteValues, services: Priced[]): number =>
    priceQuote({
      values,
      distanceKm: i.distanceKm,
      waitMinutes: null,
      services: services.map((s) => ({ key: s.key, label: s.key, detail: null, price: s.price })),
      taxPct: i.taxPct,
    }).total;

  const ah = i.afterHours;
  const nonAh: Priced[] = i.services.map((s) => ({ key: s.key, price: s.cardPrice }));
  const cardServices: Priced[] = ah?.cardIncluded ? [...nonAh, { key: ah.key, price: ah.cardPrice }] : nonAh;
  const cardTotal = totalOf(i.card, cardServices);

  const out: Record<string, number> = {};

  for (const f of VALUE_FIELDS) {
    if (i.final[f] !== i.card[f]) {
      out[f] = round2(totalOf({ ...i.card, [f]: i.final[f] }, cardServices) - cardTotal);
    }
  }

  i.services.forEach((s, idx) => {
    if (s.price === s.cardPrice) return;
    const services = cardServices.map((c, j) => (j === idx ? { key: c.key, price: s.price } : c));
    out[s.key] = round2(totalOf(i.card, services) - cardTotal);
  });

  if (ah) {
    if (ah.included !== ah.cardIncluded) {
      const services = ah.included ? [...nonAh, { key: ah.key, price: ah.cardPrice }] : nonAh;
      out.afterHours = round2(totalOf(i.card, services) - cardTotal);
    }
    if (ah.included && ah.price !== ah.cardPrice) {
      out[ah.key] = round2(
        totalOf(i.card, [...nonAh, { key: ah.key, price: ah.price }]) -
          totalOf(i.card, [...nonAh, { key: ah.key, price: ah.cardPrice }]),
      );
    }
  }

  return out;
}

// ── 3.1 Invoice line from a quote ────────────────────────────────────────────

export interface QuoteForPricing {
  id: string;
  ref: string;
  version: number;
  /** quoted km (fallback only) */
  distanceKm: number;
  /** FINAL values */
  values: QuoteValues;
  services: { additionalServiceId: string | null; name: string; isAfterHours: boolean; price: number }[];
  afterHoursIncluded: boolean;
  changes: { field: string; label: string; reason: string; automatic: boolean }[];
  /** createdByName ?? createdByEmail */
  createdBy: string;
}

/** Today's priceConsignment() result for the job. */
export interface CardSide {
  ok: boolean;
  rateCardId: string | null;
  levyPct: number;
  grandTotal: number;
  lines: { key: string; label: string; detail: string | null; amount: number }[];
}

export interface QuotedJobInput {
  quote: QuoteForPricing;
  card: CardSide;
  /** job billable km (2dp) or null if unknown */
  actualKm: number | null;
  /** actual pickup+delivery combined (null = none recorded → 0) */
  waitMinutes: number | null;
  /** job.services, in order */
  ticked: { id: string; name: string; defaultRate: number | null }[];
  /** the active AFTER_HOURS service, if any */
  afterHoursServiceId: string | null;
  /** the invoice's tax rate */
  taxPct: number;
}

export interface ChargedRow {
  kind: LineKind;
  key: string;
  label: string;
  detail: string | null;
  amount: number;
  sortOrder: number;
  editable: boolean;
  cardAmount: number | null;
  quotedAmount: number | null;
  /** each side's working; a switch copies one into `detail` */
  cardDetail: string | null;
  quotedDetail: string | null;
  /** null = typed by hand, or tax / manual */
  source: 'CARD' | 'QUOTE' | null;
  /** the quote's change reason; shown only while source === 'QUOTE' */
  reason: string | null;
  reasonBy: string | null;
}

export interface QuotedJobResult {
  lines: ChargedRow[];
  distanceKm: number;
  distanceFromQuote: boolean;
  levyPct: number;
  cardLevyPct: number | null;
  quotedLevyPct: number;
  baseAmount: number;
  serviceAmount: number;
  levyAmount: number;
  taxAmount: number;
  grandTotal: number;
  cardGrandTotal: number | null;
  quotedGrandTotal: number;
  warnings: string[];
}

const CARRIAGE_KINDS: LineKind[] = ['BASE', 'DISTANCE', 'WAITING'];
const SERVICE_KINDS: LineKind[] = ['SERVICE', 'MANUAL'];
const SWITCHABLE_KINDS: LineKind[] = ['BASE', 'DISTANCE', 'WAITING', 'SERVICE', 'LEVY'];

const sumKinds = (rows: ChargedRow[], kinds: LineKind[]): number =>
  sumAmounts(rows.filter((r) => kinds.includes(r.kind)));

export function priceQuotedJob(i: QuotedJobInput): QuotedJobResult {
  const { quote, card } = i;
  const cardUsable = card.ok && card.rateCardId !== null;
  const cardLine = (key: string): number | null =>
    cardUsable ? (card.lines.find((l) => l.key === key)?.amount ?? 0) : null;
  const cardDetailOf = (key: string): string | null =>
    cardUsable ? (card.lines.find((l) => l.key === key)?.detail ?? null) : null;

  const q = quote.values;
  const km = i.actualKm ?? quote.distanceKm;
  const distanceFromQuote = i.actualKm === null;
  const warnings: string[] = [];
  if (distanceFromQuote) warnings.push(`Distance was not measured for this job, so the quoted ${km} km was used.`);
  const wm = i.waitMinutes ?? 0;

  // Automatic NO_MATCH reasons are not price changes and never become row reasons.
  const reasonFor = (fields: string[]): string | null => {
    const parts = quote.changes
      .filter((c) => !c.automatic && fields.includes(c.field))
      .map((c) => `${c.label}: ${c.reason}`);
    return parts.length > 0 ? parts.join('; ') : null;
  };

  /** A row charged from the quote: `detail` = `quotedDetail`, `cardDetail` = the card line's unless given. */
  const quotedRow = (
    r: {
      key: string;
      kind: LineKind;
      label: string;
      sortOrder: number;
      editable: boolean;
      quotedAmount: number;
      cardAmount: number | null;
      quotedDetail: string | null;
    },
    fields: string[],
  ): ChargedRow => {
    const reason = reasonFor(fields);
    return {
      kind: r.kind,
      key: r.key,
      label: r.label,
      detail: r.quotedDetail,
      amount: r.quotedAmount,
      sortOrder: r.sortOrder,
      editable: r.editable,
      cardAmount: r.cardAmount,
      quotedAmount: r.quotedAmount,
      cardDetail: cardDetailOf(r.key),
      quotedDetail: r.quotedDetail,
      source: 'QUOTE',
      reason,
      reasonBy: reason ? quote.createdBy : null,
    };
  };

  const rows: ChargedRow[] = [];

  rows.push(
    quotedRow(
      {
        key: 'base',
        kind: 'BASE',
        label: 'Base rate',
        sortOrder: 0,
        editable: true,
        quotedAmount: round2(q.base),
        cardAmount: cardLine('base'),
        quotedDetail: null,
      },
      ['base'],
    ),
  );

  // The distance/waiting formats are the ones invoices.pdf.ts `friendly()` parses — do not change them.
  rows.push(
    quotedRow(
      {
        key: 'distance',
        kind: 'DISTANCE',
        label: 'Distance',
        sortOrder: 1,
        editable: true,
        quotedAmount: round2(Math.max(0, km - q.freeKm) * q.ratePerKm),
        cardAmount: cardLine('distance'),
        quotedDetail: `${km} km, ${q.freeKm} free x ${q.ratePerKm}`,
      },
      ['freeKm', 'ratePerKm'],
    ),
  );

  rows.push(
    quotedRow(
      {
        key: 'waiting',
        kind: 'WAITING',
        label: 'Waiting',
        sortOrder: 2,
        editable: true,
        quotedAmount: round2(Math.max(0, wm - q.freeWaitMinutes) * q.waitRatePerMinute),
        cardAmount: cardLine('waiting'),
        quotedDetail: `${wm} min, ${q.freeWaitMinutes} free x ${q.waitRatePerMinute}`,
      },
      ['freeWaitMinutes', 'waitRatePerMinute'],
    ),
  );

  // The After Hour service: the active one — or, if it was switched off after
  // the quote was saved, the one the quote charged, so a quoted charge is never dropped.
  const quotedAh = quote.services.find(
    (s) => s.isAfterHours || (i.afterHoursServiceId !== null && s.additionalServiceId === i.afterHoursServiceId),
  );
  const ahId =
    i.afterHoursServiceId ?? (quotedAh ? (quotedAh.additionalServiceId ?? 'after-hours') : null);

  // Ticked services (the After Hour service is handled below).
  i.ticked.forEach((s, idx) => {
    if (s.id === ahId) return;
    const key = `service:${s.id}`;
    const inQuote = quote.services.find((qs) => qs.additionalServiceId === s.id);
    if (inQuote) {
      rows.push(
        quotedRow(
          {
            key,
            kind: 'SERVICE',
            label: s.name,
            sortOrder: 10 + idx,
            editable: true,
            quotedAmount: round2(inQuote.price),
            cardAmount: cardLine(key),
            quotedDetail: 'quoted price',
          },
          [key],
        ),
      );
      return;
    }
    // Not in the quote: card / standard price, as today.
    const cardAmount = cardUsable ? (cardLine(key) ?? 0) : round2(s.defaultRate ?? 0);
    const detail = cardUsable ? 'not in quote, rate card price' : 'not in quote, standard price';
    rows.push({
      kind: 'SERVICE',
      key,
      label: s.name,
      detail,
      amount: cardAmount,
      sortOrder: 10 + idx,
      editable: true,
      cardAmount,
      quotedAmount: null,
      cardDetail: detail,
      quotedDetail: null,
      source: 'CARD',
      reason: null,
      reasonBy: null,
    });
  });

  // After Hour: charged iff the quote included it — regardless of what the order ticked.
  // Editable like any service row: whether it applies is the quote's call, but
  // its price may still be corrected on the invoice. (Levy and tax never are.)
  if (ahId !== null) {
    const key = `service:${ahId}`;
    const sortOrder = 10 + i.ticked.length;
    const cardAh = cardUsable ? card.lines.find((l) => l.key === key) : undefined;
    if (quotedAh) {
      rows.push(
        quotedRow(
          {
            key,
            kind: 'SERVICE',
            label: quotedAh.name,
            sortOrder,
            editable: true,
            quotedAmount: round2(quotedAh.price),
            cardAmount: cardLine(key),
            quotedDetail: 'quoted price',
          },
          ['afterHours', key],
        ),
      );
    } else if (cardAh) {
      rows.push(
        quotedRow(
          {
            key,
            kind: 'SERVICE',
            label: cardAh.label,
            sortOrder,
            editable: true,
            quotedAmount: 0,
            cardAmount: cardAh.amount,
            quotedDetail: 'not in quote',
          },
          ['afterHours', key],
        ),
      );
    }
  }

  // Levy: exists if either side has one; charged at the quote's percentage.
  const carriage = round2(sumKinds(rows, CARRIAGE_KINDS));
  let levyAmount = 0;
  if (q.levyPct > 0 || (cardUsable && card.levyPct > 0)) {
    levyAmount = round2((carriage * q.levyPct) / 100);
    const reason = reasonFor(['levyPct']);
    rows.push({
      kind: 'LEVY',
      key: 'levy',
      label: `Levy ${q.levyPct}%`,
      detail: `${q.levyPct}% of ${carriage.toFixed(2)} base price`,
      amount: levyAmount,
      sortOrder: 900,
      editable: false,
      cardAmount: cardLine('levy'),
      quotedAmount: levyAmount,
      cardDetail: null,
      quotedDetail: null,
      source: 'QUOTE',
      reason,
      reasonBy: reason ? quote.createdBy : null,
    });
  }

  const subTotal = round2(sumAmounts(rows.filter((r) => r.kind !== 'TAX')));
  let taxAmount = 0;
  if (i.taxPct > 0) {
    taxAmount = round2((subTotal * i.taxPct) / 100);
    rows.push({
      kind: 'TAX',
      key: 'tax',
      label: 'Tax',
      detail: `${i.taxPct}% of ${subTotal.toFixed(2)} sub total`,
      amount: taxAmount,
      sortOrder: 950,
      editable: false,
      cardAmount: cardLine('tax'),
      quotedAmount: taxAmount,
      cardDetail: null,
      quotedDetail: null,
      source: null,
      reason: null,
      reasonBy: null,
    });
  }

  const grandTotal = round2(subTotal + taxAmount);

  return {
    lines: rows,
    distanceKm: km,
    distanceFromQuote,
    levyPct: q.levyPct,
    cardLevyPct: cardUsable ? card.levyPct : null,
    quotedLevyPct: q.levyPct,
    baseAmount: carriage,
    serviceAmount: round2(sumKinds(rows, SERVICE_KINDS)),
    levyAmount,
    taxAmount,
    grandTotal,
    cardGrandTotal: cardUsable ? card.grandTotal : null,
    quotedGrandTotal: grandTotal,
    warnings,
  };
}

// ── 3.2 Switching one line's source ──────────────────────────────────────────

export interface SwitchOptions {
  /** current = invoice_lines.levyPct */
  cardLevyPct: number | null;
  quotedLevyPct: number;
  currentLevyPct: number;
  cardFreeWaitMinutes: number | null;
  quotedFreeWaitMinutes: number;
  currentFreeWaitMinutes: number;
  taxPct: number;
}

export interface SwitchResult {
  rows: ChargedRow[];
  levyPct: number;
  freeWaitMinutes: number;
  baseAmount: number;
  serviceAmount: number;
  levyAmount: number;
  taxAmount: number;
  grandTotal: number;
}

/** Throws Error('NO_CARD_AMOUNT' | 'NO_QUOTED_AMOUNT' | 'NOT_SWITCHABLE' | 'NO_SUCH_LINE'); the service maps them to HTTP. */
export function switchSource(
  rows: ChargedRow[],
  key: string,
  source: 'CARD' | 'QUOTE',
  o: SwitchOptions,
): SwitchResult {
  // Every field is a primitive, so a copy per row is a deep copy.
  const out: ChargedRow[] = rows.map((r) => ({ ...r }));

  const target = out.find((r) => r.key === key);
  if (!target) throw new Error('NO_SUCH_LINE');
  if (!SWITCHABLE_KINDS.includes(target.kind)) throw new Error('NOT_SWITCHABLE');
  const chosen = source === 'CARD' ? target.cardAmount : target.quotedAmount;
  if (chosen === null) throw new Error(source === 'CARD' ? 'NO_CARD_AMOUNT' : 'NO_QUOTED_AMOUNT');

  if (target.kind !== 'LEVY') {
    target.amount = chosen;
    // Restore the side's own working, so a switched distance/waiting row keeps its `X km, Y free x Z` on the PDF.
    target.detail =
      source === 'CARD' ? (target.cardDetail ?? 'rate card price') : (target.quotedDetail ?? 'quoted price');
  }
  // For LEVY only the source changes; the amount is recomputed below. reason / reasonBy never change.
  target.source = source;

  const levyRow = out.find((r) => r.kind === 'LEVY');
  // A switch never zeroes the stored levy %.
  const pct = levyRow
    ? levyRow.source === 'CARD'
      ? (o.cardLevyPct ?? 0)
      : levyRow.source === 'QUOTE'
        ? o.quotedLevyPct
        : o.currentLevyPct
    : o.currentLevyPct;

  const waitingRow = out.find((r) => r.kind === 'WAITING');
  const freeWaitMinutes =
    waitingRow?.source === 'CARD'
      ? (o.cardFreeWaitMinutes ?? o.currentFreeWaitMinutes)
      : waitingRow?.source === 'QUOTE'
        ? o.quotedFreeWaitMinutes
        : o.currentFreeWaitMinutes;

  const carriage = round2(sumKinds(out, CARRIAGE_KINDS));
  let levy = 0;
  if (levyRow) {
    levy = round2((carriage * pct) / 100);
    levyRow.amount = levy;
    levyRow.label = `Levy ${pct}%`;
    levyRow.detail = `${pct}% of ${carriage.toFixed(2)} base price`;
  }

  const service = round2(sumKinds(out, SERVICE_KINDS));
  const subTotal = round2(carriage + service + levy);
  const tax = o.taxPct > 0 ? round2((subTotal * o.taxPct) / 100) : 0;
  const taxDetail = `${o.taxPct}% of ${subTotal.toFixed(2)} sub total`;
  const taxRow = out.find((r) => r.kind === 'TAX');
  if (taxRow) {
    taxRow.amount = tax;
    taxRow.detail = taxDetail;
  } else if (tax !== 0) {
    out.push({
      kind: 'TAX',
      key: 'tax',
      label: 'Tax',
      detail: taxDetail,
      amount: tax,
      sortOrder: 950,
      editable: false,
      cardAmount: null,
      quotedAmount: null,
      cardDetail: null,
      quotedDetail: null,
      source: null,
      reason: null,
      reasonBy: null,
    });
  }

  return {
    rows: out,
    levyPct: pct,
    freeWaitMinutes,
    baseAmount: carriage,
    serviceAmount: service,
    levyAmount: levy,
    taxAmount: tax,
    grandTotal: round2(subTotal + tax),
  };
}

const sideText = (source: 'CARD' | 'QUOTE' | null, amount: number): string =>
  `${source === 'CARD' ? 'Rate card' : 'Quoted'} $${amount.toFixed(2)}`;

/** Re-applies earlier CARD/QUOTE choices onto freshly priced rows (used by Reprice on a quoted line).
 *  `old` = the line's price lines before reprice. For each old row with source CARD|QUOTE whose key exists in `rows`
 *  with a different source and a switchable kind: switchSource(rows, key, old.source, o); NO_CARD_AMOUNT /
 *  NO_QUOTED_AMOUNT → not re-applied, reported in `lost`. Old rows with source null (hand edits) are ignored: Reprice
 *  exists to throw hand edits away. Returns `result: null` when nothing was re-applied. */
export function reapplySources(
  old: { key: string; label: string; source: 'CARD' | 'QUOTE' | null; amount: number }[],
  rows: ChargedRow[],
  o: SwitchOptions,
): { result: SwitchResult | null; lost: { key: string; label: string; from: string; to: string }[] } {
  let current = rows;
  let result: SwitchResult | null = null;
  const lost: { key: string; label: string; from: string; to: string }[] = [];

  for (const prev of old) {
    const wanted = prev.source;
    if (wanted !== 'CARD' && wanted !== 'QUOTE') continue;
    const fresh = current.find((r) => r.key === prev.key);
    if (!fresh || fresh.source === wanted || !SWITCHABLE_KINDS.includes(fresh.kind)) continue;
    try {
      result = switchSource(current, prev.key, wanted, o);
      current = result.rows;
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code !== 'NO_CARD_AMOUNT' && code !== 'NO_QUOTED_AMOUNT') throw err;
      lost.push({
        key: prev.key,
        label: prev.label,
        from: sideText(wanted, prev.amount),
        to: sideText(fresh.source, fresh.amount),
      });
    }
  }

  return { result, lost };
}
