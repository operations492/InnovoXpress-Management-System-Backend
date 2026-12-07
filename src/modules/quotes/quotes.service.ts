import type { Prisma } from '@prisma/client';
import { AppError } from '../../utils/httpError.js';
import { isEditable } from '../../constants/statusFlow.js';
import type {
  CalculateQuoteInput,
  SaveOrderQuoteInput,
  SaveQuickQuoteInput,
} from '../../schemas/quote.schema.js';
import { calculateQuote, type QuoteCalcResult } from './quotes.calculate.js';
import * as repo from './quotes.repository.js';
import {
  buildChanges,
  canonicalFromOrder,
  changedSinceQuote,
  clientKey,
  comparableServiceIds,
  inputsKeyOf,
  missingReasons,
  type CanonicalInputs,
  type ChangeRow,
  type OrderCanonicalSource,
} from './quotes.rules.js';
import {
  toPriceLogDto,
  toQuoteSummaryDto,
  toStoredQuoteDto,
  type OrderQuotesDto,
  type QuoteCalcDto,
  type QuoteDetailDto,
} from './quotes.dto.js';

/*
 * Quotes — calculate, save (quick or against an order) and read.
 *
 * A save never trusts the numbers it is sent: it recalculates from the same
 * inputs (for an order, from the SAVED order) and refuses with a 409 when the
 * result's calcHash differs from the one the operator was shown.
 */

export interface Actor {
  id: string;
  email: string;
}

const PRICE_CHANGED =
  'The price changed since you worked it out (rate card, distance or details). Recalculate and check it before saving.';
const LOCKED = 'Quotes are locked — the driver is on the way.';
const ORDER_CHANGED = 'The order changed while you were quoting — recalculate and check it before saving.';

export async function calculate(input: CalculateQuoteInput): Promise<QuoteCalcDto> {
  return (await calculateQuote(input)).dto;
}

/** Recalculate and run the three save checks shared by both save paths. */
async function checkedCalculation(
  input: CalculateQuoteInput,
  calcHash: string,
  reasons: Record<string, string>,
): Promise<QuoteCalcResult> {
  const r = await calculateQuote(input);
  if (r.dto.calcHash !== calcHash) throw AppError.conflict(PRICE_CHANGED);
  if (!r.dto.complete) throw AppError.badRequest(`Cannot save yet: ${r.dto.blockers.join(' ')}`);
  const missing = missingReasons(r.dto.needsReason, reasons);
  if (missing.length > 0) {
    throw AppError.badRequest(`Give a reason for: ${missing.map((m) => m.label).join(', ')}`);
  }
  return r;
}

const changeWrites = (changes: ChangeRow[]): repo.QuoteChangeWrite[] =>
  changes.map((c) => ({
    field: c.field,
    label: c.label,
    fromValue: c.fromValue,
    toValue: c.toValue,
    reason: c.reason,
    automatic: c.automatic,
    impact: c.impact,
    sortOrder: c.sortOrder,
  }));

/** The price-log rows for one save: QUOTE_SAVED, then one VALUE_CHANGED per change. */
function priceLogFor(ctx: {
  actor: Actor;
  actorName: string | null;
  consignmentId: string | null;
  clientId: string | null;
  clientName: string;
  total: number;
  changes: ChangeRow[];
}): (saved: repo.SavedQuoteRef) => Prisma.PriceLogCreateManyInput[] {
  return (saved) => {
    const ids = {
      actorUserId: ctx.actor.id,
      actorName: ctx.actorName,
      actorEmail: ctx.actor.email,
      quoteId: saved.quoteId,
      quoteRef: saved.ref,
      quoteVersion: saved.version,
      consignmentId: ctx.consignmentId,
      orderNo: saved.orderNo,
      clientId: ctx.clientId,
      clientName: ctx.clientName,
    };
    return [
      {
        event: 'QUOTE_SAVED',
        ...ids,
        amount: ctx.total,
        message: `Quote ${saved.ref} v${saved.version} saved — $${ctx.total.toFixed(2)}${saved.orderNo ? ` for ${saved.orderNo}` : ''}`,
      },
      ...ctx.changes.map((c) => ({
        event: 'VALUE_CHANGED',
        ...ids,
        field: c.field,
        label: c.label,
        fromValue: c.fromValue,
        toValue: c.toValue,
        reason: c.reason,
        message: `${c.label}: ${c.fromValue ?? '—'} → ${c.toValue} (${c.reason})`,
      })),
    ];
  };
}

/* ------------------------------------------------------------ quick save */

export async function saveQuickQuote(input: SaveQuickQuoteInput, actor: Actor): Promise<QuoteDetailDto> {
  const { reasons, calcHash, ref, ...calcInput } = input;
  const r = await checkedCalculation(calcInput, calcHash, reasons);

  let clientId = r.save.header.clientId ?? null;
  if (r.save.clientRowMissing) clientId = (await repo.upsertWalkInClient()).id;

  const changes = buildChanges(r.dto, reasons, r.save.impacts);
  const actorName = await repo.findUserName(actor.id);
  const clientName = r.save.header.clientName;

  let saved: { id: string };
  try {
    saved = await repo.insertQuoteTx({
      consignmentId: null,
      ref: ref ?? null,
      header: {
        ...r.save.header,
        clientId,
        fromQuickQuote: false,
        sourceQuoteId: null,
        createdById: actor.id,
        createdByName: actorName,
        createdByEmail: actor.email,
      },
      services: r.save.services,
      changes: changeWrites(changes),
      log: priceLogFor({
        actor,
        actorName,
        consignmentId: null,
        clientId,
        clientName,
        total: r.dto.final.total,
        changes,
      }),
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'QUOTE_NOT_FOUND') throw AppError.notFound('Quote not found');
    throw err;
  }
  return getQuote(saved.id);
}

/* ------------------------------------------------------------ order save */

/** Labels for what an order still lacks before it can be quoted, in display order. */
function orderMissing(o: repo.OrderForQuote): string[] {
  const out: string[] = [];
  if (!o.serviceLevelId) out.push('Service level');
  if (o.senderLat === null || o.senderLng === null) out.push('Pickup map pin');
  if (o.receiverLat === null || o.receiverLng === null) out.push('Drop map pin');
  if (!o.receiverPostcode?.trim()) out.push('Drop postcode');
  return out;
}

/** Which changed-since-quote labels cannot be judged while a field is missing. */
const MISSING_HIDES: Record<string, string> = {
  'Service level': 'Service level',
  'Pickup map pin': 'Pickup address',
  'Drop map pin': 'Drop address',
  'Drop postcode': 'Drop postcode',
};

function orderSource(o: repo.OrderForQuote): OrderCanonicalSource {
  return {
    clientId: o.clientId,
    serviceLevelId: o.serviceLevelId,
    senderLat: o.senderLat,
    senderLng: o.senderLng,
    receiverLat: o.receiverLat,
    receiverLng: o.receiverLng,
    receiverPostcode: o.receiverPostcode,
    pickupAfter: o.pickupAfter,
    deliverBefore: o.deliverBefore,
    serviceIds: o.services.map((s) => s.additionalServiceId),
  };
}

/** The calculate input an order quote is priced from: the saved order plus the editor's choices. */
function calcInputFromOrder(o: repo.OrderForQuote, body: SaveOrderQuoteInput): CalculateQuoteInput {
  return {
    clientId: o.clientId,
    serviceLevelId: o.serviceLevelId as string,
    additionalServiceIds: o.services.map((s) => s.additionalServiceId),
    pickup: {
      line1: o.senderLine1,
      city: o.senderCity ?? '',
      province: o.senderProvince,
      postcode: o.senderPostcode,
      lat: o.senderLat as number,
      lng: o.senderLng as number,
    },
    drop: {
      line1: o.receiverLine1,
      city: o.receiverCity ?? '',
      province: o.receiverProvince,
      postcode: o.receiverPostcode as string,
      lat: o.receiverLat as number,
      lng: o.receiverLng as number,
    },
    pickupAfter: o.pickupAfter,
    deliverBefore: o.deliverBefore,
    afterHours: body.afterHours,
    typedKm: body.typedKm,
    overrides: body.overrides,
    serviceOverrides: body.serviceOverrides,
  };
}

export async function saveOrderQuote(
  consignmentId: string,
  input: SaveOrderQuoteInput,
  actor: Actor,
): Promise<OrderQuotesDto> {
  const o = await repo.findOrderForQuote(consignmentId);
  if (!o) throw AppError.notFound('Consignment not found');
  if (!isEditable(o.status)) throw AppError.conflict(LOCKED);
  const missing = orderMissing(o);
  if (missing.length > 0) throw AppError.badRequest(`This order can't be quoted yet: ${missing.join(', ')}`);

  const r = await checkedCalculation(calcInputFromOrder(o, input), input.calcHash, input.reasons);
  const clientName =
    o.customerName && r.dto.client.walkIn ? `Walk-in (${o.customerName})` : o.client.name;

  if (input.sourceQuoteId) {
    const src = await repo.findQuoteSummary(input.sourceQuoteId);
    if (!src || src.consignmentId !== null) throw AppError.badRequest('That quick quote does not exist');
  }

  const ahId = r.dto.afterHours.serviceId;
  const walkInId = (await repo.findWalkInClient())?.id ?? null;
  const before = inputsKeyOf(canonicalFromOrder(orderSource(o), ahId, walkInId));

  const changes = buildChanges(r.dto, input.reasons, r.save.impacts);
  const actorName = await repo.findUserName(actor.id);

  await repo.insertQuoteTx({
    consignmentId,
    ref: null,
    guard: (row) => {
      if (!row) throw AppError.notFound('Consignment not found');
      if (!isEditable(row.status)) throw AppError.conflict(LOCKED);
      if (inputsKeyOf(canonicalFromOrder(row, ahId, walkInId)) !== before) {
        throw AppError.conflict(ORDER_CHANGED);
      }
    },
    header: {
      ...r.save.header,
      clientId: o.clientId,
      clientName,
      fromQuickQuote: input.fromQuickQuote,
      sourceQuoteId: input.sourceQuoteId,
      createdById: actor.id,
      createdByName: actorName,
      createdByEmail: actor.email,
    },
    services: r.save.services,
    changes: changeWrites(changes),
    log: priceLogFor({
      actor,
      actorName,
      consignmentId,
      clientId: o.clientId,
      clientName,
      total: r.dto.final.total,
      changes,
    }),
  });

  return getOrderQuotes(consignmentId);
}

/* ------------------------------------------------------------------ read */

export async function getQuote(id: string): Promise<QuoteDetailDto> {
  const row = await repo.findQuoteById(id);
  if (!row) throw AppError.notFound('Quote not found');
  const [versions, log] = await Promise.all([repo.findLineage(row.ref), repo.findPriceLogByRef(row.ref)]);
  return {
    quote: toStoredQuoteDto(row),
    versions: versions.map(toQuoteSummaryDto),
    priceLog: log.map(toPriceLogDto),
  };
}

/** A stored quote's canonical inputs, for comparing against the live order. */
function storedCanonical(
  q: repo.QuoteFullRow,
  walkInId: string | null,
): CanonicalInputs & { afterHoursIncluded: boolean } {
  return {
    clientKey: clientKey(q.clientId, walkInId),
    serviceLevelId: q.serviceLevelId ?? '',
    serviceIds: q.services
      .filter((s) => !s.isAfterHours && s.additionalServiceId !== null)
      .map((s) => s.additionalServiceId as string),
    afterHoursTicked: false,
    pickupLat: q.pickupLat,
    pickupLng: q.pickupLng,
    dropLat: q.dropLat,
    dropLng: q.dropLng,
    dropPostcode: q.dropPostcode,
    pickupAfter: q.pickupAfter ? q.pickupAfter.toISOString() : null,
    deliverBefore: q.deliverBefore ? q.deliverBefore.toISOString() : null,
    afterHoursIncluded: q.afterHoursIncluded,
  };
}

export async function getOrderQuotes(id: string): Promise<OrderQuotesDto> {
  const o = await repo.findOrderForQuote(id);
  if (!o) throw AppError.notFound('Consignment not found');

  const missing = orderMissing(o);
  const [ah, walkIn, current, lineage, log] = await Promise.all([
    repo.findAfterHoursService(),
    repo.findWalkInClient(),
    repo.findCurrentForOrder(id),
    repo.findOrderLineage(id),
    repo.findPriceLogByConsignment(id),
  ]);
  const walkInId = walkIn?.id ?? null;
  const live = canonicalFromOrder(orderSource(o), ah?.id ?? null, walkInId);

  let changed: string[] = [];
  if (current) {
    const hidden = new Set(missing.map((m) => MISSING_HIDES[m]));
    const stored = storedCanonical(current, walkInId);
    const serviceIds = comparableServiceIds(
      o.services.map((s) => ({ id: s.additionalServiceId, active: s.additionalService.active })),
      stored.serviceIds,
    );
    const comparable = canonicalFromOrder({ ...orderSource(o), serviceIds }, ah?.id ?? null, walkInId);
    changed = changedSinceQuote(stored, comparable).filter((l) => !hidden.has(l));
  }

  // The quick quote this order's quote came from: the current version's, or
  // the earliest version's that recorded one.
  const sourceId =
    current?.sourceQuoteId ?? [...lineage].reverse().find((v) => v.sourceQuoteId !== null)?.sourceQuoteId ?? null;
  const source = sourceId ? await repo.findQuoteSummary(sourceId) : null;

  return {
    consignmentId: o.id,
    orderNo: o.orderNo,
    status: o.status,
    locked: !isEditable(o.status),
    orderInputsKey: missing.length > 0 ? null : inputsKeyOf(live),
    orderMissing: missing,
    current: current ? toStoredQuoteDto(current) : null,
    versions: lineage.map(toQuoteSummaryDto),
    sourceQuickQuote: source ? toQuoteSummaryDto(source) : null,
    changedSinceQuote: changed,
    priceLog: log.map(toPriceLogDto),
  };
}
