import { AppError } from '../../utils/httpError.js';
import { addDays, businessDate, businessTimeToMoment, dayValue } from '../../utils/businessTime.js';
import { fsaOf, normalizePostalCode } from '../../utils/postalCode.js';
import { round2 } from './quote.engine.js';
import type { QuoteMatchReason, QuoteSummaryDto } from './quotes.dto.js';

/*
 * Quote reports — the pure part: the report response shapes, the date-range
 * rule every report shares, the rate-card-gap grouping and the quote-vs-invoice
 * per-customer sums. No database, no request; tested in tests/quoteReports.test.ts.
 */

/* ------------------------------------------------------------- DTOs */

export interface SavedQuotesPageDto {
  rows: QuoteSummaryDto[];
  total: number;
  page: number;
  pageSize: 50;
}

export type QuoteChangesGroupBy = 'operator' | 'client' | 'level' | 'field';

export interface QuoteChangesRowDto {
  key: string;
  label: string;
  quotes: number;
  changedQuotes: number;
  changes: number;
  delta: number;
}
export interface QuoteChangesDto {
  groupBy: QuoteChangesGroupBy;
  from: string;
  to: string;
  rows: QuoteChangesRowDto[];
  totals: { quotes: number; changedQuotes: number; changes: number; delta: number };
}

export interface QuoteGapItemDto {
  key: string;
  label: string;
  hint: string;
  count: number;
  lastAt: string;
  lastQuoteId: string;
  lastQuoteRef: string;
}
export interface QuoteGapGroupDto {
  reasonCode: QuoteMatchReason;
  label: string;
  count: number;
  items: QuoteGapItemDto[];
}
export interface QuoteGapsDto {
  from: string;
  to: string;
  total: number;
  groups: QuoteGapGroupDto[];
}

export interface QuoteVsInvoiceJobDto {
  lineId: string;
  consignmentId: string;
  orderNo: string;
  clientId: string | null;
  clientName: string;
  quoteId: string;
  quoteRef: string;
  quoteVersion: number;
  invoiceId: string;
  invoiceNumber: string;
  invoiceStatus: 'OPEN' | 'CLOSED' | 'APPROVED';
  invoiceDate: string;
  quoted: number;
  invoiced: number;
  diff: number;
  priceSource: 'CARD' | 'QUOTE';
}
export interface QuoteVsInvoiceClientDto {
  clientId: string | null;
  clientName: string;
  jobs: number;
  quoted: number;
  invoiced: number;
  diff: number;
}
export interface QuoteVsInvoiceDto {
  from: string;
  to: string;
  clients: QuoteVsInvoiceClientDto[];
  jobs: QuoteVsInvoiceJobDto[];
}

/* ------------------------------------------------------------ range */

export interface ReportRange {
  /** YYYY-MM-DD business day, inclusive */
  from: string;
  /** YYYY-MM-DD business day, inclusive */
  to: string;
}

/** A report may cover at most this many days between From and To. */
export const MAX_RANGE_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * The range every report reads: `to` defaults to the business today and
 * `from` to 29 days before `to` (30 days inclusive). Reversed → 400; wider
 * than a year → 400.
 */
export function resolveRange(from: string | undefined, to: string | undefined, now: Date = new Date()): ReportRange {
  const end = to ?? businessDate(now);
  const start = from ?? addDays(end, -29);
  if (start > end) throw AppError.badRequest('From must be on or before To');
  const span = (dayValue(end).getTime() - dayValue(start).getTime()) / DAY_MS;
  if (span > MAX_RANGE_DAYS) throw AppError.badRequest('Pick a range of a year or less');
  return { from: start, to: end };
}

/** Quote `createdAt` bounds: [start of From, start of the day after To) in the business zone. */
export function momentBounds(r: ReportRange): { fromAt: Date; toAt: Date } {
  return { fromAt: businessTimeToMoment(r.from), toAt: businessTimeToMoment(addDays(r.to, 1)) };
}

/** Invoice-date bounds: calendar days are stored as midnight UTC, so no zone applies. */
export function dayBounds(r: ReportRange): { fromDay: Date; toDay: Date } {
  return { fromDay: dayValue(r.from), toDay: dayValue(addDays(r.to, 1)) };
}

/* ------------------------------------------------------------- gaps */

/** One current NO_MATCH quote, as the gaps report reads it. */
export interface GapRow {
  id: string;
  ref: string;
  createdAt: Date;
  matchReason: string | null;
  clientId: string | null;
  clientCode: string;
  clientName: string;
  rateCardId: string | null;
  rateCardName: string | null;
  dropPostcode: string;
  zoneListName: string | null;
  serviceLevelId: string | null;
  serviceLevelName: string;
  zoneId: string | null;
  zoneName: string | null;
}

/** The Walk-in client's code; its order quotes snapshot "Walk-in (caller)" as the name. */
const WALK_IN_CODE = 'WLK';

/** The groups, in the order the report shows them. */
export const GAP_GROUPS: { reasonCode: QuoteMatchReason; label: string }[] = [
  { reasonCode: 'NO_CARD', label: 'Customer has no rate card' },
  { reasonCode: 'CARD_NOT_IN_FORCE', label: 'Rate card not in force' },
  { reasonCode: 'INVALID_POSTCODE', label: 'Drop postcode not valid' },
  { reasonCode: 'POSTCODE_NOT_IN_ZONE', label: 'Postcode not in any zone' },
  { reasonCode: 'NO_RATE_FOR_LEVEL', label: 'No price for this level and zone' },
];

const KNOWN_REASONS = new Set<string>(GAP_GROUPS.map((g) => g.reasonCode));

/**
 * What one gap row is grouped under, and what the report says about it.
 * Items are keyed by ids (names are not unique and get renamed); the names
 * are for the label and hint only. Every walk-in is one customer here.
 */
export function gapItemOf(row: GapRow): { reasonCode: QuoteMatchReason; key: string; label: string; hint: string } | null {
  if (!row.matchReason || !KNOWN_REASONS.has(row.matchReason)) return null;
  const reasonCode = row.matchReason as QuoteMatchReason;
  const { rateCardName, dropPostcode, zoneListName, serviceLevelName, zoneName } = row;
  const walkIn = row.clientCode === WALK_IN_CODE;
  const clientName = walkIn ? 'Walk-in' : row.clientName;
  const clientKey = walkIn ? 'WALK_IN' : (row.clientId ?? row.clientName);
  switch (reasonCode) {
    case 'NO_CARD':
      return { reasonCode, key: clientKey, label: clientName, hint: `Create a rate card for ${clientName}.` };
    case 'CARD_NOT_IN_FORCE':
      return {
        reasonCode,
        key: row.rateCardId ?? `${clientKey}|${rateCardName ?? ''}`,
        label: rateCardName !== null ? `${rateCardName} (${clientName})` : clientName,
        hint: `Renew or extend ${rateCardName ?? 'the rate card'} for ${clientName}.`,
      };
    case 'INVALID_POSTCODE':
      return {
        reasonCode,
        key: dropPostcode,
        label: dropPostcode,
        hint: `Check the drop postcode ${dropPostcode} — it is not a valid Canadian postcode.`,
      };
    case 'POSTCODE_NOT_IN_ZONE': {
      const fsa = fsaOf(normalizePostalCode(dropPostcode));
      return {
        reasonCode,
        // Zone list names are unique; the same FSA missing from two lists is two gaps.
        key: zoneListName !== null ? `${zoneListName}|${fsa}` : fsa,
        label: zoneListName !== null ? `${fsa} (${zoneListName})` : fsa,
        hint:
          zoneListName !== null ? `Add ${fsa} to a zone in the "${zoneListName}" zone list.` : `Add ${fsa} to a zone.`,
      };
    }
    case 'NO_RATE_FOR_LEVEL': {
      const card = rateCardName ?? 'the rate card';
      const zone = zoneName ?? 'unknown';
      return {
        reasonCode,
        key: `${row.rateCardId ?? `${clientKey}|${rateCardName}`}|${row.serviceLevelId ?? serviceLevelName}|${row.zoneId ?? zoneName}`,
        label: `${serviceLevelName} → ${zone} on ${card}`,
        hint: `Add a ${serviceLevelName} price for zone ${zone} on ${card}.`,
      };
    }
  }
}

/**
 * Group NO_MATCH quotes by reason, then by what would fix them. Each item
 * carries the newest quote behind it (label and hint included); items are
 * sorted by count, most first, then newest first; empty groups are left out.
 */
export function groupGaps(rows: GapRow[]): { total: number; groups: QuoteGapGroupDto[] } {
  const byReason = new Map<QuoteMatchReason, Map<string, QuoteGapItemDto>>();
  let total = 0;
  for (const row of rows) {
    const it = gapItemOf(row);
    if (!it) continue;
    total += 1;
    let items = byReason.get(it.reasonCode);
    if (!items) {
      items = new Map();
      byReason.set(it.reasonCode, items);
    }
    const at = row.createdAt.toISOString();
    const existing = items.get(it.key);
    if (!existing) {
      items.set(it.key, {
        key: it.key,
        label: it.label,
        hint: it.hint,
        count: 1,
        lastAt: at,
        lastQuoteId: row.id,
        lastQuoteRef: row.ref,
      });
      continue;
    }
    existing.count += 1;
    if (at > existing.lastAt) {
      existing.label = it.label;
      existing.hint = it.hint;
      existing.lastAt = at;
      existing.lastQuoteId = row.id;
      existing.lastQuoteRef = row.ref;
    }
  }

  const groups: QuoteGapGroupDto[] = [];
  for (const g of GAP_GROUPS) {
    const items = byReason.get(g.reasonCode);
    if (!items || items.size === 0) continue;
    const list = [...items.values()].sort(
      (a, b) => b.count - a.count || (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0),
    );
    groups.push({
      reasonCode: g.reasonCode,
      label: g.label,
      count: list.reduce((n, i) => n + i.count, 0),
      items: list,
    });
  }
  return { total, groups };
}

/* ------------------------------------------------------- vs invoice */

/**
 * Per-customer sums of the job rows, keyed `clientId ?? clientName` (a client
 * deleted since the quote keeps its snapshotted name). The newest job's name
 * labels the group; biggest overcharge (invoiced above quoted) first.
 */
export function summariseVsInvoice(jobs: QuoteVsInvoiceJobDto[]): QuoteVsInvoiceClientDto[] {
  const byClient = new Map<string, QuoteVsInvoiceClientDto>();
  for (const j of jobs) {
    const key = j.clientId ?? j.clientName;
    const c = byClient.get(key);
    if (!c) {
      byClient.set(key, {
        clientId: j.clientId,
        clientName: j.clientName,
        jobs: 1,
        quoted: j.quoted,
        invoiced: j.invoiced,
        diff: 0,
      });
      continue;
    }
    c.jobs += 1;
    c.quoted = round2(c.quoted + j.quoted);
    c.invoiced = round2(c.invoiced + j.invoiced);
  }
  const list = [...byClient.values()].map((c) => ({ ...c, diff: round2(c.invoiced - c.quoted) }));
  return list.sort((a, b) => b.diff - a.diff || a.clientName.localeCompare(b.clientName));
}
