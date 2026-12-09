import type { ConsignmentStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';

/*
 * Quotes — every database call for calculating, saving and reading quotes,
 * including the price_log inserts written with each save.
 *
 * price_log is append-only (a trigger refuses UPDATE/DELETE/TRUNCATE): this
 * file only ever creates and reads it. The only UPDATE on `quotes` anywhere is
 * the isCurrent flip inside insertQuoteTx.
 */

/* ------------------------------------------------------------- lookups */

const CLIENT_SELECT = { id: true, name: true, code: true, taxExempt: true, active: true } as const;

export type ClientForQuote = { id: string; name: string; code: string; taxExempt: boolean; active: boolean };

export function findClientForQuote(id: string): Promise<ClientForQuote | null> {
  return prisma.client.findUnique({ where: { id }, select: CLIENT_SELECT });
}

export function findServiceLevel(id: string) {
  return prisma.serviceLevel.findUnique({ where: { id }, select: { id: true, name: true, active: true } });
}

const CARD_SELECT = {
  id: true,
  name: true,
  levyPct: true,
  currency: true,
  zoneListId: true,
  validFrom: true,
  validTo: true,
  active: true,
  isGeneric: true,
  zoneList: { select: { name: true } },
} as const;

/** `zoneListId` / `zoneList` are null for a card that has no zone list yet. */
export type CardForQuote = Prisma.RateCardGetPayload<{ select: typeof CARD_SELECT }>;

/** Cards are shared: a customer's cards are the ones linked to it through rate_card_clients. */
const linkedTo = (clientId: string) => ({ clients: { some: { clientId } } });

export function findCardInForce(clientId: string, day: Date): Promise<CardForQuote | null> {
  return prisma.rateCard.findFirst({
    where: { ...linkedTo(clientId), active: true, validFrom: { lte: day }, validTo: { gte: day } },
    orderBy: { validFrom: 'desc' },
    select: CARD_SELECT,
  });
}

/**
 * The card a "not in force" reason names: one whose dates cover `day` (called
 * only when no active card does, so it is switched off), else the latest.
 */
export async function findLatestCard(clientId: string, day: Date): Promise<CardForQuote | null> {
  const covering = await prisma.rateCard.findFirst({
    where: { ...linkedTo(clientId), validFrom: { lte: day }, validTo: { gte: day } },
    orderBy: { validFrom: 'desc' },
    select: CARD_SELECT,
  });
  return (
    covering ??
    prisma.rateCard.findFirst({
      where: linkedTo(clientId),
      orderBy: { validTo: 'desc' },
      select: CARD_SELECT,
    })
  );
}

/**
 * The Generic card, when it is switched on and its dates cover `day` — the
 * fallback for a customer whose own card cannot price the job. There is at
 * most one (a unique partial index on isGeneric).
 */
export function findGenericCardInForce(day: Date): Promise<CardForQuote | null> {
  return prisma.rateCard.findFirst({
    where: { isGeneric: true, active: true, validFrom: { lte: day }, validTo: { gte: day } },
    orderBy: { validFrom: 'desc' },
    select: CARD_SELECT,
  });
}

export function findRouteRate(rateCardId: string, serviceLevelId: string, toZoneId: string) {
  return prisma.routeRate.findFirst({
    where: { rateCardId, serviceLevelId, toZoneId },
    select: {
      id: true,
      baseRate: true,
      freeKm: true,
      ratePerKm: true,
      freeWaitMinutes: true,
      waitRatePerMinute: true,
      active: true,
    },
  });
}

/** Copy of invoices.repository findAfterHoursService. */
export function findAfterHoursService() {
  return prisma.additionalService.findFirst({
    where: { trigger: 'AFTER_HOURS', active: true },
    select: {
      id: true,
      name: true,
      defaultRate: true,
      weekdayFrom: true,
      weekdayTo: true,
      weekendFrom: true,
      weekendTo: true,
      weekendAllDay: true,
    },
  });
}

/** Copy of invoices.repository findLevelAfterHours: the level's After Hour row on a card, or null. */
export function findLevelAfterHours(rateCardId: string, serviceLevelId: string) {
  return prisma.rateCardService.findFirst({
    where: {
      rateCardId,
      serviceLevelId,
      additionalService: { trigger: 'AFTER_HOURS', active: true },
    },
    orderBy: { id: 'asc' },
    select: {
      rate: true,
      weekdayFrom: true,
      weekdayTo: true,
      weekendFrom: true,
      weekendTo: true,
      weekendAllDay: true,
    },
  });
}

export function findServicesByIds(ids: string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return prisma.additionalService.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, defaultRate: true, active: true, trigger: true },
  });
}

/** The tax rate in force; 13 (Ontario HST, the column default) when the settings row is missing. */
export async function getTaxPct(): Promise<number> {
  const row = await prisma.financeSetting.findUnique({
    where: { id: 'default' },
    select: { taxPct: true },
  });
  return row ? Number(row.taxPct.toString()) : 13;
}

export async function findUserName(userId: string): Promise<string | null> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  return row?.name ?? null;
}

/* ---------------------------------------------------------------- orders */

const ORDER_SELECT = {
  id: true,
  orderNo: true,
  status: true,
  clientId: true,
  client: { select: { id: true, name: true, code: true, taxExempt: true, active: true } },
  serviceLevelId: true,
  serviceLevel: { select: { id: true, name: true } },
  senderLine1: true,
  senderCity: true,
  senderProvince: true,
  senderPostcode: true,
  senderLat: true,
  senderLng: true,
  receiverLine1: true,
  receiverCity: true,
  receiverProvince: true,
  receiverPostcode: true,
  receiverLat: true,
  receiverLng: true,
  pickupAfter: true,
  deliverBefore: true,
  services: { select: { additionalServiceId: true, additionalService: { select: { active: true } } } },
} as const;

export type OrderForQuote = Prisma.ConsignmentGetPayload<{ select: typeof ORDER_SELECT }>;

export function findOrderForQuote(id: string): Promise<OrderForQuote | null> {
  return prisma.consignment.findUnique({ where: { id }, select: ORDER_SELECT });
}

/* ---------------------------------------------------------------- quotes */

export const QUOTE_INCLUDE = {
  services: { orderBy: { sortOrder: 'asc' } },
  changes: { orderBy: { sortOrder: 'asc' } },
  consignment: { select: { orderNo: true } },
} as const satisfies Prisma.QuoteInclude;

export type QuoteFullRow = Prisma.QuoteGetPayload<{ include: typeof QUOTE_INCLUDE }>;

/** The columns QuoteSummaryDto needs (quotes.dto toQuoteSummaryDto). */
export const SUMMARY_SELECT = {
  id: true,
  ref: true,
  version: true,
  isCurrent: true,
  consignmentId: true,
  fromQuickQuote: true,
  sourceQuoteId: true,
  clientName: true,
  serviceLevelName: true,
  dropPostcode: true,
  match: true,
  matchMessage: true,
  total: true,
  cardTotal: true,
  createdAt: true,
  createdByName: true,
  createdByEmail: true,
  consignment: { select: { orderNo: true } },
  _count: { select: { changes: { where: { automatic: false } } } },
} as const satisfies Prisma.QuoteSelect;

export type QuoteSummaryRow = Prisma.QuoteGetPayload<{ select: typeof SUMMARY_SELECT }>;

export function findQuoteById(id: string): Promise<QuoteFullRow | null> {
  return prisma.quote.findUnique({ where: { id }, include: QUOTE_INCLUDE });
}

export function findQuoteSummary(id: string): Promise<QuoteSummaryRow | null> {
  return prisma.quote.findUnique({ where: { id }, select: SUMMARY_SELECT });
}

/** Every version of one quote, newest first. */
export function findLineage(ref: string): Promise<QuoteSummaryRow[]> {
  return prisma.quote.findMany({ where: { ref }, orderBy: { version: 'desc' }, select: SUMMARY_SELECT });
}

/** Every quote saved against one order, newest first. */
export function findOrderLineage(consignmentId: string): Promise<QuoteSummaryRow[]> {
  return prisma.quote.findMany({
    where: { consignmentId },
    orderBy: [{ createdAt: 'desc' }, { version: 'desc' }],
    select: SUMMARY_SELECT,
  });
}

export function findCurrentForOrder(consignmentId: string): Promise<QuoteFullRow | null> {
  return prisma.quote.findFirst({ where: { consignmentId, isCurrent: true }, include: QUOTE_INCLUDE });
}

export function findPriceLogByConsignment(consignmentId: string, take = 200) {
  return prisma.priceLog.findMany({ where: { consignmentId }, orderBy: { at: 'desc' }, take });
}

export function findPriceLogByRef(ref: string, take = 200) {
  return prisma.priceLog.findMany({ where: { quoteRef: ref }, orderBy: { at: 'desc' }, take });
}

/* ------------------------------------------------------------------ save */

/** The order row as locked inside the transaction — status plus every quote-relevant column. */
export interface LockedOrder {
  status: ConsignmentStatus;
  orderNo: string;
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

export type QuoteHeader = Omit<
  Prisma.QuoteUncheckedCreateInput,
  'id' | 'ref' | 'version' | 'isCurrent' | 'consignmentId' | 'services' | 'changes'
>;
export type QuoteServiceWrite = Omit<Prisma.QuoteServiceUncheckedCreateInput, 'quoteId'>;
export type QuoteChangeWrite = Omit<Prisma.QuoteChangeUncheckedCreateInput, 'quoteId'>;

export interface SavedQuoteRef {
  quoteId: string;
  ref: string;
  version: number;
  orderNo: string | null;
}

export interface InsertQuoteArgs {
  consignmentId: string | null;
  /** quick re-save: continue this lineage */
  ref: string | null;
  /** consignment path: called with the row-locked order (null = gone); throw to refuse */
  guard?: (order: LockedOrder | null) => void;
  header: QuoteHeader;
  services: QuoteServiceWrite[];
  changes: QuoteChangeWrite[];
  log: (saved: SavedQuoteRef) => Prisma.PriceLogCreateManyInput[];
}

type Tx = Prisma.TransactionClient;

/** Q-000123; past 999999 the ref widens rather than wrapping (lpad would truncate). */
async function nextRef(tx: Tx): Promise<string> {
  const rows = await tx.$queryRaw<{ ref: string }[]>`
    SELECT 'Q-' || CASE WHEN n < 1000000 THEN lpad(n::text, 6, '0') ELSE n::text END AS ref
    FROM (SELECT nextval('public.quote_ref_seq') AS n) s`;
  const ref = rows[0]?.ref;
  if (!ref) throw new Error('Could not allocate a quote reference');
  return ref;
}

/**
 * Save one quote version: decide its ref and version, retire the previous
 * current version, insert the new one with its services and changes, and
 * append its price-log rows — all in one transaction. No pricing and no HTTP
 * happen in here. Throws `Error('QUOTE_NOT_FOUND')` for a quick re-save whose
 * ref has no current quick quote.
 */
export async function insertQuoteTx(
  args: InsertQuoteArgs,
): Promise<{ id: string; ref: string; version: number; orderNo: string | null }> {
  return prisma.$transaction(
    async (tx) => {
      let ref: string;
      let version: number;
      let orderNo: string | null = null;

      if (args.consignmentId !== null) {
        const id = args.consignmentId;
        const rows = await tx.$queryRaw<LockedOrder[]>`
          SELECT c.status::text AS status, c."orderNo", c."clientId", c."serviceLevelId",
                 c."senderLat", c."senderLng", c."receiverLat", c."receiverLng", c."receiverPostcode",
                 c."pickupAfter", c."deliverBefore",
                 COALESCE((SELECT array_agg(s."additionalServiceId" ORDER BY s."additionalServiceId")
                           FROM consignment_services s WHERE s."consignmentId" = c.id), '{}') AS "serviceIds"
          FROM consignments c WHERE c.id = ${id} FOR UPDATE OF c`;
        const row = rows[0] ?? null;
        args.guard?.(row);
        if (!row) throw new Error('CONSIGNMENT_NOT_FOUND');
        orderNo = row.orderNo;
        const last = await tx.quote.findFirst({
          where: { consignmentId: id },
          orderBy: { version: 'desc' },
          select: { ref: true },
        });
        if (last) {
          ref = last.ref;
          const agg = await tx.quote.aggregate({ where: { ref }, _max: { version: true } });
          version = (agg._max.version ?? 0) + 1;
        } else {
          ref = await nextRef(tx);
          version = 1;
        }
      } else if (args.ref !== null) {
        ref = args.ref;
        // Serialise concurrent re-saves of one ref: the SELECT below starts only
        // once the lock is held, so the second sees the first one's new row.
        // $executeRaw, not $queryRaw: Prisma cannot deserialize the void column.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'quote:' + ref}))`;
        const current = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM quotes
          WHERE ref = ${ref} AND "isCurrent" AND "consignmentId" IS NULL
          FOR UPDATE`;
        if (current.length === 0) throw new Error('QUOTE_NOT_FOUND');
        const agg = await tx.quote.aggregate({ where: { ref }, _max: { version: true } });
        version = (agg._max.version ?? 0) + 1;
      } else {
        ref = await nextRef(tx);
        version = 1;
      }

      await tx.quote.updateMany({ where: { ref, isCurrent: true }, data: { isCurrent: false } });

      const created = await tx.quote.create({
        data: {
          ...args.header,
          ref,
          version,
          isCurrent: true,
          consignmentId: args.consignmentId,
          services: { create: args.services },
          changes: { create: args.changes },
        },
        select: { id: true },
      });

      const log = args.log({ quoteId: created.id, ref, version, orderNo });
      if (log.length > 0) await tx.priceLog.createMany({ data: log });

      return { id: created.id, ref, version, orderNo };
    },
    { timeout: 15000 },
  );
}
