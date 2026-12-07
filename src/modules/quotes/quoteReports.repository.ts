import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { SUMMARY_SELECT, type QuoteSummaryRow } from './quotes.repository.js';
import type { GapRow } from './quoteReports.rules.js';

/*
 * Quote reports — every query the reports run. Only current versions
 * ("isCurrent") count, except the saved-quotes list with allVersions.
 */

/* ------------------------------------------------------------ saved */

export interface SavedQuotesFilter {
  fromAt: Date;
  toAt: Date;
  q?: string;
  kind: 'ALL' | 'QUICK' | 'ORDER';
  match?: 'MATCHED' | 'NO_MATCH';
  allVersions: boolean;
  skip: number;
  take: number;
}

export async function findSavedQuotes(f: SavedQuotesFilter): Promise<{ rows: QuoteSummaryRow[]; total: number }> {
  const contains = (v: string) => ({ contains: v, mode: 'insensitive' as const });
  const where: Prisma.QuoteWhereInput = {
    createdAt: { gte: f.fromAt, lt: f.toAt },
    ...(f.allVersions ? {} : { isCurrent: true }),
    ...(f.kind === 'QUICK' ? { consignmentId: null } : {}),
    ...(f.kind === 'ORDER' ? { consignmentId: { not: null } } : {}),
    ...(f.match ? { match: f.match } : {}),
    ...(f.q
      ? {
          OR: [
            { ref: contains(f.q) },
            { clientName: contains(f.q) },
            { dropPostcode: contains(f.q) },
            { consignment: { is: { orderNo: contains(f.q) } } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.quote.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: f.skip,
      take: f.take,
      select: SUMMARY_SELECT,
    }),
    prisma.quote.count({ where }),
  ]);
  return { rows, total };
}

/* ---------------------------------------------------------- changes */

export interface ChangeGroupRow {
  key: string;
  label: string;
  quotes: number;
  changedQuotes: number;
  changes: number;
  /** sum(total − cardTotal), unrounded */
  delta: number;
}

/*
 * The date filter compares "createdAt" (timestamp without time zone, written
 * in UTC) with the instant converted to UTC wall time, so the result never
 * depends on the session's TimeZone setting.
 */
const createdIn = (fromAt: Date, toAt: Date) => Prisma.sql`
  q."createdAt" >= (${fromAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')
  AND q."createdAt" < (${toAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * A quick quote that was turned into an order is the same job as that order's
 * quote, so it is left out — otherwise one job's change or gap counts twice.
 * The link is matched on the quick quote's ref: any of its versions may be the
 * source, and later versions of the order quote need not repeat the link.
 */
const notConvertedQuickQuote = Prisma.sql`
  NOT EXISTS (
    SELECT 1 FROM quotes o
    JOIN quotes s ON s."id" = o."sourceQuoteId"
    WHERE s."ref" = q."ref" AND o."consignmentId" IS NOT NULL
  )`;

/** Fixed SQL per grouping — never built from request text. */
const QUOTE_GROUPS: Record<'operator' | 'client' | 'level', { key: Prisma.Sql; label: Prisma.Sql }> = {
  // createdById is SET NULL when the user is deleted; the email snapshot keeps the group apart.
  operator: {
    key: Prisma.sql`coalesce(q."createdById", q."createdByEmail")`,
    label: Prisma.sql`coalesce(q."createdByName", q."createdByEmail")`,
  },
  client: { key: Prisma.sql`coalesce(q."clientId", q."clientName")`, label: Prisma.sql`q."clientName"` },
  level: { key: Prisma.sql`coalesce(q."serviceLevelId", q."serviceLevelName")`, label: Prisma.sql`q."serviceLevelName"` },
};

/**
 * Current MATCHED quotes in range, grouped per operator / client / level.
 * The label is the newest quote's snapshot, so a renamed client is one row.
 * Biggest discounts (most negative delta) first.
 */
export function changesByQuoteGroup(
  groupBy: 'operator' | 'client' | 'level',
  fromAt: Date,
  toAt: Date,
): Promise<ChangeGroupRow[]> {
  const g = QUOTE_GROUPS[groupBy];
  return prisma.$queryRaw<ChangeGroupRow[]>`
    SELECT ${g.key} AS "key",
           (array_agg(${g.label} ORDER BY q."createdAt" DESC))[1] AS "label",
           count(*)::int AS "quotes",
           (count(*) FILTER (WHERE c.n > 0))::int AS "changedQuotes",
           coalesce(sum(c.n), 0)::int AS "changes",
           coalesce(sum(q."total" - q."cardTotal"), 0)::float8 AS "delta"
    FROM quotes q
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS n
      FROM quote_changes qc
      WHERE qc."quoteId" = q."id" AND NOT qc."automatic"
    ) c
    WHERE q."isCurrent" AND q."match" = 'MATCHED' AND ${createdIn(fromAt, toAt)} AND ${notConvertedQuickQuote}
    GROUP BY 1
    ORDER BY "delta" ASC, "label" ASC
  `;
}

/** Non-automatic changes on current MATCHED quotes in range, grouped per value changed. */
export function changesByField(fromAt: Date, toAt: Date): Promise<ChangeGroupRow[]> {
  return prisma.$queryRaw<ChangeGroupRow[]>`
    SELECT qc."field" AS "key",
           min(qc."label") AS "label",
           count(DISTINCT qc."quoteId")::int AS "quotes",
           count(DISTINCT qc."quoteId")::int AS "changedQuotes",
           count(*)::int AS "changes",
           coalesce(sum(qc."impact"), 0)::float8 AS "delta"
    FROM quote_changes qc
    JOIN quotes q ON q."id" = qc."quoteId"
    WHERE NOT qc."automatic" AND q."isCurrent" AND q."match" = 'MATCHED' AND ${createdIn(fromAt, toAt)}
      AND ${notConvertedQuickQuote}
    GROUP BY qc."field"
    ORDER BY "delta" ASC, "label" ASC
  `;
}

/** How many distinct quotes the field rows cover (a quote with two changed values counts once). */
export async function countChangedQuotes(fromAt: Date, toAt: Date): Promise<number> {
  const [row] = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(DISTINCT qc."quoteId")::int AS n
    FROM quote_changes qc
    JOIN quotes q ON q."id" = qc."quoteId"
    WHERE NOT qc."automatic" AND q."isCurrent" AND q."match" = 'MATCHED' AND ${createdIn(fromAt, toAt)}
      AND ${notConvertedQuickQuote}
  `;
  return Number(row?.n ?? 0);
}

/* ------------------------------------------------------------- gaps */

export const GAPS_LIMIT = 1000;

/** Current NO_MATCH quotes in range, newest first — a quick quote that became an order counted once. */
export async function findGapRows(fromAt: Date, toAt: Date): Promise<GapRow[]> {
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT q."id"
    FROM quotes q
    WHERE q."isCurrent" AND q."match" = 'NO_MATCH' AND ${createdIn(fromAt, toAt)} AND ${notConvertedQuickQuote}
    ORDER BY q."createdAt" DESC, q."id" DESC
    LIMIT ${GAPS_LIMIT}::int
  `;
  if (ids.length === 0) return [];
  return prisma.quote.findMany({
    where: { id: { in: ids.map((r) => r.id) } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      ref: true,
      createdAt: true,
      matchReason: true,
      clientId: true,
      clientCode: true,
      clientName: true,
      rateCardId: true,
      rateCardName: true,
      dropPostcode: true,
      zoneListName: true,
      serviceLevelId: true,
      serviceLevelName: true,
      zoneId: true,
      zoneName: true,
    },
  });
}

/* ------------------------------------------------------- vs invoice */

export const VS_INVOICE_LIMIT = 1000;

const VS_INVOICE_SELECT = {
  id: true,
  consignmentId: true,
  grandTotal: true,
  priceSource: true,
  consignment: { select: { orderNo: true } },
  invoice: { select: { id: true, number: true, status: true, invoiceDate: true } },
  quote: { select: { id: true, ref: true, version: true, clientId: true, clientName: true, total: true } },
} as const satisfies Prisma.InvoiceLineSelect;

export type VsInvoiceRow = Prisma.InvoiceLineGetPayload<{ select: typeof VS_INVOICE_SELECT }>;

/** Invoice lines priced against a quote, invoice date in [fromDay, toDay). */
export function findQuotedInvoiceLines(fromDay: Date, toDay: Date, clientId?: string): Promise<VsInvoiceRow[]> {
  return prisma.invoiceLine.findMany({
    where: {
      quoteId: { not: null },
      invoice: { invoiceDate: { gte: fromDay, lt: toDay } },
      ...(clientId ? { quote: { is: { clientId } } } : {}),
    },
    orderBy: [{ invoice: { invoiceDate: 'desc' } }, { consignment: { orderNo: 'asc' } }, { id: 'asc' }],
    take: VS_INVOICE_LIMIT,
    select: VS_INVOICE_SELECT,
  });
}
