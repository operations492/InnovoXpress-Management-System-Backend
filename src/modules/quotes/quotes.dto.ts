import type { PriceLog, Prisma } from '@prisma/client';
import { dayOf } from '../../utils/businessTime.js';
import { priceQuote, round2, type EngineLine, type EngineService, type QuoteValues } from './quote.engine.js';
import { SERVICE_PREFIX, VALUE_FIELDS, sameMoney, sameValue, waitingTermsText } from './quotes.rules.js';
import type { QuoteFullRow, QuoteSummaryRow } from './quotes.repository.js';

/*
 * Quotes — the response shapes (the console's api.ts declares the same names)
 * and the row → DTO mappers. Money and percentages are JSON numbers; dates
 * are ISO strings; `pricedOn` is a YYYY-MM-DD business day.
 */

export type QuoteValueField = 'base' | 'freeKm' | 'ratePerKm' | 'freeWaitMinutes' | 'waitRatePerMinute' | 'levyPct';
export type QuoteMatchReason =
  | 'NO_CARD'
  | 'CARD_NOT_IN_FORCE'
  | 'INVALID_POSTCODE'
  | 'POSTCODE_NOT_IN_ZONE'
  | 'NO_RATE_FOR_LEVEL';
export type DistanceProblem = 'UNAVAILABLE' | 'BUDGET' | 'NO_ROUTE';
export type ServiceCardSource = 'CARD' | 'STANDARD' | 'NONE';

export interface QuoteCalcLineDto {
  key: string;
  kind: 'BASE' | 'DISTANCE' | 'SERVICE' | 'LEVY' | 'TAX';
  label: string;
  detail: string | null;
  amount: number;
}
export interface QuoteTotalsDto {
  lines: QuoteCalcLineDto[];
  subTotal: number;
  taxAmount: number;
  /** subTotal + tax, before the discount comes off */
  totalBeforeDiscount: number;
  /** 0–100, taken off the total after tax; always 0 on the card side */
  discountPct: number;
  /** money taken off, ≥ 0; always 0 on the card side */
  discountAmount: number;
  /** what the customer pays: totalBeforeDiscount − discountAmount */
  total: number;
}
export interface QuoteValueDto {
  card: number | null;
  final: number | null;
  changed: boolean;
}
export interface QuoteServiceDto {
  additionalServiceId: string | null;
  name: string;
  isAfterHours: boolean;
  cardPrice: number;
  cardSource: ServiceCardSource;
  price: number;
  changed: boolean;
}
export interface QuoteMatchDto {
  status: 'MATCHED' | 'NO_MATCH';
  reasonCode: QuoteMatchReason | null;
  message: string | null;
  /** YYYY-MM-DD business day used to pick the card */
  pricedOn: string;
  /** card considered (also for some NO_MATCH reasons) */
  card: { id: string | null; name: string } | null;
  zone: { id: string | null; name: string; matched: string | null; via: 'FULL' | 'FSA' | null } | null;
  zoneListName: string | null;
  routeRateId: string | null;
}
export interface QuoteDistanceDto {
  km: number | null;
  metres: number | null;
  source: 'GOOGLE' | 'TYPED' | null;
  problem: DistanceProblem | null;
  message: string | null;
}
export interface QuoteAfterHoursDto {
  available: boolean;
  serviceId: string | null;
  name: string | null;
  suggested: boolean | null;
  included: boolean;
  lockedOn: boolean;
  inside: boolean | null;
  note: string | null;
  needsTimes: boolean;
}
export interface WaitingTermsDto {
  freeMinutes: number | null;
  ratePerMinute: number | null;
  text: string;
}

export interface QuoteCalcDto {
  inputsKey: string;
  calcHash: string;
  client: { id: string; name: string; code: string; taxExempt: boolean };
  serviceLevel: { id: string; name: string };
  match: QuoteMatchDto;
  distance: QuoteDistanceDto;
  afterHours: QuoteAfterHoursDto;
  values: Record<QuoteValueField, QuoteValueDto>;
  /** After Hour row (isAfterHours) last, only when included */
  services: QuoteServiceDto[];
  /** NO_MATCH: the automatic reason text */
  autoReason: string | null;
  /** changes that need a typed reason */
  needsReason: { key: string; label: string }[];
  taxPct: number;
  currency: string;
  /** at card values, card prices and the card's After Hour rule (null when NO_MATCH) */
  card: QuoteTotalsDto | null;
  /** at final values (missing NO_MATCH values count as 0) */
  final: QuoteTotalsDto;
  waitingTerms: WaitingTermsDto;
  blockers: string[];
  complete: boolean;
  warnings: string[];
}

export interface QuoteAddressDto {
  line1: string;
  city: string;
  province: string | null;
  postcode: string | null;
  lat: number;
  lng: number;
}
export interface QuoteChangeDto {
  field: string;
  label: string;
  from: string | null;
  to: string;
  reason: string;
  automatic: boolean;
  impact: number | null;
}
export interface StoredQuoteDto {
  id: string;
  ref: string;
  version: number;
  isCurrent: boolean;
  consignmentId: string | null;
  orderNo: string | null;
  fromQuickQuote: boolean;
  sourceQuoteId: string | null;
  client: { id: string | null; name: string; code: string; taxExempt: boolean };
  serviceLevel: { id: string | null; name: string };
  /** non-After-Hour services (for re-opening) */
  additionalServiceIds: string[];
  pickup: QuoteAddressDto;
  drop: QuoteAddressDto;
  pickupAfter: string | null;
  deliverBefore: string | null;
  distance: { km: number; metres: number | null; source: 'GOOGLE' | 'TYPED'; note: string | null };
  match: QuoteMatchDto;
  values: Record<QuoteValueField, { card: number | null; final: number; changed: boolean }>;
  afterHours: { suggested: boolean | null; included: boolean; inside: boolean | null; note: string | null };
  services: QuoteServiceDto[];
  changes: QuoteChangeDto[];
  taxPct: number;
  currency: string;
  card: QuoteTotalsDto | null;
  final: QuoteTotalsDto;
  waitingTerms: WaitingTermsDto;
  warnings: string[];
  createdAt: string;
  createdBy: { id: string | null; name: string | null; email: string };
}
export interface QuoteSummaryDto {
  id: string;
  ref: string;
  version: number;
  isCurrent: boolean;
  consignmentId: string | null;
  orderNo: string | null;
  fromQuickQuote: boolean;
  clientName: string;
  serviceLevelName: string;
  dropPostcode: string;
  match: 'MATCHED' | 'NO_MATCH';
  matchMessage: string | null;
  total: number;
  cardTotal: number | null;
  /** non-automatic changes */
  changeCount: number;
  createdAt: string;
  /** name ?? email */
  createdBy: string;
}
export interface PriceLogDto {
  id: string;
  at: string;
  event: 'QUOTE_SAVED' | 'VALUE_CHANGED' | 'LINE_SOURCE_SWITCHED';
  actor: { id: string | null; name: string | null; email: string | null };
  quoteId: string | null;
  quoteRef: string | null;
  quoteVersion: number | null;
  consignmentId: string | null;
  orderNo: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  invoiceLineId: string | null;
  clientName: string | null;
  field: string | null;
  label: string | null;
  from: string | null;
  to: string | null;
  reason: string | null;
  amount: number | null;
  message: string;
}
export interface QuoteDetailDto {
  quote: StoredQuoteDto;
  versions: QuoteSummaryDto[];
  priceLog: PriceLogDto[];
}
export interface OrderQuotesDto {
  consignmentId: string;
  orderNo: string;
  status: string;
  locked: boolean;
  /** inputsKey of the SAVED order; null when it cannot be quoted */
  orderInputsKey: string | null;
  /** e.g. ['Service level', 'Drop postcode'] */
  orderMissing: string[];
  current: StoredQuoteDto | null;
  /** this order's lineage, newest first (current included) */
  versions: QuoteSummaryDto[];
  sourceQuickQuote: QuoteSummaryDto | null;
  /** [] when no current quote or nothing changed */
  changedSinceQuote: string[];
  /** consignmentId = id, newest first, max 200 */
  priceLog: PriceLogDto[];
}

/* ----------------------------------------------------------- mapping */

const num = (d: Prisma.Decimal | number): number => Number(d.toString());
const maybe = (d: Prisma.Decimal | number | null): number | null => (d === null ? null : num(d));

/** What a service line says about where its price came from. */
export const SOURCE_DETAIL: Record<ServiceCardSource, string> = {
  CARD: 'rate card price',
  STANDARD: 'standard price',
  NONE: 'no price set',
};

export function toCalcLineDto(l: EngineLine): QuoteCalcLineDto {
  return { key: l.key, kind: l.kind as QuoteCalcLineDto['kind'], label: l.label, detail: l.detail, amount: l.amount };
}

const serviceKeyOf = (s: { additionalServiceId: string | null; id: string }) =>
  `${SERVICE_PREFIX}${s.additionalServiceId ?? s.id}`;

export function toStoredQuoteDto(row: QuoteFullRow): StoredQuoteDto {
  const cardVals: Record<QuoteValueField, number | null> = {
    base: maybe(row.cardBase),
    freeKm: maybe(row.cardFreeKm),
    ratePerKm: maybe(row.cardRatePerKm),
    freeWaitMinutes: row.cardFreeWaitMinutes,
    waitRatePerMinute: maybe(row.cardWaitRatePerMinute),
    levyPct: maybe(row.cardLevyPct),
  };
  const finalVals: QuoteValues = {
    base: num(row.base),
    freeKm: num(row.freeKm),
    ratePerKm: num(row.ratePerKm),
    freeWaitMinutes: row.freeWaitMinutes,
    waitRatePerMinute: num(row.waitRatePerMinute),
    levyPct: num(row.levyPct),
  };
  const values = {} as StoredQuoteDto['values'];
  for (const f of VALUE_FIELDS) {
    const card = cardVals[f];
    values[f] = { card, final: finalVals[f], changed: card === null ? false : !sameValue(f, card, finalVals[f]) };
  }

  const services: (QuoteServiceDto & { id: string })[] = row.services.map((s) => {
    const cardPrice = num(s.cardPrice);
    const price = num(s.price);
    return {
      id: s.id,
      additionalServiceId: s.additionalServiceId,
      name: s.name,
      isAfterHours: s.isAfterHours,
      cardPrice,
      cardSource: s.cardSource as ServiceCardSource,
      price,
      changed: !sameMoney(price, cardPrice),
    };
  });

  const distanceKm = num(row.distanceKm);
  const taxPct = num(row.taxPct);

  // Lines are recomputed with the engine from the stored inputs; the totals
  // come from the stored columns, which are authoritative.
  const finalEngine: EngineService[] = services.map((s) => ({
    key: serviceKeyOf(s),
    label: s.name,
    detail: s.changed ? 'quoted price' : SOURCE_DETAIL[s.cardSource],
    price: s.price,
  }));
  const finalRes = priceQuote({ values: finalVals, distanceKm, waitMinutes: null, services: finalEngine, taxPct });
  // The stored total is already discounted; the amount taken off is stored
  // beside it, so the pre-discount total is their sum.
  const total = num(row.total);
  const discountAmount = Number(row.discountAmount ?? 0);
  const final: QuoteTotalsDto = {
    lines: finalRes.lines.map(toCalcLineDto),
    subTotal: num(row.subTotal),
    taxAmount: num(row.taxAmount),
    totalBeforeDiscount: round2(total + discountAmount),
    discountPct: Number(row.discountPct ?? 0),
    discountAmount,
    total,
  };

  let card: QuoteTotalsDto | null = null;
  const cardComplete = VALUE_FIELDS.every((f) => cardVals[f] !== null);
  if (row.match === 'MATCHED' && cardComplete) {
    const nonAh = services.filter((s) => !s.isAfterHours);
    const cardEngine: EngineService[] = nonAh.map((s) => ({
      key: serviceKeyOf(s),
      label: s.name,
      detail: SOURCE_DETAIL[s.cardSource],
      price: s.cardPrice,
    }));
    // The card side carries the After Hour charge when the card's own rule
    // applied it, which is not stored as a flag: it is what is left of the
    // stored card service amount once the other services are accounted for.
    const residual = round2((maybe(row.cardServiceAmount) ?? 0) - nonAh.reduce((a, s) => a + s.cardPrice, 0));
    if (residual > 0) {
      const ah = services.find((s) => s.isAfterHours);
      cardEngine.push(
        ah
          ? { key: serviceKeyOf(ah), label: ah.name, detail: SOURCE_DETAIL[ah.cardSource], price: ah.cardPrice }
          : { key: `${SERVICE_PREFIX}afterHours`, label: 'After Hour Charge', detail: 'rate card price', price: residual },
      );
    }
    const cardRes = priceQuote({
      values: cardVals as QuoteValues,
      distanceKm,
      waitMinutes: null,
      services: cardEngine,
      taxPct,
    });
    const cardTotal = maybe(row.cardTotal) ?? cardRes.total;
    card = {
      lines: cardRes.lines.map(toCalcLineDto),
      subTotal: maybe(row.cardSubTotal) ?? cardRes.subTotal,
      taxAmount: maybe(row.cardTaxAmount) ?? cardRes.taxAmount,
      // The card side is never discounted.
      totalBeforeDiscount: cardTotal,
      discountPct: 0,
      discountAmount: 0,
      total: cardTotal,
    };
  }

  return {
    id: row.id,
    ref: row.ref,
    version: row.version,
    isCurrent: row.isCurrent,
    consignmentId: row.consignmentId,
    orderNo: row.consignment?.orderNo ?? null,
    fromQuickQuote: row.fromQuickQuote,
    sourceQuoteId: row.sourceQuoteId,
    client: { id: row.clientId, name: row.clientName, code: row.clientCode, taxExempt: row.taxExempt },
    serviceLevel: { id: row.serviceLevelId, name: row.serviceLevelName },
    additionalServiceIds: services
      .filter((s) => !s.isAfterHours && s.additionalServiceId !== null)
      .map((s) => s.additionalServiceId as string),
    pickup: {
      line1: row.pickupLine1,
      city: row.pickupCity,
      province: row.pickupProvince,
      postcode: row.pickupPostcode,
      lat: row.pickupLat,
      lng: row.pickupLng,
    },
    drop: {
      line1: row.dropLine1,
      city: row.dropCity,
      province: row.dropProvince,
      postcode: row.dropPostcode,
      lat: row.dropLat,
      lng: row.dropLng,
    },
    pickupAfter: row.pickupAfter ? row.pickupAfter.toISOString() : null,
    deliverBefore: row.deliverBefore ? row.deliverBefore.toISOString() : null,
    distance: {
      km: distanceKm,
      metres: row.distanceM,
      source: row.distanceSource as 'GOOGLE' | 'TYPED',
      note: row.distanceNote,
    },
    match: {
      status: row.match as 'MATCHED' | 'NO_MATCH',
      reasonCode: row.matchReason as QuoteMatchReason | null,
      message: row.matchMessage,
      pricedOn: dayOf(row.pricedOn),
      card: row.rateCardName !== null ? { id: row.rateCardId, name: row.rateCardName } : null,
      zone:
        row.zoneName !== null
          ? {
              id: row.zoneId,
              name: row.zoneName,
              matched: row.zoneMatched,
              via: row.zoneVia as 'FULL' | 'FSA' | null,
            }
          : null,
      zoneListName: row.zoneListName,
      routeRateId: row.routeRateId,
    },
    values,
    afterHours: {
      suggested: row.afterHoursSuggested,
      included: row.afterHoursIncluded,
      inside: row.afterHoursInside,
      note: row.afterHoursNote,
    },
    services: services.map(({ id: _id, ...s }) => s),
    changes: row.changes.map((c) => ({
      field: c.field,
      label: c.label,
      from: c.fromValue,
      to: c.toValue,
      reason: c.reason,
      automatic: c.automatic,
      impact: maybe(c.impact),
    })),
    taxPct,
    currency: row.currency,
    card,
    final,
    waitingTerms: {
      freeMinutes: finalVals.freeWaitMinutes,
      ratePerMinute: finalVals.waitRatePerMinute,
      text: waitingTermsText(finalVals.freeWaitMinutes, finalVals.waitRatePerMinute),
    },
    warnings: row.warnings,
    createdAt: row.createdAt.toISOString(),
    createdBy: { id: row.createdById, name: row.createdByName, email: row.createdByEmail },
  };
}

export function toQuoteSummaryDto(row: QuoteSummaryRow): QuoteSummaryDto {
  return {
    id: row.id,
    ref: row.ref,
    version: row.version,
    isCurrent: row.isCurrent,
    consignmentId: row.consignmentId,
    orderNo: row.consignment?.orderNo ?? null,
    fromQuickQuote: row.fromQuickQuote,
    clientName: row.clientName,
    serviceLevelName: row.serviceLevelName,
    dropPostcode: row.dropPostcode,
    match: row.match as 'MATCHED' | 'NO_MATCH',
    matchMessage: row.matchMessage,
    total: num(row.total),
    cardTotal: maybe(row.cardTotal),
    changeCount: row._count.changes,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdByName ?? row.createdByEmail,
  };
}

export function toPriceLogDto(row: PriceLog): PriceLogDto {
  return {
    id: row.id,
    at: row.at.toISOString(),
    event: row.event as PriceLogDto['event'],
    actor: { id: row.actorUserId, name: row.actorName, email: row.actorEmail },
    quoteId: row.quoteId,
    quoteRef: row.quoteRef,
    quoteVersion: row.quoteVersion,
    consignmentId: row.consignmentId,
    orderNo: row.orderNo,
    invoiceId: row.invoiceId,
    invoiceNumber: row.invoiceNumber,
    invoiceLineId: row.invoiceLineId,
    clientName: row.clientName,
    field: row.field,
    label: row.label,
    from: row.fromValue,
    to: row.toValue,
    reason: row.reason,
    amount: maybe(row.amount),
    message: row.message,
  };
}
