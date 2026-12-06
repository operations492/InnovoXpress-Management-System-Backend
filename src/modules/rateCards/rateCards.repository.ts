import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { dayOf, endOfBusinessDay, startOfBusinessDay } from '../../utils/businessTime.js';

export const cardSelect = {
  id: true,
  name: true,
  clientId: true,
  zoneListId: true,
  validFrom: true,
  validTo: true,
  currency: true,
  active: true,
  memo: true,
  levyPct: true,
  createdAt: true,
  updatedAt: true,
  client: { select: { id: true, name: true, code: true } },
  zoneList: { select: { id: true, name: true } },
  _count: { select: { rates: true } },
} satisfies Prisma.RateCardSelect;

export type CardRow = Prisma.RateCardGetPayload<{ select: typeof cardSelect }>;

export const rateSelect = {
  id: true,
  serviceLevelId: true,
  toZoneId: true,
  baseRate: true,
  freeKm: true,
  ratePerKm: true,
  freeWaitMinutes: true,
  waitRatePerMinute: true,
  active: true,
  updatedAt: true,
  serviceLevel: { select: { id: true, name: true } },
  toZone: { select: { id: true, name: true } },
} satisfies Prisma.RouteRateSelect;

export type RateRow = Prisma.RouteRateGetPayload<{ select: typeof rateSelect }>;

/* ------------------------------------------------------------------ cards */

export function listCards(clientId: string | undefined, includeInactive: boolean): Promise<CardRow[]> {
  return prisma.rateCard.findMany({
    where: {
      ...(clientId ? { clientId } : {}),
      ...(includeInactive ? {} : { active: true }),
    },
    select: cardSelect,
    orderBy: [{ validFrom: 'desc' }, { name: 'asc' }],
  });
}

export function findCardById(id: string): Promise<CardRow | null> {
  return prisma.rateCard.findUnique({ where: { id }, select: cardSelect });
}

/**
 * Another active card for the same customer whose dates touch these.
 *
 * Inclusive on both ends, matching the exclusion constraint in the database:
 * a card ending on the 31st and one starting on the 31st overlap on that day,
 * and "which price applied" must never have two answers.
 */
export function findOverlappingCard(
  clientId: string,
  validFrom: Date,
  validTo: Date,
  exceptId?: string,
) {
  return prisma.rateCard.findFirst({
    where: {
      clientId,
      active: true,
      validFrom: { lte: validTo },
      validTo: { gte: validFrom },
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    select: { id: true, name: true, validFrom: true, validTo: true },
  });
}

export function createCard(data: Prisma.RateCardUncheckedCreateInput): Promise<CardRow> {
  return prisma.rateCard.create({ data, select: cardSelect });
}

export function updateCard(id: string, data: Prisma.RateCardUpdateInput): Promise<CardRow> {
  return prisma.rateCard.update({ where: { id }, data, select: cardSelect });
}

export function deleteCard(id: string) {
  return prisma.rateCard.delete({ where: { id }, select: { id: true } });
}

/**
 * What still depends on a card, for the delete guard:
 *  - `invoiceLines`: jobs already priced from it (their invoice keeps the money,
 *    but would lose which card it came from);
 *  - `unbilledJobs`: this customer's delivered, not-yet-invoiced jobs whose
 *    delivery falls inside the card's dates — the ones it would price next.
 * `validTo` is a date, so the window runs to the end of that day.
 */
export async function countCardUsage(card: {
  id: string;
  clientId: string;
  validFrom: Date;
  validTo: Date;
}) {
  // The card's days are business days: from 00:00 on validFrom to the last
  // moment of validTo, in BUSINESS_TIME_ZONE.
  const start = startOfBusinessDay(dayOf(card.validFrom));
  const end = endOfBusinessDay(dayOf(card.validTo));
  const [invoiceLines, unbilledJobs] = await Promise.all([
    prisma.invoiceLine.count({ where: { rateCardId: card.id } }),
    prisma.consignment.count({
      where: {
        clientId: card.clientId,
        status: 'DELIVERED',
        invoiceLine: null,
        deliveredAt: { gte: start, lte: end },
      },
    }),
  ]);
  return { invoiceLines, unbilledJobs };
}

/* ------------------------------------------------------------------ rates */

export function listRates(
  rateCardId: string,
  filter: { serviceLevelId?: string },
): Promise<RateRow[]> {
  return prisma.routeRate.findMany({
    where: {
      rateCardId,
      ...(filter.serviceLevelId ? { serviceLevelId: filter.serviceLevelId } : {}),
    },
    select: rateSelect,
    orderBy: [{ toZone: { name: 'asc' } }],
  });
}

export function findRateById(rateCardId: string, rateId: string): Promise<RateRow | null> {
  return prisma.routeRate.findFirst({ where: { id: rateId, rateCardId }, select: rateSelect });
}

/**
 * Write one cell. An upsert rather than a create, because the grid is edited by
 * typing over whatever is already in the box — the operator is not told to
 * delete the old price first, and should not be.
 */
export function upsertRate(
  key: {
    rateCardId: string;
    serviceLevelId: string;
    toZoneId: string;
  },
  values: {
    baseRate: number;
    freeKm: number;
    ratePerKm: number;
    freeWaitMinutes: number;
    waitRatePerMinute: number;
  },
): Promise<RateRow> {
  return prisma.routeRate.upsert({
    where: {
      rateCardId_serviceLevelId_toZoneId: key,
    },
    create: { ...key, ...values },
    update: { ...values, active: true },
    select: rateSelect,
  });
}

/**
 * The one row that prices a job into this zone on this service level, or
 * nothing. What the job carries plays no part: there is exactly one answer.
 */
export function findRateByRoute(key: {
  rateCardId: string;
  serviceLevelId: string;
  toZoneId: string;
}): Promise<RateRow | null> {
  return prisma.routeRate.findUnique({
    where: { rateCardId_serviceLevelId_toZoneId: key },
    select: rateSelect,
  });
}

/**
 * Delete one zone price, and nothing else. A level stays on the card while it
 * still has additional services; taking the whole level off is
 * `deleteServiceLevelFromCard`.
 */
export function deleteRate(rateId: string) {
  return prisma.routeRate.delete({ where: { id: rateId }, select: { id: true } });
}

/**
 * Take one service level off a card: its rates and its additional services
 * together, in one transaction, so the card is never left with half a level.
 */
export async function deleteServiceLevelFromCard(
  rateCardId: string,
  serviceLevelId: string,
): Promise<{ rates: number; services: number }> {
  const [rates, services] = await prisma.$transaction([
    prisma.routeRate.deleteMany({ where: { rateCardId, serviceLevelId } }),
    prisma.rateCardService.deleteMany({ where: { rateCardId, serviceLevelId } }),
  ]);
  return { rates: rates.count, services: services.count };
}

/* ------------------------------------------------- additional services */

/** The five after-hours fields, as stored on both the service and a card row. */
const hoursSelect = {
  weekdayFrom: true,
  weekdayTo: true,
  weekendFrom: true,
  weekendTo: true,
  weekendAllDay: true,
} as const;

/**
 * One additional service added to one service level on a card: this customer's
 * price, the level's own after-hours range (After Hour Charge only), and the
 * service itself with its standard price and standard times beside them.
 */
export const cardLevelServiceSelect = {
  id: true,
  serviceLevelId: true,
  rate: true,
  ...hoursSelect,
  additionalService: {
    select: {
      id: true,
      name: true,
      trigger: true,
      defaultRate: true,
      ...hoursSelect,
    },
  },
} satisfies Prisma.RateCardServiceSelect;

export type CardLevelServiceRow = Prisma.RateCardServiceGetPayload<{
  select: typeof cardLevelServiceSelect;
}>;

/**
 * Every additional service added to a level on this card — all levels, or one —
 * ordered by service level name, then by the service's own list order.
 */
export function listCardLevelServices(
  rateCardId: string,
  serviceLevelId?: string,
): Promise<CardLevelServiceRow[]> {
  return prisma.rateCardService.findMany({
    where: { rateCardId, ...(serviceLevelId ? { serviceLevelId } : {}) },
    select: cardLevelServiceSelect,
    orderBy: [
      { serviceLevel: { name: 'asc' } },
      { additionalService: { sortOrder: 'asc' } },
      { additionalService: { name: 'asc' } },
    ],
  });
}

/**
 * Every live additional service, with this card's price on this service level
 * attached where the level has added it. One query rather than two lists the
 * caller has to stitch together.
 */
export function listServicesForCard(rateCardId: string, serviceLevelId: string) {
  return prisma.additionalService.findMany({
    where: { active: true },
    select: {
      id: true,
      name: true,
      sortOrder: true,
      defaultRate: true,
      trigger: true,
      cardServices: {
        where: { rateCardId, serviceLevelId },
        select: { id: true, rate: true },
      },
    },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
}

export type ServiceForCardRow = Awaited<ReturnType<typeof listServicesForCard>>[number];

/** One row of a level's list, ready to write: the five hours fields always set. */
export interface CardLevelServiceWrite {
  additionalServiceId: string;
  rate: number;
  weekdayFrom: string | null;
  weekdayTo: string | null;
  weekendFrom: string | null;
  weekendTo: string | null;
  weekendAllDay: boolean;
}

/**
 * Replace the additional services added to one level on one card, in one
 * transaction: anything on the level that is not in the list is deleted, and
 * every listed service is created or overwritten with its price and hours. An
 * empty list empties the level. All of it lands or none of it does.
 */
export async function putCardServices(
  rateCardId: string,
  serviceLevelId: string,
  rows: CardLevelServiceWrite[],
): Promise<void> {
  const keep = rows.map((r) => r.additionalServiceId);
  await prisma.$transaction([
    // `notIn: []` matches every row, which is exactly "an empty list empties the level".
    prisma.rateCardService.deleteMany({
      where: { rateCardId, serviceLevelId, additionalServiceId: { notIn: keep } },
    }),
    ...rows.map(({ additionalServiceId, ...values }) =>
      prisma.rateCardService.upsert({
        where: {
          rateCardId_serviceLevelId_additionalServiceId: {
            rateCardId,
            serviceLevelId,
            additionalServiceId,
          },
        },
        create: { rateCardId, serviceLevelId, additionalServiceId, ...values },
        update: values,
        select: { id: true },
      }),
    ),
  ]);
}

/** Which of these additional service ids exist at all, and what decides each. */
export function findAdditionalServicesByIds(ids: string[]) {
  return prisma.additionalService.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, active: true, trigger: true },
  });
}

/* --------------------------------------------------------- referenced rows */

export function findClientById(id: string) {
  return prisma.client.findUnique({ where: { id }, select: { id: true, name: true, active: true } });
}

export function findZoneListById(id: string) {
  return prisma.zoneList.findUnique({ where: { id }, select: { id: true, name: true, active: true } });
}

/** How many of these zone ids actually belong to that list. */
export function countZonesInList(zoneListId: string, zoneIds: string[]): Promise<number> {
  return prisma.zone.count({ where: { zoneListId, id: { in: zoneIds } } });
}

export function findServiceLevelById(id: string) {
  return prisma.serviceLevel.findUnique({ where: { id }, select: { id: true, name: true } });
}
