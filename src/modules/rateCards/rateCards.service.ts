import type { Prisma } from '@prisma/client';
import { AppError } from '../../utils/httpError.js';
import type {
  CreateRateCardInput,
  ListRatesQuery,
  PutCardServicesInput,
  PutRouteRateInput,
  QuoteInput,
  UpdateRateCardInput,
} from '../../schemas/rateCard.schema.js';
import * as repo from './rateCards.repository.js';
import { businessDate, businessToday } from '../../utils/businessTime.js';
import * as zones from '../zones/zones.service.js';

/*
 * A rate card is one customer's price book over one zone list, for one window of
 * dates. Inside it, a price is found by three things only: this card, the job's
 * service level, and the zone the delivery postcode falls in.
 *
 * Two rules are worth stating because they are easy to "improve" by mistake:
 *
 *   - Only the delivery zone decides the price. Where the job was collected
 *     and what it carries play no part in finding the rate, and there is no
 *     fallback to "some other rate that looks close": either the card prices
 *     that level into that zone or the job is not priced.
 *   - Two active cards for one customer may not overlap in time. The database
 *     enforces it with an exclusion constraint; the check below exists so the
 *     operator is told which card is in the way.
 */

/** Decimal to a plain number for JSON. Via the string, so no Decimal API leaks. */
const num = (d: Prisma.Decimal) => Number(d.toString());

function toCardDto(row: repo.CardRow) {
  return {
    id: row.id,
    name: row.name,
    client: row.client,
    zoneList: row.zoneList,
    validFrom: row.validFrom,
    validTo: row.validTo,
    currency: row.currency,
    active: row.active,
    memo: row.memo,
    // Prisma hands Decimal back as an object; the API has always spoken numbers.
    levyPct: Number(row.levyPct),
    /**
     * This customer's after-hours ranges (the ranges themselves, not working
     * hours). A null weekday pair uses the After hours service's own; the
     * weekend uses the service's unless `weekendAllDay` or a weekend pair is set.
     */
    hours: {
      weekdayFrom: row.weekdayFrom,
      weekdayTo: row.weekdayTo,
      weekendFrom: row.weekendFrom,
      weekendTo: row.weekendTo,
      weekendAllDay: row.weekendAllDay,
    },
    rateCount: row._count.rates,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toRateDto(row: repo.RateRow) {
  return {
    id: row.id,
    serviceLevel: row.serviceLevel,
    toZone: row.toZone,
    baseRate: num(row.baseRate),
    freeKm: num(row.freeKm),
    ratePerKm: num(row.ratePerKm),
    freeWaitMinutes: row.freeWaitMinutes,
    waitRatePerMinute: num(row.waitRatePerMinute),
    active: row.active,
    updatedAt: row.updatedAt,
  };
}

/* ------------------------------------------------------------------ cards */

export async function listRateCards(clientId: string | undefined, includeInactive: boolean) {
  const rows = await repo.listCards(clientId, includeInactive);
  return rows.map(toCardDto);
}

async function cardOr404(id: string) {
  const row = await repo.findCardById(id);
  if (!row) throw AppError.notFound('Rate card not found');
  return row;
}

export async function getRateCard(id: string) {
  const card = await cardOr404(id);
  const rates = await repo.listRates(id, {});
  return { ...toCardDto(card), rates: rates.map(toRateDto) };
}

async function assertNoOverlap(
  clientId: string,
  validFrom: Date,
  validTo: Date,
  exceptId?: string,
) {
  const clash = await repo.findOverlappingCard(clientId, validFrom, validTo, exceptId);
  if (!clash) return;

  const span = (a: Date, b: Date) =>
    `${a.toISOString().slice(0, 10)} to ${b.toISOString().slice(0, 10)}`;
  throw AppError.conflict(
    `"${clash.name}" already covers this customer for ${span(clash.validFrom, clash.validTo)}`,
  );
}

export async function createRateCard(input: CreateRateCardInput) {
  const client = await repo.findClientById(input.clientId);
  if (!client) throw AppError.badRequest('That customer does not exist');

  const zoneList = await repo.findZoneListById(input.zoneListId);
  if (!zoneList) throw AppError.badRequest('That zone list does not exist');

  await assertNoOverlap(input.clientId, input.validFrom, input.validTo);

  return toCardDto(
    await repo.createCard({
      name: input.name,
      clientId: input.clientId,
      zoneListId: input.zoneListId,
      validFrom: input.validFrom,
      validTo: input.validTo,
      ...(input.memo !== undefined ? { memo: input.memo } : {}),
      ...(input.levyPct !== undefined ? { levyPct: input.levyPct } : {}),
    }),
  );
}

/**
 * The five after-hours fields, always written together: `hours` is replaced
 * wholesale, and `hours: null` puts the card back on the service's standard
 * ranges (no ranges of its own, weekend not all day).
 *
 * A weekend that is after hours all day has no weekend range — the database
 * refuses both at once — so the pair is cleared rather than stored beside it.
 */
function hoursData(hours: UpdateRateCardInput['hours']) {
  const allDay = hours?.weekendAllDay ?? false;
  return {
    weekdayFrom: hours?.weekdayFrom ?? null,
    weekdayTo: hours?.weekdayTo ?? null,
    weekendFrom: allDay ? null : (hours?.weekendFrom ?? null),
    weekendTo: allDay ? null : (hours?.weekendTo ?? null),
    weekendAllDay: allDay,
  };
}

export async function updateRateCard(id: string, input: UpdateRateCardInput) {
  const existing = await cardOr404(id);

  const validFrom = input.validFrom ?? existing.validFrom;
  const validTo = input.validTo ?? existing.validTo;
  if (validTo < validFrom) {
    throw AppError.badRequest('The expiry date cannot be before the effective date');
  }

  // Re-check whenever the window moves or the card is being switched back on.
  const movedOrRevived =
    input.validFrom !== undefined || input.validTo !== undefined || input.active === true;
  if (movedOrRevived && (input.active ?? existing.active)) {
    await assertNoOverlap(existing.clientId, validFrom, validTo, id);
  }

  if (input.zoneListId !== undefined && input.zoneListId !== existing.zoneListId) {
    if (existing._count.rates > 0) {
      throw AppError.conflict(
        'This card already prices routes, so its zone list cannot be changed; clear the rates first',
      );
    }
    const zoneList = await repo.findZoneListById(input.zoneListId);
    if (!zoneList) throw AppError.badRequest('That zone list does not exist');
  }

  return toCardDto(
    await repo.updateCard(id, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.zoneListId !== undefined
        ? { zoneList: { connect: { id: input.zoneListId } } }
        : {}),
      ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
      ...(input.validTo !== undefined ? { validTo: input.validTo } : {}),
      ...(input.memo !== undefined ? { memo: input.memo } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...(input.levyPct !== undefined ? { levyPct: input.levyPct } : {}),
      ...(input.hours !== undefined ? hoursData(input.hours) : {}),
    }),
  );
}

export async function deleteRateCard(id: string) {
  const card = await cardOr404(id);
  // Deactivate-instead, the same rule as service levels: a card that has
  // priced jobs, or would price this customer's delivered jobs still waiting to
  // be invoiced, is billing history. Disabling it stops it pricing anything new
  // and keeps every link intact; deleting is only for a card nothing used.
  const { invoiceLines, unbilledJobs } = await repo.countCardUsage(card);
  if (invoiceLines > 0 || unbilledJobs > 0) {
    const why = [
      invoiceLines > 0 ? `${invoiceLines} invoiced job${invoiceLines === 1 ? ' was' : 's were'} priced from it` : '',
      unbilledJobs > 0
        ? `${unbilledJobs} delivered job${unbilledJobs === 1 ? ' is' : 's are'} still waiting to be invoiced at its rates`
        : '',
    ]
      .filter(Boolean)
      .join(', and ');
    throw AppError.conflict(
      `${card.name} cannot be deleted: ${why}. Switch it to Disabled instead.`,
    );
  }
  // Rates and the customer's service prices cascade with the card.
  await repo.deleteCard(id);
}

/* ------------------------------------------------------------------ rates */

export async function listRouteRates(cardId: string, q: ListRatesQuery) {
  await cardOr404(cardId);
  const rows = await repo.listRates(cardId, {
    ...(q.serviceLevelId ? { serviceLevelId: q.serviceLevelId } : {}),
  });
  return rows.map(toRateDto);
}

export async function putRouteRate(cardId: string, input: PutRouteRateInput) {
  const card = await cardOr404(cardId);

  const serviceLevel = await repo.findServiceLevelById(input.serviceLevelId);
  if (!serviceLevel) throw AppError.badRequest('That service level does not exist');

  // The zone must come from THIS card's list. A zone off another customer's map
  // would price a destination that this card's own screen cannot even display.
  const found = await repo.countZonesInList(card.zoneListId, [input.toZoneId]);
  if (found !== 1) {
    throw AppError.badRequest(`That zone must belong to "${card.zoneList.name}"`);
  }

  return toRateDto(
    await repo.upsertRate(
      {
        rateCardId: cardId,
        serviceLevelId: input.serviceLevelId,
        toZoneId: input.toZoneId,
      },
      {
        baseRate: input.baseRate,
        freeKm: input.freeKm,
        ratePerKm: input.ratePerKm,
        freeWaitMinutes: input.freeWaitMinutes,
        waitRatePerMinute: input.waitRatePerMinute,
      },
    ),
  );
}

/* ----------------------------------------------- additional services */

/** Decimal-or-null to number-or-null. */
const maybe = (d: Prisma.Decimal | null) => (d === null ? null : Number(d.toString()));

function toServiceDto(row: repo.ServiceForCardRow) {
  const override = row.cardServices[0] ?? null;
  const defaultRate = maybe(row.defaultRate);
  const rate = override ? maybe(override.rate) : null;

  return {
    id: row.id,
    name: row.name,
    defaultRate,
    /**
     * Whether an operator picks this charge or the system applies it. The card
     * still prices both — an automatic charge can be negotiated like any other
     * — but only one of them belongs in a list of boxes to tick.
     */
    trigger: row.trigger,
    /** Null when this card charges the standard price on this service level. */
    override: override ? { rate } : null,
    /**
     * What this customer actually pays on this service level: their own price
     * where there is one, the catalogue default where there is not. The caller
     * never re-applies the fallback and so cannot apply it differently.
     */
    effective: { rate: rate ?? defaultRate },
  };
}

/** Every live service priced for this card and level, unchecked. */
async function servicesFor(cardId: string, serviceLevelId: string) {
  const rows = await repo.listServicesForCard(cardId, serviceLevelId);
  return rows.map(toServiceDto);
}

async function serviceLevelOr400(serviceLevelId: string) {
  const level = await repo.findServiceLevelById(serviceLevelId);
  if (!level) throw AppError.badRequest('That service level does not exist');
  return level;
}

/**
 * Every live additional service with what this customer pays for it on one
 * service level. Extras are priced per level, so there is no card-wide list.
 */
export async function listServices(cardId: string, serviceLevelId: string) {
  await cardOr404(cardId);
  await serviceLevelOr400(serviceLevelId);
  return servicesFor(cardId, serviceLevelId);
}

/**
 * Save this card's extra prices for one service level, all in one go. A number
 * sets this customer's price; null removes it, so the service goes back to its
 * standard price. Deleting the row rather than storing a null keeps "same as
 * standard" to a single representation, so a later change to the catalogue
 * default reaches this card as it should.
 *
 * Everything is checked before anything is written, and the writes share one
 * transaction: a dialog full of prices either saves or it does not.
 */
export async function putServices(cardId: string, input: PutCardServicesInput) {
  await cardOr404(cardId);
  await serviceLevelOr400(input.serviceLevelId);

  const ids = input.prices.map((p) => p.additionalServiceId);
  const found = await repo.findAdditionalServicesByIds(ids);
  if (found.length !== new Set(ids).size) {
    const known = new Set(found.map((s) => s.id));
    const missing = ids.filter((id) => !known.has(id)).length;
    throw AppError.badRequest(
      missing === 1
        ? 'One of those additional services does not exist'
        : `${missing} of those additional services do not exist`,
    );
  }

  await repo.putCardServices(cardId, input.serviceLevelId, input.prices);
  return servicesFor(cardId, input.serviceLevelId);
}

/**
 * Take a service level off this card: its rates into every zone and its extra
 * prices go together, in one transaction. Removing a level the card never
 * carried removes nothing and is not an error.
 */
export async function removeServiceLevel(cardId: string, serviceLevelId: string) {
  await cardOr404(cardId);
  return repo.deleteServiceLevelFromCard(cardId, serviceLevelId);
}

/* ------------------------------------------------------------------ quote */

/*
 * Pricing a hypothetical job against one card.
 *
 * Nothing is written and nothing is reserved — this answers "what would this
 * cost", which is a question an operator asks out loud a dozen times a day.
 *
 * Two kinds of "no" live here and they are deliberately different. A missing
 * service level is a **400**: the caller sent an id for something that does not
 * exist. A postcode outside the card's zone list, or a level and zone the card
 * never priced, comes back **200 with `ok: false` and a sentence** — it is a real
 * answer about the price book, not a malformed request, and job pricing will
 * need exactly that distinction the day it can leave an order unpriced.
 */
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export interface QuoteLine {
  key: string;
  label: string;
  /** The working behind the number, e.g. "412 km, 50 free x 1.85". */
  detail: string | null;
  amount: number;
}

function stopProblem(where: 'Pickup' | 'Delivery', raw: string, reason: string, listName: string) {
  return reason === 'INVALID_POSTAL_CODE'
    ? `${where} postcode "${raw}" is not a Canadian postcode`
    : `${where} postcode "${raw}" is not in the "${listName}" zone list`;
}

export async function quoteRateCard(cardId: string, input: QuoteInput) {
  const card = await cardOr404(cardId);
  const serviceLevel = await serviceLevelOr400(input.serviceLevelId);

  const warnings: string[] = [];
  const on = input.on ?? new Date();
  // Compare whole business days: validFrom/validTo are calendar days, so a
  // moment late on the last day must still count as that day.
  const onDay = businessToday(on);
  if (!card.active) {
    warnings.push('This card is disabled, so a live job would not be priced from it.');
  } else if (onDay < card.validFrom || onDay > card.validTo) {
    warnings.push(
      `This card only covers ${dayOf(card.validFrom)} to ${dayOf(card.validTo)}, so it would not apply on ${businessDate(on)}.`,
    );
  }

  /*
   * Only the destination decides the price. A pickup postcode is still resolved
   * when one is given, because seeing which zone a collection fell in is useful
   * on the receipt — but nothing is looked up with it, and a job collected
   * outside every zone prices perfectly well.
   */
  const to = await zones.resolveZoneLoose(card.zoneListId, input.deliveryPostalCode);
  const from = input.pickupPostalCode
    ? await zones.resolveZoneLoose(card.zoneListId, input.pickupPostalCode)
    : null;

  const head = {
    card: {
      id: card.id,
      name: card.name,
      client: card.client,
      zoneList: card.zoneList,
      validFrom: card.validFrom,
      validTo: card.validTo,
      active: card.active,
      currency: card.currency,
    },
    serviceLevel,
    from: from && from.ok ? { ...from, input: input.pickupPostalCode as string } : null,
    to: to.ok ? { ...to, input: input.deliveryPostalCode } : null,
    warnings,
  };

  if (!to.ok) {
    return {
      ...head,
      ok: false,
      problem: stopProblem('Delivery', input.deliveryPostalCode, to.reason, card.zoneList.name),
      rate: null,
      lines: [],
      subTotal: 0,
      total: 0,
    };
  }

  /*
   * One exact row: this card, this service level, the delivery zone. There is
   * no fallback to a near miss — a rate the card does not hold is a price
   * nobody agreed to, so the job is reported as unpriced instead.
   */
  const rate = await repo.findRateByRoute({
    rateCardId: card.id,
    serviceLevelId: serviceLevel.id,
    toZoneId: to.zoneId,
  });

  if (!rate || !rate.active) {
    return {
      ...head,
      ok: false,
      problem: `This card has no rate to ${to.zoneName} on ${serviceLevel.name}`,
      rate: null,
      lines: [],
      subTotal: 0,
      total: 0,
    };
  }

  const priced = toRateDto(rate);
  const lines: QuoteLine[] = [{ key: 'base', label: 'Base rate', detail: null, amount: priced.baseRate }];

  const billableKm = Math.max(0, input.distanceKm - priced.freeKm);
  lines.push({
    key: 'distance',
    label: 'Distance',
    detail: `${input.distanceKm} km, ${priced.freeKm} free x ${priced.ratePerKm}`,
    amount: round2(billableKm * priced.ratePerKm),
  });

  // `waitMinutes` is pickup and delivery waiting already added together, so the
  // free minutes come off once for the whole job, not once per stop.
  const billableMinutes = Math.max(0, input.waitMinutes - priced.freeWaitMinutes);
  lines.push({
    key: 'waiting',
    label: 'Waiting',
    detail: `${input.waitMinutes} min, ${priced.freeWaitMinutes} free x ${priced.waitRatePerMinute}`,
    amount: round2(billableMinutes * priced.waitRatePerMinute),
  });

  if (input.additionalServiceIds.length > 0) {
    // Extras are priced for the job's own service level: this customer's price
    // on that level where the card sets one, the standard price otherwise.
    const available = await servicesFor(card.id, serviceLevel.id);
    for (const id of new Set(input.additionalServiceIds)) {
      const svc = available.find((s) => s.id === id);
      if (!svc) {
        warnings.push('One of the chosen extras is not on this card and was left out.');
        continue;
      }
      // A charge nobody has priced is listed at zero rather than dropped: the
      // operator asked for it, and a silent omission reads as "it is free".
      if (svc.effective.rate === null) {
        warnings.push(`"${svc.name}" has no price on this card or in the catalogue.`);
      }
      lines.push({
        key: `service:${svc.id}`,
        label: svc.name,
        detail: svc.override ? "this customer's price" : 'standard price',
        amount: svc.effective.rate ?? 0,
      });
    }
  }

  /*
   * The levy rides on the carriage only — base, distance and waiting, which is
   * what the invoice calls the Base Price. The additional services sit outside
   * it: they are already quoted at an agreed price, and levying them would
   * charge a percentage on a number the customer reads as final.
   */
  const levyPct = Number(card.levyPct);
  if (levyPct > 0) {
    const basePrice = round2(
      lines
        .filter((l) => l.key === 'base' || l.key === 'distance' || l.key === 'waiting')
        .reduce((sum, l) => sum + l.amount, 0),
    );
    lines.push({
      key: 'levy',
      label: `Levy ${levyPct}%`,
      detail: `${levyPct}% of ${basePrice.toFixed(2)} base price`,
      amount: round2((basePrice * levyPct) / 100),
    });
  }

  /*
   * Tax rides on everything above it — carriage, extras and levy alike — which
   * is the one place the ladder stops being additive and starts compounding.
   * Last, therefore, and never levied upon in return.
   */
  const taxPct = Number(input.taxPct ?? 0);
  const subTotal = round2(lines.reduce((sum, l) => sum + l.amount, 0));
  if (taxPct > 0) {
    lines.push({
      key: 'tax',
      label: 'Tax',
      detail: `${taxPct}% of ${subTotal.toFixed(2)} sub total`,
      amount: round2((subTotal * taxPct) / 100),
    });
  }

  return {
    ...head,
    ok: true,
    problem: null,
    rate: priced,
    /** The matched rate's free waiting, so an invoice line can show what was waived. */
    freeWaitMinutes: priced.freeWaitMinutes,
    lines,
    subTotal,
    total: round2(lines.reduce((sum, l) => sum + l.amount, 0)),
  };
}

export async function deleteRouteRate(cardId: string, rateId: string) {
  await cardOr404(cardId);
  const rate = await repo.findRateById(cardId, rateId);
  if (!rate) throw AppError.notFound('Rate not found');
  await repo.deleteRate(rateId, cardId, rate.serviceLevel.id);
}
