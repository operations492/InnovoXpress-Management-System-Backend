import { AppError } from '../../utils/httpError.js';
import { businessDate, businessToday, dayOf, dayValue } from '../../utils/businessTime.js';
import { resolveZoneLoose } from '../zones/zones.service.js';
import { servicesFor } from '../rateCards/rateCards.service.js';
import { billableDistanceM, RoutingUnavailableError } from '../routing/routing.google.js';
import { inAfterHours, levelAfterHours, type HoursWindows } from '../invoices/pricing.service.js';
import type { CalculateQuoteInput } from '../../schemas/quote.schema.js';
import {
  changeImpacts,
  priceQuote,
  round2,
  type EngineService,
  type PriceQuoteResult,
  type QuoteValues,
} from './quote.engine.js';
import * as repo from './quotes.repository.js';
import {
  DISCOUNT_KEY,
  NO_MATCH_PREFIX,
  PRECISION,
  SERVICE_PREFIX,
  VALUE_FIELDS,
  VALUE_LABELS,
  afterHoursNote,
  calcHashOf,
  clientKey,
  distanceMessage,
  inputsKeyOf,
  requiredReasons,
  roundTo,
  sameMoney,
  sameValue,
  waitingTermsText,
  type ChangeRow,
} from './quotes.rules.js';
import {
  SOURCE_DETAIL,
  toCalcLineDto,
  type DistanceProblem,
  type QuoteCalcDto,
  type QuoteDistanceDto,
  type QuoteMatchReason,
  type QuoteServiceDto,
  type QuoteTotalsDto,
  type QuoteValueDto,
  type QuoteValueField,
  type ServiceCardSource,
} from './quotes.dto.js';

/*
 * calculateQuote — works out a quote from the customer's rate card, or from
 * the Generic card when theirs cannot price the job. Never
 * writes; Google Routes is the only external call. The same function prices
 * the operator's screen and re-prices the save, so a save can prove (by
 * calcHash) that it stores exactly what the operator was shown.
 */

/* ------------------------------------------------------------ card match */

export type MatchReason = QuoteMatchReason;

export interface CardMatch {
  status: 'MATCHED' | 'NO_MATCH';
  reason: MatchReason | null;
  message: string | null;
  /** businessDate(on) */
  pricedOn: string;
  /** the card considered */
  card: {
    id: string;
    name: string;
    levyPct: number;
    currency: string;
    /** null while the card has no zone list — it can price nothing yet */
    zoneListId: string | null;
    zoneListName: string | null;
    validFrom: Date;
    validTo: Date;
    active: boolean;
    inForce: boolean;
    /** the Generic fallback card (it has no customers of its own) */
    isGeneric: boolean;
  } | null;
  zone: { id: string; name: string; matched: string; via: 'FULL' | 'FSA' } | null;
  rate: {
    id: string;
    baseRate: number;
    freeKm: number;
    ratePerKm: number;
    freeWaitMinutes: number;
    waitRatePerMinute: number;
  } | null;
}

const num = (d: { toString(): string } | number): number => Number(d.toString());

function cardOf(row: repo.CardForQuote, inForce: boolean): NonNullable<CardMatch['card']> {
  return {
    id: row.id,
    name: row.name,
    levyPct: num(row.levyPct),
    currency: row.currency,
    zoneListId: row.zoneListId,
    zoneListName: row.zoneList?.name ?? null,
    validFrom: row.validFrom,
    validTo: row.validTo,
    active: row.active,
    inForce,
    isGeneric: row.isGeneric === true,
  };
}

const noMatchOf = (
  pricedOn: string,
  reason: MatchReason,
  message: string,
  card: CardMatch['card'] = null,
  zone: CardMatch['zone'] = null,
): CardMatch => ({ status: 'NO_MATCH', reason, message, pricedOn, card, zone, rate: null });

/**
 * The reasons the Generic card is tried for: the customer's own card cannot
 * price this job. INVALID_POSTCODE is not one — the postcode text itself is
 * wrong, and no other card can fix that.
 */
const GENERIC_FALLBACK: ReadonlySet<MatchReason> = new Set<MatchReason>([
  'NO_CARD',
  'CARD_NOT_IN_FORCE',
  'POSTCODE_NOT_IN_ZONE',
  'NO_RATE_FOR_LEVEL',
]);

/**
 * Card match: the customer's card in force on the business day of `on` → the
 * zone of the drop postcode → the active route rate for the level and zone.
 *
 * When the customer has no card in force, or theirs has no zone list, does
 * not cover the drop postcode, or has no price for the level, the Generic
 * card is tried with exactly the same matching. A Generic match prices the
 * job as an ordinary card (its id, name, levy, services, after hours); when
 * Generic misses too — or is switched off, out of date or missing — the
 * customer's own NO_MATCH is returned unchanged.
 */
export async function resolveCardMatch(a: {
  client: { id: string; name: string };
  level: { id: string; name: string };
  dropPostcode: string;
  on: Date;
}): Promise<CardMatch> {
  const day = businessToday(a.on);
  const pricedOn = businessDate(a.on);
  const target = { level: a.level, dropPostcode: a.dropPostcode, pricedOn };

  const own = await matchCustomerCard(a.client, day, target);
  if (own.status === 'MATCHED' || own.reason === null || !GENERIC_FALLBACK.has(own.reason)) return own;
  // Missing data (no postcode, no level) is not something another card can answer.
  if (!a.dropPostcode.trim() || !a.level.id) return own;

  const genericRow = await repo.findGenericCardInForce(day);
  if (!genericRow) return own;
  const generic = await matchOnCard(cardOf(genericRow, true), target);
  return generic.status === 'MATCHED' ? generic : own;
}

type MatchTarget = { level: { id: string; name: string }; dropPostcode: string; pricedOn: string };

/** The customer's own card in force on `day`, matched — or why it cannot be. */
async function matchCustomerCard(
  client: { id: string; name: string },
  day: Date,
  t: MatchTarget,
): Promise<CardMatch> {
  const inForce = await repo.findCardInForce(client.id, day);
  if (!inForce) {
    const latest = await repo.findLatestCard(client.id, day);
    if (!latest) return noMatchOf(t.pricedOn, 'NO_CARD', `${NO_MATCH_PREFIX}${client.name} has no rate card`);
    return noMatchOf(
      t.pricedOn,
      'CARD_NOT_IN_FORCE',
      `${NO_MATCH_PREFIX}${latest.name} is not in force on ${t.pricedOn} (it covers ${dayOf(latest.validFrom)} to ${dayOf(latest.validTo)}${latest.active ? '' : ' and is switched off'})`,
      cardOf(latest, false),
    );
  }
  return matchOnCard(cardOf(inForce, true), t);
}

/**
 * One card in force → the zone of the drop postcode → the active route rate
 * for the level and zone. The customer's card and the Generic fallback both
 * go through here, so the two can never match by different rules.
 */
async function matchOnCard(card: NonNullable<CardMatch['card']>, t: MatchTarget): Promise<CardMatch> {
  if (card.zoneListId === null) {
    return noMatchOf(t.pricedOn, 'POSTCODE_NOT_IN_ZONE', `${NO_MATCH_PREFIX}${card.name} has no zone list`, card);
  }
  const z = await resolveZoneLoose(card.zoneListId, t.dropPostcode);
  if (!z.ok) {
    return z.reason === 'INVALID_POSTAL_CODE'
      ? noMatchOf(
          t.pricedOn,
          'INVALID_POSTCODE',
          `${NO_MATCH_PREFIX}drop postcode "${t.dropPostcode}" is not a Canadian postcode`,
          card,
        )
      : noMatchOf(
          t.pricedOn,
          'POSTCODE_NOT_IN_ZONE',
          `${NO_MATCH_PREFIX}postcode ${t.dropPostcode} is not in the "${card.zoneListName}" zone list`,
          card,
        );
  }
  const zone = { id: z.zoneId, name: z.zoneName, matched: z.matched, via: z.via };

  const rate = await repo.findRouteRate(card.id, t.level.id, z.zoneId);
  if (!rate || !rate.active) {
    return noMatchOf(
      t.pricedOn,
      'NO_RATE_FOR_LEVEL',
      `${NO_MATCH_PREFIX}${card.name} has no ${t.level.name} price for zone ${z.zoneName}`,
      card,
      zone,
    );
  }

  return {
    status: 'MATCHED',
    reason: null,
    message: null,
    pricedOn: t.pricedOn,
    card,
    zone,
    rate: {
      id: rate.id,
      baseRate: num(rate.baseRate),
      freeKm: num(rate.freeKm),
      ratePerKm: num(rate.ratePerKm),
      freeWaitMinutes: rate.freeWaitMinutes,
      waitRatePerMinute: num(rate.waitRatePerMinute),
    },
  };
}

/* -------------------------------------------------------------- distance */

const NEGATIVE_TTL_MS = 60_000;
/** Pin pair → the problem Google had with it, so a failing pair is not retried for 60 s. */
const negativeCache = new Map<string, { problem: DistanceProblem; until: number }>();

/** Test hook: forget remembered failures. */
export function clearDistanceCache(): void {
  negativeCache.clear();
}

type Pin = { lat: number; lng: number };
const pinKey = (p: Pin) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;

export async function measureDistance(
  pickup: Pin,
  drop: Pin,
  typedKm: number | null,
  warnings: string[],
): Promise<QuoteDistanceDto> {
  const from = pinKey(pickup);
  const to = pinKey(drop);
  if (from === to) {
    return { km: 0, metres: 0, source: 'GOOGLE', problem: null, message: 'Pickup and drop are the same point.' };
  }

  const key = `${from}|${to}`;
  let problem: DistanceProblem;
  const remembered = negativeCache.get(key);
  if (remembered && remembered.until > Date.now()) {
    problem = remembered.problem;
  } else {
    try {
      const m = await billableDistanceM({ lat: pickup.lat, lng: pickup.lng }, { lat: drop.lat, lng: drop.lng });
      if (m !== null) {
        negativeCache.delete(key);
        const km = Math.round(m / 10) / 100;
        if (typedKm !== null) warnings.push(`Google measured ${km} km, so the typed distance was not used.`);
        return { km, metres: Math.round(m), source: 'GOOGLE', problem: null, message: null };
      }
      problem = 'NO_ROUTE';
    } catch (err) {
      if (!(err instanceof RoutingUnavailableError)) throw err;
      problem = /budget/i.test(err.message) ? 'BUDGET' : 'UNAVAILABLE';
    }
    negativeCache.set(key, { problem, until: Date.now() + NEGATIVE_TTL_MS });
  }

  if (typedKm !== null) {
    return { km: round2(typedKm), metres: null, source: 'TYPED', problem, message: distanceMessage(problem) };
  }
  return {
    km: null,
    metres: null,
    source: null,
    problem,
    message: `${distanceMessage(problem)} Type the driving distance in km.`,
  };
}

/* ------------------------------------------------------------- calculate */

type PricedService = QuoteServiceDto & { additionalServiceId: string };

/** Every quotes column the calculation decides (the service adds identity, lineage and author). */
export type QuoteSaveHeader = Omit<
  repo.QuoteHeader,
  'fromQuickQuote' | 'sourceQuoteId' | 'createdById' | 'createdByName' | 'createdByEmail' | 'invoiceLines'
>;

export interface QuoteSaveData {
  header: QuoteSaveHeader;
  services: repo.QuoteServiceWrite[];
  impacts: Record<string, number>;
}

export interface QuoteCalcResult {
  dto: QuoteCalcDto;
  save: QuoteSaveData;
}

/** The final side: `total` is the engine's discounted total. */
const toTotals = (r: PriceQuoteResult): QuoteTotalsDto => ({
  lines: r.lines.map(toCalcLineDto),
  subTotal: r.subTotal,
  taxAmount: r.taxAmount,
  totalBeforeDiscount: r.totalBeforeDiscount,
  discountPct: r.discountPct,
  discountAmount: r.discountAmount,
  total: r.total,
});

/** The card side is never discounted. */
const toCardTotals = (r: PriceQuoteResult): QuoteTotalsDto => ({
  lines: r.lines.map(toCalcLineDto),
  subTotal: r.subTotal,
  taxAmount: r.taxAmount,
  totalBeforeDiscount: r.total,
  discountPct: 0,
  discountAmount: 0,
  total: r.total,
});

/** Label for the discount's reason and change row (its key is DISCOUNT_KEY). */
export const DISCOUNT_LABEL = 'Discount %';

/**
 * Appends the discount's change row to `buildChanges`' list when the quote
 * carries one: from 0 to the percentage, with the operator's reason, and an
 * impact of the money it takes off the total (negative, like any change that
 * makes the job cheaper). A no-op without a discount, or if the row is
 * already there.
 */
export function withDiscountChange(
  changes: ChangeRow[],
  calc: QuoteCalcDto,
  reasons: Record<string, string>,
): ChangeRow[] {
  const { discountPct, discountAmount } = calc.final;
  if (!(discountPct > 0) || changes.some((c) => c.field === 'discountPct')) return changes;
  return [
    ...changes,
    {
      field: 'discountPct',
      label: DISCOUNT_LABEL,
      fromValue: '0',
      toValue: String(discountPct),
      reason: (reasons[DISCOUNT_KEY] ?? '').trim(),
      automatic: false,
      impact: discountAmount === 0 ? 0 : -discountAmount,
      sortOrder: changes.length,
    },
  ];
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export async function calculateQuote(input: CalculateQuoteInput): Promise<QuoteCalcResult> {
  const warnings: string[] = [];

  // 1. Client — always a real, existing, active customer. There is no walk-in.
  const clientRow = await repo.findClientForQuote(input.clientId);
  if (!clientRow) {
    throw AppError.badRequest('Unknown customer — pick one from the list, or add a new one');
  }
  if (!clientRow.active) {
    throw AppError.badRequest(`Customer "${clientRow.name}" is inactive — pick an active customer`);
  }
  const client = {
    id: clientRow.id,
    name: clientRow.name,
    code: clientRow.code,
    taxExempt: clientRow.taxExempt,
  };

  // 2. Level
  const level = await repo.findServiceLevel(input.serviceLevelId);
  if (!level) throw AppError.badRequest('That service level does not exist');
  if (!level.active) warnings.push(`${level.name} is a retired service level.`);

  // 3. Services
  const ids = [...new Set(input.additionalServiceIds)];
  const ah = await repo.findAfterHoursService();
  const afterHoursTicked = !!ah && ids.includes(ah.id);
  const other = ids.filter((x) => x !== ah?.id);
  const rows = await repo.findServicesByIds([...other, ...(ah ? [ah.id] : [])]);
  const kept: { id: string; name: string; defaultRate: number | null }[] = [];
  for (const id of other) {
    const row = rows.find((r) => r.id === id);
    if (!row || !row.active) {
      warnings.push(`"${row?.name ?? 'A service'}" is no longer offered and was left out.`);
      continue;
    }
    kept.push({ id: row.id, name: row.name, defaultRate: row.defaultRate === null ? null : num(row.defaultRate) });
  }

  if (!ah && input.afterHours === true) throw AppError.badRequest('There is no After Hour Charge set up');

  // 4. Day
  const on = input.deliverBefore ? new Date(input.deliverBefore) : new Date();

  // 5. Match
  const match = await resolveCardMatch({
    client: { id: clientRow.id, name: clientRow.name },
    level: { id: level.id, name: level.name },
    dropPostcode: input.drop.postcode,
    on,
  });
  const matched = match.status === 'MATCHED';

  // 6. Distance
  const distance = await measureDistance(input.pickup, input.drop, input.typedKm, warnings);

  // 7. Service prices
  const avail = matched && match.card ? await servicesFor(match.card.id, level.id) : null;
  const overrideOf = new Map(input.serviceOverrides.map((o) => [o.additionalServiceId, o.price]));
  const price = (s: { id: string; name: string; defaultRate: number | null }, isAfterHours: boolean): PricedService => {
    let cardPrice: number;
    let cardSource: ServiceCardSource;
    if (avail) {
      const a = avail.find((x) => x.id === s.id);
      cardPrice = round2(a?.effective.rate ?? 0);
      cardSource = a?.override && a.override.rate !== null ? 'CARD' : s.defaultRate !== null ? 'STANDARD' : 'NONE';
    } else {
      cardPrice = round2(s.defaultRate ?? 0);
      cardSource = s.defaultRate !== null ? 'STANDARD' : 'NONE';
    }
    const finalPrice = roundTo(overrideOf.get(s.id) ?? cardPrice, 2);
    return {
      additionalServiceId: s.id,
      name: s.name,
      isAfterHours,
      cardPrice,
      cardSource,
      price: finalPrice,
      changed: !sameMoney(finalPrice, cardPrice),
    };
  };
  const noPriceWarning = (s: PricedService) =>
    warnings.push(`"${s.name}" has no price on the rate card or in the catalogue.`);
  const priced = kept.map((s) => price(s, false));
  for (const s of priced) if (s.cardSource === 'NONE') noPriceWarning(s);

  // 8. After hours
  const pa = input.pickupAfter;
  const db = input.deliverBefore;
  let ahPriced: PricedService | null = null;
  let suggested: boolean | null = null;
  let included = false;
  let inside: boolean | null = null;
  let note: string | null = null;
  let needsTimes = false;
  let cardIncluded = false;
  if (ah) {
    const std: HoursWindows = {
      weekdayFrom: ah.weekdayFrom,
      weekdayTo: ah.weekdayTo,
      weekendFrom: ah.weekendFrom,
      weekendTo: ah.weekendTo,
      weekendAllDay: ah.weekendAllDay,
    };
    let hours: HoursWindows | null;
    let levelExcluded = false;
    if (match.card?.inForce) {
      const own = await repo.findLevelAfterHours(match.card.id, level.id);
      levelExcluded = own === null;
      hours = own ? levelAfterHours(std, own) : null;
    } else {
      hours = levelAfterHours(std, null);
    }
    const hasTimes = !!(pa || db);
    const paInside = !!hours && inAfterHours(pa, hours);
    const dbInside = !!hours && inAfterHours(db, hours);
    const isInside = paInside || dbInside;
    suggested = hasTimes ? !levelExcluded && isInside : null;
    included = afterHoursTicked ? true : (input.afterHours ?? suggested ?? false);
    needsTimes = included && !(pa && db);
    cardIncluded = afterHoursTicked || suggested === true;
    inside = hasTimes ? isInside : null;
    if (levelExcluded && match.card) {
      note = afterHoursNote({
        inside: false,
        trigger: null,
        at: null,
        hours,
        levelExcluded: { level: level.name, card: match.card.name },
      });
    } else if (hasTimes) {
      const trigger = paInside ? 'Pickup' : dbInside ? 'Deliver-by' : null;
      note = afterHoursNote({
        inside: isInside,
        trigger,
        at: paInside ? pa : dbInside ? db : null,
        hours,
        levelExcluded: null,
      });
    }
    ahPriced = price(
      { id: ah.id, name: ah.name, defaultRate: ah.defaultRate === null ? null : num(ah.defaultRate) },
      true,
    );
    if (included && ahPriced.cardSource === 'NONE') noPriceWarning(ahPriced);
  }
  const lockedOn = afterHoursTicked;

  // 9. Values
  const cardValues: QuoteValues | null =
    matched && match.rate && match.card
      ? {
          base: match.rate.baseRate,
          freeKm: match.rate.freeKm,
          ratePerKm: match.rate.ratePerKm,
          freeWaitMinutes: match.rate.freeWaitMinutes,
          waitRatePerMinute: match.rate.waitRatePerMinute,
          levyPct: match.card.levyPct,
        }
      : null;
  const overrides = input.overrides as Partial<Record<QuoteValueField, number>>;
  const finalValues = {} as Record<QuoteValueField, number | null>;
  for (const f of VALUE_FIELDS) {
    const o = overrides[f];
    if (cardValues) finalValues[f] = roundTo(o ?? cardValues[f], PRECISION[f]);
    else if (f === 'levyPct') finalValues[f] = roundTo(o ?? 0, PRECISION[f]);
    else finalValues[f] = o === undefined ? null : roundTo(o, PRECISION[f]);
  }
  const values = {} as Record<QuoteValueField, QuoteValueDto>;
  for (const f of VALUE_FIELDS) {
    const card = cardValues ? cardValues[f] : null;
    values[f] = { card, final: finalValues[f], changed: card === null ? false : !sameValue(f, card, finalValues[f]) };
  }

  // 10. Tax and currency
  const taxPct = client.taxExempt ? 0 : await repo.getTaxPct();
  const currency = matched && match.card ? match.card.currency : 'CAD';

  // 11. Engine
  const km = distance.km ?? 0;
  const finalEngine = (s: PricedService): EngineService => ({
    key: SERVICE_PREFIX + s.additionalServiceId,
    label: s.name,
    detail: s.changed ? 'quoted price' : SOURCE_DETAIL[s.cardSource],
    price: s.price,
  });
  const cardEngine = (s: PricedService): EngineService => ({
    key: SERVICE_PREFIX + s.additionalServiceId,
    label: s.name,
    detail: SOURCE_DETAIL[s.cardSource],
    price: s.cardPrice,
  });
  const services = [...priced.map(finalEngine), ...(ahPriced && included ? [finalEngine(ahPriced)] : [])];
  const cardServices = [...priced.map(cardEngine), ...(ahPriced && cardIncluded ? [cardEngine(ahPriced)] : [])];
  const finalZeroed = Object.fromEntries(VALUE_FIELDS.map((f) => [f, finalValues[f] ?? 0])) as unknown as QuoteValues;
  // The discount comes off the final side only; the card side is never discounted.
  const finalRes = priceQuote({
    values: finalZeroed,
    distanceKm: km,
    waitMinutes: null,
    services,
    taxPct,
    discountPct: input.discountPct,
  });
  const cardRes = cardValues
    ? priceQuote({ values: cardValues, distanceKm: km, waitMinutes: null, services: cardServices, taxPct })
    : null;

  // 12. Automatic reason (NO_MATCH)
  const autoReason = matched ? null : match.message;

  // 13. Impacts
  const impacts =
    cardValues
      ? changeImpacts({
          card: cardValues,
          final: finalZeroed,
          distanceKm: km,
          taxPct,
          services: priced.map((s) => ({ key: SERVICE_PREFIX + s.additionalServiceId, cardPrice: s.cardPrice, price: s.price })),
          afterHours: ahPriced
            ? {
                key: SERVICE_PREFIX + ahPriced.additionalServiceId,
                cardPrice: ahPriced.cardPrice,
                price: ahPriced.price,
                cardIncluded,
                included,
              }
            : undefined,
        })
      : {};

  // 14. Blockers
  const blockers: string[] = [];
  if (distance.km === null && distance.problem) {
    blockers.push(`Type the driving distance in km — ${distanceMessage(distance.problem)}`);
  }
  if (!matched) {
    const missing = VALUE_FIELDS.filter((f) => f !== 'levyPct' && finalValues[f] === null).map((f) => VALUE_LABELS[f]);
    if (missing.length) blockers.push(`Enter: ${missing.join(', ')}`);
  }
  if (needsTimes) blockers.push('Enter the pickup-after and deliver-by times — the After Hour Charge needs them.');

  // 15. Keys
  const quoteServices = [...priced, ...(ahPriced && included ? [ahPriced] : [])];
  const inputsKey = inputsKeyOf({
    clientKey: clientKey(client.id),
    serviceLevelId: level.id,
    serviceIds: other,
    afterHoursTicked,
    pickupLat: input.pickup.lat,
    pickupLng: input.pickup.lng,
    dropLat: input.drop.lat,
    dropLng: input.drop.lng,
    dropPostcode: input.drop.postcode,
    pickupAfter: iso(pa),
    deliverBefore: iso(db),
  });
  const calcHash = calcHashOf({
    inputsKey,
    afterHoursIncluded: included,
    distanceKm: distance.km,
    distanceSource: distance.source,
    matchStatus: match.status,
    matchReason: match.reason,
    rateCardId: match.card?.id ?? null,
    routeRateId: match.rate?.id ?? null,
    zoneId: match.zone?.id ?? null,
    card: VALUE_FIELDS.map((f) => (cardValues ? cardValues[f] : null)),
    final: VALUE_FIELDS.map((f) => finalValues[f]),
    services: quoteServices
      .map((s): [string | null, number, string, number] => [s.additionalServiceId, s.cardPrice, s.cardSource, s.price])
      .sort((x, y) => ((x[0] ?? '') < (y[0] ?? '') ? -1 : (x[0] ?? '') > (y[0] ?? '') ? 1 : 0)),
    taxPct,
    finalTotal: finalRes.total,
    cardTotal: cardRes ? cardRes.total : null,
    discountPct: finalRes.discountPct,
  });

  // 16. Waiting terms
  const waitingTerms = {
    freeMinutes: finalValues.freeWaitMinutes,
    ratePerMinute: finalValues.waitRatePerMinute,
    text: waitingTermsText(finalValues.freeWaitMinutes, finalValues.waitRatePerMinute),
  };

  const dto: QuoteCalcDto = {
    inputsKey,
    calcHash,
    client,
    serviceLevel: { id: level.id, name: level.name },
    match: {
      status: match.status,
      reasonCode: match.reason,
      message: match.message,
      pricedOn: match.pricedOn,
      card: match.card ? { id: match.card.id, name: match.card.name } : null,
      zone: match.zone
        ? { id: match.zone.id, name: match.zone.name, matched: match.zone.matched, via: match.zone.via }
        : null,
      zoneListName: match.card?.zoneListName ?? null,
      routeRateId: match.rate?.id ?? null,
    },
    distance,
    afterHours: {
      available: !!ah,
      serviceId: ah?.id ?? null,
      name: ah?.name ?? null,
      suggested,
      included,
      lockedOn,
      inside,
      note,
      needsTimes,
    },
    values,
    services: quoteServices.map((s) => ({ ...s })),
    autoReason,
    needsReason: [],
    taxPct,
    currency,
    card: cardRes ? toCardTotals(cardRes) : null,
    final: toTotals(finalRes),
    waitingTerms,
    blockers,
    complete: blockers.length === 0,
    warnings,
  };
  dto.needsReason = requiredReasons(dto);
  if (finalRes.discountPct > 0 && !dto.needsReason.some((r) => r.key === DISCOUNT_KEY)) {
    dto.needsReason.push({ key: DISCOUNT_KEY, label: DISCOUNT_LABEL });
  }

  const header: QuoteSaveHeader = {
    clientId: client.id,
    clientName: client.name,
    clientCode: client.code,
    taxExempt: client.taxExempt,
    serviceLevelId: level.id,
    serviceLevelName: level.name,
    pickupLine1: input.pickup.line1,
    pickupCity: input.pickup.city,
    pickupProvince: input.pickup.province,
    pickupPostcode: input.pickup.postcode,
    pickupLat: input.pickup.lat,
    pickupLng: input.pickup.lng,
    dropLine1: input.drop.line1,
    dropCity: input.drop.city,
    dropProvince: input.drop.province,
    dropPostcode: input.drop.postcode,
    dropLat: input.drop.lat,
    dropLng: input.drop.lng,
    pickupAfter: pa,
    deliverBefore: db,
    distanceKm: km,
    distanceM: distance.metres,
    distanceSource: distance.source ?? 'TYPED',
    distanceNote: distance.message,
    match: match.status,
    matchReason: match.reason,
    matchMessage: match.message,
    pricedOn: dayValue(match.pricedOn),
    rateCardId: match.card?.id ?? null,
    rateCardName: match.card?.name ?? null,
    zoneListName: match.card?.zoneListName ?? null,
    zoneId: match.zone?.id ?? null,
    zoneName: match.zone?.name ?? null,
    zoneMatched: match.zone?.matched ?? null,
    zoneVia: match.zone?.via ?? null,
    routeRateId: match.rate?.id ?? null,
    cardBase: cardValues?.base ?? null,
    cardFreeKm: cardValues?.freeKm ?? null,
    cardRatePerKm: cardValues?.ratePerKm ?? null,
    cardFreeWaitMinutes: cardValues?.freeWaitMinutes ?? null,
    cardWaitRatePerMinute: cardValues?.waitRatePerMinute ?? null,
    cardLevyPct: cardValues?.levyPct ?? null,
    base: finalZeroed.base,
    freeKm: finalZeroed.freeKm,
    ratePerKm: finalZeroed.ratePerKm,
    freeWaitMinutes: finalZeroed.freeWaitMinutes,
    waitRatePerMinute: finalZeroed.waitRatePerMinute,
    levyPct: finalZeroed.levyPct,
    afterHoursSuggested: suggested,
    afterHoursIncluded: included,
    afterHoursInside: inside,
    afterHoursNote: note,
    taxPct,
    currency,
    cardBaseAmount: cardRes?.baseAmount ?? null,
    cardDistanceAmount: cardRes?.distanceAmount ?? null,
    cardServiceAmount: cardRes?.serviceAmount ?? null,
    cardLevyAmount: cardRes?.levyAmount ?? null,
    cardSubTotal: cardRes?.subTotal ?? null,
    cardTaxAmount: cardRes?.taxAmount ?? null,
    cardTotal: cardRes?.total ?? null,
    baseAmount: finalRes.baseAmount,
    distanceAmount: finalRes.distanceAmount,
    serviceAmount: finalRes.serviceAmount,
    levyAmount: finalRes.levyAmount,
    subTotal: finalRes.subTotal,
    taxAmount: finalRes.taxAmount,
    discountPct: finalRes.discountPct,
    discountAmount: finalRes.discountAmount,
    total: finalRes.total,
    inputsKey,
    calcHash,
    warnings,
  };

  return {
    dto,
    save: {
      header,
      services: quoteServices.map((s, i) => ({
        additionalServiceId: s.additionalServiceId,
        name: s.name,
        isAfterHours: s.isAfterHours,
        cardPrice: s.cardPrice,
        cardSource: s.cardSource,
        price: s.price,
        sortOrder: i,
      })),
      impacts,
    },
  };
}
