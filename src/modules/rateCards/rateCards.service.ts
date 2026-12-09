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
import type { ZoneResolution } from '../zones/zones.service.js';

/*
 * A rate card is a price book over one zone list, for one window of dates, that
 * any number of customers can share (through rate_card_clients). Inside it, a
 * price is found by three things only: this card, the job's service level, and
 * the zone the delivery postcode falls in.
 *
 * Three rules are worth stating because they are easy to "improve" by mistake:
 *
 *   - Only the delivery zone decides the price. Where the job was collected
 *     and what it carries play no part in finding the rate, and there is no
 *     fallback to "some other rate that looks close" inside a card: either the
 *     card prices that level into that zone or the card does not price the job.
 *   - A customer may not be on two active cards whose dates overlap. The
 *     database enforces it with an exclusion constraint on the link table; the
 *     checks below exist so the operator is told which customer and which card
 *     are in the way.
 *   - There is exactly one Generic card, seeded by the database. It prices any
 *     job its customer's own card cannot, so it never has customers of its own,
 *     and it is deactivated rather than deleted.
 */

/** Decimal to a plain number for JSON. Via the string, so no Decimal API leaks. */
const num = (d: Prisma.Decimal) => Number(d.toString());

/** A calendar day as the API speaks it: YYYY-MM-DD. */
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

const NO_ZONE_LIST = 'Choose a zone list for this card first.';
const GENERIC_NO_CUSTOMERS =
  "The Generic card applies to every customer without a matching card; customers can't be added to it.";
const GENERIC_NO_DELETE = "The Generic rate card can't be deleted. Deactivate it instead.";

function toCardDto(row: repo.CardRow) {
  return {
    id: row.id,
    name: row.name,
    /** Every customer sharing this card, by name. Empty for the Generic card. */
    clients: row.clients.map((link) => link.client),
    /** Null until one is chosen; no rate or service can be written before that. */
    zoneList: row.zoneList,
    isGeneric: row.isGeneric,
    /** Bumped by the database whenever anything that could change a price changes. */
    revision: row.revision,
    validFrom: row.validFrom,
    validTo: row.validTo,
    currency: row.currency,
    active: row.active,
    memo: row.memo,
    // Prisma hands Decimal back as an object; the API has always spoken numbers.
    levyPct: Number(row.levyPct),
    rateCount: row._count.rates,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export type RateCardDto = ReturnType<typeof toCardDto>;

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

/**
 * The card, every zone rate on it, and every additional service added to any
 * of its service levels — the whole editor in one read.
 */
export async function getRateCard(id: string) {
  const card = await cardOr404(id);
  const [rates, services] = await Promise.all([
    repo.listRates(id, {}),
    repo.listCardLevelServices(id),
  ]);
  return {
    ...toCardDto(card),
    rates: rates.map(toRateDto),
    services: services.map(toCardLevelServiceDto),
  };
}

type CardSpan = { id: string; name: string; validFrom: Date; validTo: Date };

/** The 409 for a customer who is already on another active card for these dates. */
function overlapConflict(customerName: string, clash: CardSpan) {
  return AppError.conflict(
    `${customerName} already has an active rate card for these dates: ${clash.name} (${dayOf(clash.validFrom)} – ${dayOf(clash.validTo)}).`,
    { conflictCardId: clash.id, conflictCardName: clash.name },
  );
}

/** Refuse when any of these customers is already on another active card for these dates. */
async function assertNoOverlap(
  clientIds: string[],
  validFrom: Date,
  validTo: Date,
  exceptCardId?: string,
) {
  if (clientIds.length === 0) return;
  const clash = await repo.findOverlappingLink(clientIds, validFrom, validTo, exceptCardId);
  if (clash) throw overlapConflict(clash.client.name, clash.rateCard);
}

/**
 * Run a write the exclusion constraint may refuse. The checks above normally
 * get there first; this covers the race they can lose. The database's refusal
 * becomes the same friendly 409 when the clash can still be named, and a plain
 * one when it cannot. Any other failure passes through untouched.
 */
async function withOverlapBackstop<T>(
  write: () => Promise<T>,
  clientIds: string[],
  validFrom: Date,
  validTo: Date,
  exceptCardId?: string,
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (!repo.isOverlapViolation(err)) throw err;
    await assertNoOverlap(clientIds, validFrom, validTo, exceptCardId);
    throw AppError.conflict(
      'A customer on this card already has an active rate card for these dates.',
    );
  }
}

const linkedClientIds = (card: repo.CardRow) => card.clients.map((link) => link.client.id);

/**
 * A new card, with any customers it starts with. Neither the customers nor
 * the zone list are required: a card can be drafted first and filled in after.
 * A new card is active, so each customer on it must be free for its dates.
 */
export async function createRateCard(input: CreateRateCardInput): Promise<RateCardDto> {
  const clientIds = [...new Set(input.clientIds ?? [])];
  if (clientIds.length > 0) {
    const found = await repo.findClientsByIds(clientIds);
    const missing = clientIds.length - found.length;
    if (missing > 0) {
      throw AppError.badRequest(
        missing === 1 ? 'That customer does not exist' : `${missing} of those customers do not exist`,
      );
    }
  }

  const zoneListId = input.zoneListId ?? null;
  if (zoneListId !== null) {
    const zoneList = await repo.findZoneListById(zoneListId);
    if (!zoneList) throw AppError.badRequest('That zone list does not exist');
  }

  await assertNoOverlap(clientIds, input.validFrom, input.validTo);

  const created = await withOverlapBackstop(
    () =>
      repo.createCard(
        {
          name: input.name,
          zoneListId,
          validFrom: input.validFrom,
          validTo: input.validTo,
          ...(input.memo !== undefined ? { memo: input.memo } : {}),
          ...(input.levyPct !== undefined ? { levyPct: input.levyPct } : {}),
        },
        clientIds,
      ),
    clientIds,
    input.validFrom,
    input.validTo,
  );
  return toCardDto(created);
}

export async function updateRateCard(id: string, input: UpdateRateCardInput): Promise<RateCardDto> {
  const existing = await cardOr404(id);

  const validFrom = input.validFrom ?? existing.validFrom;
  const validTo = input.validTo ?? existing.validTo;
  if (validTo < validFrom) {
    throw AppError.badRequest('The expiry date cannot be before the effective date');
  }

  // Re-check every customer on the card whenever its window moves or it is
  // being switched back on: the database copies both onto each customer's link.
  const clientIds = linkedClientIds(existing);
  const movedOrRevived =
    input.validFrom !== undefined || input.validTo !== undefined || input.active === true;
  if (movedOrRevived && (input.active ?? existing.active)) {
    await assertNoOverlap(clientIds, validFrom, validTo, id);
  }

  const zoneListChanges =
    input.zoneListId !== undefined && input.zoneListId !== existing.zoneListId;
  if (zoneListChanges) {
    if (existing._count.rates > 0) {
      throw AppError.conflict(
        'This card already prices routes, so its zone list cannot be changed; clear the rates first',
      );
    }
    if (input.zoneListId) {
      const zoneList = await repo.findZoneListById(input.zoneListId);
      if (!zoneList) throw AppError.badRequest('That zone list does not exist');
    }
  }

  const data: Prisma.RateCardUpdateInput = {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(zoneListChanges
      ? {
          zoneList: input.zoneListId
            ? { connect: { id: input.zoneListId } }
            : { disconnect: true },
        }
      : {}),
    ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
    ...(input.validTo !== undefined ? { validTo: input.validTo } : {}),
    ...(input.memo !== undefined ? { memo: input.memo } : {}),
    ...(input.active !== undefined ? { active: input.active } : {}),
    ...(input.levyPct !== undefined ? { levyPct: input.levyPct } : {}),
  };

  return toCardDto(
    await withOverlapBackstop(() => repo.updateCard(id, data), clientIds, validFrom, validTo, id),
  );
}

export async function deleteRateCard(id: string) {
  const card = await cardOr404(id);
  // The Generic card is the price of last resort; switching it off is how it
  // stops pricing. The database refuses the delete too.
  if (card.isGeneric) throw AppError.conflict(GENERIC_NO_DELETE);

  // Deactivate-instead, the same rule as service levels: a card that has
  // priced jobs, or would price its customers' delivered jobs still waiting to
  // be invoiced, is billing history. Disabling it stops it pricing anything new
  // and keeps every link intact; deleting is only for a card nothing used.
  const { invoiceLines, unbilledJobs } = await repo.countCardUsage({
    id: card.id,
    clientIds: linkedClientIds(card),
    validFrom: card.validFrom,
    validTo: card.validTo,
  });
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
  // Rates, the additional services added to its levels, and its customer links
  // cascade with the card.
  await repo.deleteCard(id);
}

/* -------------------------------------------------------------- customers */

/**
 * Put one customer on a card. Asking for a customer who is already on it
 * changes nothing and is not an error. While the card is active the customer
 * must not be on another active card for any of its days; an inactive card
 * takes anyone, and is checked again the day it is switched on.
 */
export async function addClientToCard(cardId: string, clientId: string): Promise<RateCardDto> {
  const card = await cardOr404(cardId);
  if (card.isGeneric) throw AppError.badRequest(GENERIC_NO_CUSTOMERS);

  const client = await repo.findClientById(clientId);
  if (!client) throw AppError.badRequest('That customer does not exist');

  if (card.clients.some((link) => link.client.id === clientId)) return toCardDto(card);

  if (card.active) {
    const clash = await repo.findOverlappingCard(clientId, card.validFrom, card.validTo, card.id);
    if (clash) throw overlapConflict(client.name, clash);
  }

  await withOverlapBackstop(
    () => repo.addClientLink(card.id, clientId),
    [clientId],
    card.validFrom,
    card.validTo,
    card.id,
  );
  return toCardDto(await cardOr404(cardId));
}

/**
 * Take one customer off a card. Their jobs are priced from whatever card then
 * applies to them — another card of theirs, or the Generic one — the next time
 * they are priced; invoices already issued keep the card they were priced from.
 */
export async function removeClientFromCard(cardId: string, clientId: string): Promise<RateCardDto> {
  await cardOr404(cardId);
  const removed = await repo.removeClientLink(cardId, clientId);
  if (removed === 0) throw AppError.notFound('That customer is not on this rate card');
  return toCardDto(await cardOr404(cardId));
}

/* ------------------------------------------------------------------ rates */

export async function listRouteRates(cardId: string, q: ListRatesQuery) {
  await cardOr404(cardId);
  const rows = await repo.listRates(cardId, {
    ...(q.serviceLevelId ? { serviceLevelId: q.serviceLevelId } : {}),
  });
  return rows.map(toRateDto);
}

/** The card's zone list, or a 400: nothing can be priced into zones that do not exist yet. */
function zoneListOf(card: repo.CardRow): string {
  if (!card.zoneListId) throw AppError.badRequest(NO_ZONE_LIST);
  return card.zoneListId;
}

export async function putRouteRate(cardId: string, input: PutRouteRateInput) {
  const card = await cardOr404(cardId);
  const zoneListId = zoneListOf(card);

  const serviceLevel = await repo.findServiceLevelById(input.serviceLevelId);
  if (!serviceLevel) throw AppError.badRequest('That service level does not exist');

  // The zone must come from THIS card's list. A zone off another customer's map
  // would price a destination that this card's own screen cannot even display.
  const found = await repo.countZonesInList(zoneListId, [input.toZoneId]);
  if (found !== 1) {
    throw AppError.badRequest(`That zone must belong to "${card.zoneList?.name ?? 'this card\'s zone list'}"`);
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
    /**
     * Null when the service is not added to this service level on this card,
     * so a tick on an order charges its standard price.
     */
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
export async function servicesFor(cardId: string, serviceLevelId: string) {
  const rows = await repo.listServicesForCard(cardId, serviceLevelId);
  return rows.map(toServiceDto);
}

/** An after-hours range as the API speaks it: the five fields, together. */
export interface AfterHoursDto {
  weekdayFrom: string | null;
  weekdayTo: string | null;
  weekendFrom: string | null;
  weekendTo: string | null;
  weekendAllDay: boolean;
}

/**
 * One additional service added to one service level on this card. `rate` is
 * this customer's price on that level. `hours` is the level's own after-hours
 * range — After Hour Charge only — and null means "the standard times", which
 * are the ones on `additionalService.hours`.
 */
export interface CardLevelServiceDto {
  id: string;
  serviceLevelId: string;
  additionalService: {
    id: string;
    name: string;
    trigger: repo.CardLevelServiceRow['additionalService']['trigger'];
    defaultRate: number | null;
    hours: AfterHoursDto;
  };
  rate: number;
  hours: AfterHoursDto | null;
}

function hoursOf(row: AfterHoursDto): AfterHoursDto {
  return {
    weekdayFrom: row.weekdayFrom,
    weekdayTo: row.weekdayTo,
    weekendFrom: row.weekendFrom,
    weekendTo: row.weekendTo,
    weekendAllDay: row.weekendAllDay,
  };
}

/** True when a range sets nothing at all, which means "use the standard times". */
const isBlank = (h: AfterHoursDto) =>
  h.weekdayFrom === null &&
  h.weekdayTo === null &&
  h.weekendFrom === null &&
  h.weekendTo === null &&
  !h.weekendAllDay;

function toCardLevelServiceDto(row: repo.CardLevelServiceRow): CardLevelServiceDto {
  const own = hoursOf(row);
  return {
    id: row.id,
    serviceLevelId: row.serviceLevelId,
    additionalService: {
      id: row.additionalService.id,
      name: row.additionalService.name,
      trigger: row.additionalService.trigger,
      defaultRate: maybe(row.additionalService.defaultRate),
      hours: hoursOf(row.additionalService),
    },
    rate: num(row.rate),
    hours: isBlank(own) ? null : own,
  };
}

type PutServiceHours = PutCardServicesInput['services'][number]['hours'];

/**
 * A level's own after-hours range, ready to store, or null for "the standard
 * times". A range with nothing set counts as null, so "standard" has one
 * representation. A weekend that is after hours all day has no weekend range —
 * the database refuses both at once — so the pair is cleared rather than kept.
 */
function ownHours(hours: PutServiceHours): AfterHoursDto | null {
  if (!hours) return null;
  const allDay = hours.weekendAllDay;
  const h: AfterHoursDto = {
    weekdayFrom: hours.weekdayFrom,
    weekdayTo: hours.weekdayTo,
    weekendFrom: allDay ? null : hours.weekendFrom,
    weekendTo: allDay ? null : hours.weekendTo,
    weekendAllDay: allDay,
  };
  return isBlank(h) ? null : h;
}

const NO_HOURS: AfterHoursDto = {
  weekdayFrom: null,
  weekdayTo: null,
  weekendFrom: null,
  weekendTo: null,
  weekendAllDay: false,
};

async function serviceLevelOr400(serviceLevelId: string) {
  const level = await repo.findServiceLevelById(serviceLevelId);
  if (!level) throw AppError.badRequest('That service level does not exist');
  return level;
}

/**
 * Every live additional service with what this customer pays for it on one
 * service level. Additional services are added per level, so there is no
 * card-wide list.
 */
export async function listServices(cardId: string, serviceLevelId: string) {
  await cardOr404(cardId);
  await serviceLevelOr400(serviceLevelId);
  return servicesFor(cardId, serviceLevelId);
}

/**
 * Replace the additional services added to one service level on this card.
 * Each listed service is added at this customer's price (and, for the After
 * Hour Charge only, the level's own after-hours range); any service on the
 * level that is not listed is taken off it, and so charges its standard price
 * again when ticked on an order. An empty list takes every one off.
 *
 * Everything is checked before anything is written, and the writes share one
 * transaction: the dialog either saves or it does not.
 */
export async function putServices(
  cardId: string,
  input: PutCardServicesInput,
): Promise<CardLevelServiceDto[]> {
  zoneListOf(await cardOr404(cardId));
  await serviceLevelOr400(input.serviceLevelId);

  const ids = input.services.map((s) => s.additionalServiceId);
  const found = ids.length > 0 ? await repo.findAdditionalServicesByIds(ids) : [];
  const byId = new Map(found.map((s) => [s.id, s]));
  const missing = ids.filter((id) => !byId.has(id)).length;
  if (missing > 0) {
    throw AppError.badRequest(
      missing === 1
        ? 'One of those additional services does not exist'
        : `${missing} of those additional services do not exist`,
    );
  }

  const rows: repo.CardLevelServiceWrite[] = input.services.map((s) => {
    const hours = ownHours(s.hours);
    if (hours && byId.get(s.additionalServiceId)?.trigger !== 'AFTER_HOURS') {
      throw AppError.badRequest('Only the After Hour Charge has its own times');
    }
    return { additionalServiceId: s.additionalServiceId, rate: s.rate, ...(hours ?? NO_HOURS) };
  });

  await repo.putCardServices(cardId, input.serviceLevelId, rows);
  const saved = await repo.listCardLevelServices(cardId, input.serviceLevelId);
  return saved.map(toCardLevelServiceDto);
}

/**
 * Take a service level off this card: its rates into every zone and its
 * additional services go together, in one transaction. Removing a level the
 * card never carried removes nothing and is not an error.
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

/**
 * Why a card did not price a job, in the words quotes and invoices use. Only
 * INVALID_POSTCODE is about the job itself; the other two are about the card,
 * so a caller may try another card (the Generic one) on them.
 */
export type CardNoMatchReason = 'INVALID_POSTCODE' | 'POSTCODE_NOT_IN_ZONE' | 'NO_RATE_FOR_LEVEL';

/** The four numbers that price distance and waiting on the matched rate. */
export interface RateTerms {
  freeKm: number;
  ratePerKm: number;
  freeWaitMinutes: number;
  waitRatePerMinute: number;
}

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
   *
   * A card with no zone list yet has no zones, so no postcode is in them: the
   * same answer as a postcode outside the list, not a crash.
   */
  const zoneListId = card.zoneListId;
  const to: ZoneResolution | { ok: false; reason: 'NO_ZONE_LIST' } = zoneListId
    ? await zones.resolveZoneLoose(zoneListId, input.deliveryPostalCode)
    : { ok: false, reason: 'NO_ZONE_LIST' };
  const from =
    zoneListId && input.pickupPostalCode
      ? await zones.resolveZoneLoose(zoneListId, input.pickupPostalCode)
      : null;

  const head = {
    card: {
      id: card.id,
      name: card.name,
      /** A card may be shared, or (the Generic one) have no customers at all. */
      clients: card.clients.map((link) => link.client),
      isGeneric: card.isGeneric,
      revision: card.revision,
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

  const unpriced = (reason: CardNoMatchReason, problem: string) => ({
    ...head,
    ok: false as const,
    reason,
    problem,
    rate: null,
    terms: null,
    lines: [] as QuoteLine[],
    subTotal: 0,
    total: 0,
  });

  if (!to.ok) {
    if (to.reason === 'NO_ZONE_LIST') {
      return unpriced(
        'POSTCODE_NOT_IN_ZONE',
        `This card has no zone list yet, so delivery postcode "${input.deliveryPostalCode}" is not in any of its zones`,
      );
    }
    return unpriced(
      to.reason === 'INVALID_POSTAL_CODE' ? 'INVALID_POSTCODE' : 'POSTCODE_NOT_IN_ZONE',
      stopProblem('Delivery', input.deliveryPostalCode, to.reason, card.zoneList?.name ?? ''),
    );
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
    return unpriced(
      'NO_RATE_FOR_LEVEL',
      `This card has no rate to ${to.zoneName} on ${serviceLevel.name}`,
    );
  }

  const priced = toRateDto(rate);
  const terms: RateTerms = {
    freeKm: priced.freeKm,
    ratePerKm: priced.ratePerKm,
    freeWaitMinutes: priced.freeWaitMinutes,
    waitRatePerMinute: priced.waitRatePerMinute,
  };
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
    // Additional services are priced for the job's own service level: this
    // customer's price where the level has added the service, the standard
    // price otherwise.
    const available = await servicesFor(card.id, serviceLevel.id);
    for (const id of new Set(input.additionalServiceIds)) {
      const svc = available.find((s) => s.id === id);
      if (!svc) {
        warnings.push('One of the chosen additional services is no longer active and was left out.');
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
   * Tax rides on everything above it — carriage, additional services and levy
   * alike — which is the one place the ladder stops being additive and starts
   * compounding.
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
    ok: true as const,
    reason: null,
    problem: null,
    rate: priced,
    /** The matched rate's distance and waiting terms, for an invoice line to keep. */
    terms,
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
  // Only this one price goes: a level stays on the card while it still has
  // additional services. Taking the whole level off is removeServiceLevel.
  await repo.deleteRate(rateId);
}
