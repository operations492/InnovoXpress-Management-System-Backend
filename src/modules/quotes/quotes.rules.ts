import { createHash } from 'node:crypto';
import { normalizePostalCode } from '../../utils/postalCode.js';
import { zonedParts } from '../../utils/businessTime.js';
import type { HoursWindows } from '../invoices/pricing.service.js';
import type { DistanceProblem, QuoteCalcDto, QuoteValueField } from './quotes.dto.js';

/*
 * Quotes — the pure rules: precision, labels and display, the canonical keys
 * and hashes that tie a save to the calculation the operator saw, which
 * changes need a reason, and the fixed wording. No I/O; tested on its own.
 */

export const VALUE_FIELDS: QuoteValueField[] = [
  'base',
  'freeKm',
  'ratePerKm',
  'freeWaitMinutes',
  'waitRatePerMinute',
  'levyPct',
];

export const PRECISION: Record<QuoteValueField, number> = {
  base: 2,
  freeKm: 2,
  ratePerKm: 4,
  freeWaitMinutes: 0,
  waitRatePerMinute: 4,
  levyPct: 2,
};

export const VALUE_LABELS: Record<QuoteValueField, string> = {
  base: 'Base price',
  freeKm: 'Free km',
  ratePerKm: 'Price per km',
  freeWaitMinutes: 'Free waiting (min)',
  waitRatePerMinute: 'Waiting price per min',
  levyPct: 'Levy %',
};

export const AFTER_HOURS_KEY = 'afterHours';
export const AFTER_HOURS_LABEL = 'After Hour Charge';
/** The reason key for a discount % on the quote's total (after tax). */
export const DISCOUNT_KEY = 'discount';
export const DISCOUNT_LABEL = 'Discount %';
export const NO_MATCH_PREFIX = 'No matching rate card — ';
export const SERVICE_PREFIX = 'service:';

export function roundTo(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round((n + Number.EPSILON) * f) / f;
}

/** Equal at the field's precision. Two nulls are equal; a null and a number are not. */
export function sameValue(field: QuoteValueField, a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b;
  const dp = PRECISION[field];
  return roundTo(a, dp) === roundTo(b, dp);
}

/** Money at 2dp — the service prices' precision. */
export const sameMoney = (a: number, b: number): boolean => roundTo(a, 2) === roundTo(b, 2);

const plain = (n: number): string => String(Number(n.toFixed(2)));
/** A per-unit rate: 2dp unless more are needed (up to 4). */
const rate = (n: number): string => roundTo(n, 4).toFixed(4).replace(/0{1,2}$/, '');

export function formatValue(field: QuoteValueField | 'service', v: number): string {
  switch (field) {
    case 'base':
    case 'service':
      return `$${v.toFixed(2)}`;
    case 'freeKm':
      return `${plain(v)} km`;
    case 'ratePerKm':
      return `$${rate(v)}/km`;
    case 'freeWaitMinutes':
      return `${Math.round(v)} min`;
    case 'waitRatePerMinute':
      return `$${rate(v)}/min`;
    case 'levyPct':
      return `${plain(v)}%`;
  }
}

/* ------------------------------------------------------- canonical keys */

/**
 * The customer part of the canonical inputs: the client id. A stored quote whose
 * customer was later deleted (quotes.clientId SET NULL) keys as "", so it never
 * matches a live order.
 */
export function clientKey(clientId: string | null): string {
  return clientId ?? '';
}

export interface CanonicalInputs {
  clientKey: string;
  serviceLevelId: string;
  /** Excludes the After Hour service — that is `afterHoursTicked`. */
  serviceIds: string[];
  afterHoursTicked: boolean;
  pickupLat: number;
  pickupLng: number;
  dropLat: number;
  dropLng: number;
  dropPostcode: string;
  /** ISO or null */
  pickupAfter: string | null;
  deliverBefore: string | null;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const ms = (iso: string | null): number | null => (iso ? new Date(iso).getTime() : null);
const uniqueSorted = (ids: string[]): string[] => [...new Set(ids)].sort();

export function inputsKeyOf(i: CanonicalInputs): string {
  return sha256(
    JSON.stringify([
      'in1',
      i.clientKey,
      i.serviceLevelId,
      uniqueSorted(i.serviceIds),
      i.afterHoursTicked,
      r6(i.pickupLat),
      r6(i.pickupLng),
      r6(i.dropLat),
      r6(i.dropLng),
      normalizePostalCode(i.dropPostcode),
      ms(i.pickupAfter),
      ms(i.deliverBefore),
    ]),
  );
}

/** The quote-relevant columns of an order, as read normally or under the row lock. */
export interface OrderCanonicalSource {
  clientId: string;
  serviceLevelId: string | null;
  senderLat: number | null;
  senderLng: number | null;
  receiverLat: number | null;
  receiverLng: number | null;
  receiverPostcode: string | null;
  pickupAfter: Date | null;
  deliverBefore: Date | null;
  serviceIds: string[];
}

/**
 * The order's canonical inputs. A missing pin becomes NaN (serialised as
 * null), so it can never compare equal to a real coordinate of 0.
 */
export function canonicalFromOrder(
  o: OrderCanonicalSource,
  afterHoursServiceId: string | null,
): CanonicalInputs {
  return {
    clientKey: clientKey(o.clientId),
    serviceLevelId: o.serviceLevelId ?? '',
    serviceIds: o.serviceIds.filter((s) => s !== afterHoursServiceId),
    afterHoursTicked: afterHoursServiceId !== null && o.serviceIds.includes(afterHoursServiceId),
    pickupLat: o.senderLat ?? Number.NaN,
    pickupLng: o.senderLng ?? Number.NaN,
    dropLat: o.receiverLat ?? Number.NaN,
    dropLng: o.receiverLng ?? Number.NaN,
    dropPostcode: o.receiverPostcode ?? '',
    pickupAfter: o.pickupAfter ? o.pickupAfter.toISOString() : null,
    deliverBefore: o.deliverBefore ? o.deliverBefore.toISOString() : null,
  };
}

export interface CalcHashParts {
  inputsKey: string;
  afterHoursIncluded: boolean;
  distanceKm: number | null;
  distanceSource: string | null;
  matchStatus: string;
  matchReason: string | null;
  rateCardId: string | null;
  routeRateId: string | null;
  zoneId: string | null;
  /** VALUE_FIELDS order, card values (nulls in NO_MATCH) */
  card: (number | null)[];
  /** VALUE_FIELDS order, final values */
  final: (number | null)[];
  /** [id, cardPrice, cardSource, price] sorted by id */
  services: [string | null, number, string, number][];
  taxPct: number;
  finalTotal: number;
  cardTotal: number | null;
  /** Discount % off the final total. Hashed only when > 0, so a hash without one is unchanged. */
  discountPct?: number | null;
}

export function calcHashOf(p: CalcHashParts): string {
  const parts: unknown[] = [
    'c1',
    p.inputsKey,
    p.afterHoursIncluded,
    p.distanceKm,
    p.distanceSource,
    p.matchStatus,
    p.matchReason,
    p.rateCardId,
    p.routeRateId,
    p.zoneId,
    p.card,
    p.final,
    p.services,
    p.taxPct,
    p.finalTotal,
    p.cardTotal,
  ];
  // Appended last and only when set, so every hash minted before discounts existed still matches.
  const discountPct = p.discountPct ?? 0;
  if (discountPct > 0) parts.push(`d:${discountPct.toFixed(2)}`);
  return sha256(JSON.stringify(parts));
}

/* -------------------------------------------------------------- reasons */

const serviceKey = (id: string | null): string => `${SERVICE_PREFIX}${id ?? ''}`;

/** The discount % off the final total (after tax); the card side never has one. */
const discountOf = (calc: QuoteCalcDto): number => calc.final.discountPct ?? 0;

/**
 * Changes needing a typed reason: MATCHED value fields that differ; any
 * service whose price ≠ cardPrice; 'afterHours' when !lockedOn && suggested
 * !== null && included !== suggested (a charge ticked on the order is the card
 * rule, not the operator's deviation, and the switch is disabled); 'discount'
 * whenever a discount > 0 is given, MATCHED or not (the card never discounts).
 * NO_MATCH carriage values + levy are NOT in it.
 */
export function requiredReasons(calc: QuoteCalcDto): { key: string; label: string }[] {
  const out: { key: string; label: string }[] = [];
  if (calc.match.status === 'MATCHED') {
    for (const f of VALUE_FIELDS) {
      if (calc.values[f].changed) out.push({ key: f, label: VALUE_LABELS[f] });
    }
  }
  for (const s of calc.services) {
    if (!sameMoney(s.price, s.cardPrice)) out.push({ key: serviceKey(s.additionalServiceId), label: s.name });
  }
  const ah = calc.afterHours;
  if (!ah.lockedOn && ah.suggested !== null && ah.included !== ah.suggested) {
    out.push({ key: AFTER_HOURS_KEY, label: AFTER_HOURS_LABEL });
  }
  if (discountOf(calc) > 0) out.push({ key: DISCOUNT_KEY, label: DISCOUNT_LABEL });
  return out;
}

/** The required reasons that are missing or shorter than 3 characters after trimming. */
export function missingReasons(
  required: { key: string; label: string }[],
  reasons: Record<string, string>,
): { key: string; label: string }[] {
  return required.filter((r) => (reasons[r.key] ?? '').trim().length < 3);
}

export interface ChangeRow {
  field: string;
  label: string;
  fromValue: string | null;
  toValue: string;
  reason: string;
  automatic: boolean;
  impact: number | null;
  sortOrder: number;
}

const yesNo = (suggested: boolean | null) => (suggested ? 'Applies' : 'Does not apply');
const inclusion = (included: boolean) => (included ? 'Included' : 'Not included');

/** One typed change row for a required-reason key. */
function typedChange(
  calc: QuoteCalcDto,
  key: string,
  label: string,
  reason: string,
  impact: number | null,
): Omit<ChangeRow, 'sortOrder'> {
  if (key === AFTER_HOURS_KEY) {
    return {
      field: key,
      label,
      fromValue: yesNo(calc.afterHours.suggested),
      toValue: inclusion(calc.afterHours.included),
      reason,
      automatic: false,
      impact,
    };
  }
  if (key.startsWith(SERVICE_PREFIX)) {
    const s = calc.services.find((x) => serviceKey(x.additionalServiceId) === key);
    return {
      field: key,
      label,
      fromValue: s ? formatValue('service', s.cardPrice) : null,
      toValue: formatValue('service', s ? s.price : 0),
      reason,
      automatic: false,
      impact,
    };
  }
  const f = key as QuoteValueField;
  const v = calc.values[f];
  return {
    field: f,
    label,
    fromValue: v.card === null ? null : formatValue(f, v.card),
    toValue: formatValue(f, v.final ?? 0),
    reason,
    automatic: false,
    impact,
  };
}

/**
 * Builds quote_changes rows. MATCHED: one per required reason (typed reason,
 * impact from changeImpacts). NO_MATCH: base, freeKm, ratePerKm,
 * freeWaitMinutes, waitRatePerMinute always + levyPct when > 0, each
 * { fromValue: null, automatic: true, reason: autoReason, impact: null };
 * plus typed rows for services/afterHours. The discount's row is NOT built
 * here: `withDiscountChange` (quotes.calculate.ts) appends it.
 */
export function buildChanges(
  calc: QuoteCalcDto,
  reasons: Record<string, string>,
  impacts: Record<string, number>,
): ChangeRow[] {
  const rows: Omit<ChangeRow, 'sortOrder'>[] = [];
  if (calc.match.status === 'NO_MATCH') {
    const auto = calc.autoReason ?? `${NO_MATCH_PREFIX}${calc.match.message ?? 'no rate card applies'}`;
    for (const f of VALUE_FIELDS) {
      const final = calc.values[f].final ?? 0;
      if (f === 'levyPct' && !(final > 0)) continue;
      rows.push({
        field: f,
        label: VALUE_LABELS[f],
        fromValue: null,
        toValue: formatValue(f, final),
        reason: auto,
        automatic: true,
        impact: null,
      });
    }
  }
  for (const r of requiredReasons(calc)) {
    if (r.key === DISCOUNT_KEY) continue; // withDiscountChange owns this row
    const impact = calc.match.status === 'MATCHED' ? (impacts[r.key] ?? null) : null;
    rows.push(typedChange(calc, r.key, r.label, (reasons[r.key] ?? '').trim(), impact));
  }
  return rows.map((r, i) => ({ ...r, sortOrder: i }));
}

/**
 * Labels that differ between a stored quote and the live order: 'Customer',
 * 'Service level', 'Additional services', 'After Hour Charge' (order ticks it
 * but quote excludes it), 'Pickup address' (pin, 6dp), 'Drop address' (pin,
 * 6dp), 'Drop postcode' (normalized), 'Pickup time', 'Deliver-by time' (only
 * when the stored value is non-null).
 */
/**
 * The order's services as a stored quote can be compared with them. A service
 * retired before the quote was saved was left out of it, so it is not a
 * change; one the quote did price still counts if the order drops it.
 */
export function comparableServiceIds(order: { id: string; active: boolean }[], quoted: string[]): string[] {
  const priced = new Set(quoted);
  return order.filter((s) => s.active || priced.has(s.id)).map((s) => s.id);
}

export function changedSinceQuote(
  stored: CanonicalInputs & { afterHoursIncluded: boolean },
  live: CanonicalInputs,
): string[] {
  const out: string[] = [];
  const samePin = (a: number, b: number) => r6(a) === r6(b);
  if (stored.clientKey !== live.clientKey) out.push('Customer');
  if (stored.serviceLevelId !== live.serviceLevelId) out.push('Service level');
  if (JSON.stringify(uniqueSorted(stored.serviceIds)) !== JSON.stringify(uniqueSorted(live.serviceIds))) {
    out.push('Additional services');
  }
  if (live.afterHoursTicked && !stored.afterHoursIncluded) out.push(AFTER_HOURS_LABEL);
  if (!samePin(stored.pickupLat, live.pickupLat) || !samePin(stored.pickupLng, live.pickupLng)) {
    out.push('Pickup address');
  }
  if (!samePin(stored.dropLat, live.dropLat) || !samePin(stored.dropLng, live.dropLng)) {
    out.push('Drop address');
  }
  if (normalizePostalCode(stored.dropPostcode) !== normalizePostalCode(live.dropPostcode)) {
    out.push('Drop postcode');
  }
  if (stored.pickupAfter !== null && ms(stored.pickupAfter) !== ms(live.pickupAfter)) out.push('Pickup time');
  if (stored.deliverBefore !== null && ms(stored.deliverBefore) !== ms(live.deliverBefore)) {
    out.push('Deliver-by time');
  }
  return out;
}

/* ----------------------------------------------------------------- copy */

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pad2 = (n: number) => String(n).padStart(2, '0');

function rangeText(h: HoursWindows | null): string {
  const weekdays =
    h?.weekdayFrom && h.weekdayTo ? `weekdays ${h.weekdayFrom}–${h.weekdayTo}` : 'no weekday hours';
  const weekends = h?.weekendAllDay
    ? 'all day'
    : h?.weekendFrom && h.weekendTo
      ? `${h.weekendFrom}–${h.weekendTo}`
      : 'none';
  return `${weekdays}, weekends ${weekends}`;
}

export function afterHoursNote(a: {
  inside: boolean;
  trigger: 'Pickup' | 'Deliver-by' | null;
  at: Date | null;
  hours: HoursWindows | null;
  levelExcluded: { level: string; card: string } | null;
}): string {
  if (a.levelExcluded) {
    return `${a.levelExcluded.level} doesn't include the After Hour Charge on ${a.levelExcluded.card}.`;
  }
  const range = rangeText(a.hours);
  if (a.inside && a.at) {
    const p = zonedParts(a.at);
    const when = `${pad2(p.hour)}:${pad2(p.minute)} ${WEEKDAY_SHORT[p.weekday] ?? ''}`;
    return `${a.trigger ?? 'Pickup'} ${when} falls in after hours (${range}).`;
  }
  return `Pickup and deliver-by are inside business hours (after hours: ${range}).`;
}

export function distanceMessage(p: DistanceProblem): string {
  switch (p) {
    case 'UNAVAILABLE':
      return "Google couldn't be reached to measure the distance.";
    case 'BUDGET':
      return "Today's Google distance budget is used up.";
    case 'NO_ROUTE':
      return 'Google found no road route between these pins.';
  }
}

export function waitingTermsText(free: number | null, perMinute: number | null): string {
  if (perMinute === null) return 'Waiting terms need the waiting values.';
  if (perMinute === 0) return 'Waiting is not charged.';
  // rate(): the stored 4dp rate, so the terms match what the invoice charges.
  return `Waiting is not in this total. First ${free ?? 0} min free, then $${rate(perMinute)}/min — charged on the invoice from the actual wait.`;
}
