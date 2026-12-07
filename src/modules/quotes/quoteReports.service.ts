import type {
  QuoteChangesQuery,
  QuoteGapsQuery,
  QuoteVsInvoiceQuery,
  SavedQuotesQuery,
} from '../../schemas/quoteReports.schema.js';
import { round2 } from './quote.engine.js';
import { toQuoteSummaryDto } from './quotes.dto.js';
import * as repo from './quoteReports.repository.js';
import {
  dayBounds,
  groupGaps,
  momentBounds,
  resolveRange,
  summariseVsInvoice,
  type QuoteChangesDto,
  type QuoteChangesRowDto,
  type QuoteGapsDto,
  type QuoteVsInvoiceDto,
  type QuoteVsInvoiceJobDto,
  type SavedQuotesPageDto,
} from './quoteReports.rules.js';

export type {
  QuoteChangesDto,
  QuoteGapsDto,
  QuoteVsInvoiceDto,
  SavedQuotesPageDto,
} from './quoteReports.rules.js';

/*
 * Quote reports — read-only views over saved quotes for Finance → Quotes.
 * Every figure includes tax. Only current versions count, except the saved
 * list when asked for old versions too.
 */

export const PAGE_SIZE = 50 as const;

const num = (v: { toString(): string } | number): number => Number(v.toString());

/** Saved quotes, newest first, 50 a page. */
export async function saved(q: SavedQuotesQuery): Promise<SavedQuotesPageDto> {
  const range = resolveRange(q.from, q.to);
  const { fromAt, toAt } = momentBounds(range);
  const { rows, total } = await repo.findSavedQuotes({
    fromAt,
    toAt,
    q: q.q ? q.q : undefined,
    kind: q.kind,
    match: q.match,
    allVersions: q.allVersions === 'true',
    skip: (q.page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
  });
  return { rows: rows.map(toQuoteSummaryDto), total, page: q.page, pageSize: PAGE_SIZE };
}

/** Price changes against the rate card, on MATCHED quotes only. */
export async function changes(q: QuoteChangesQuery): Promise<QuoteChangesDto> {
  const range = resolveRange(q.from, q.to);
  const { fromAt, toAt } = momentBounds(range);

  const raw =
    q.groupBy === 'field'
      ? await repo.changesByField(fromAt, toAt)
      : await repo.changesByQuoteGroup(q.groupBy, fromAt, toAt);
  const rows: QuoteChangesRowDto[] = raw.map((r) => ({
    key: r.key,
    label: r.label,
    quotes: Number(r.quotes),
    changedQuotes: Number(r.changedQuotes),
    changes: Number(r.changes),
    delta: round2(num(r.delta)),
  }));

  const delta = round2(rows.reduce((a, r) => a + r.delta, 0));
  const changeCount = rows.reduce((a, r) => a + r.changes, 0);
  let totals: QuoteChangesDto['totals'];
  if (q.groupBy === 'field') {
    // A quote with two changed values sits in two rows; count it once.
    const distinct = rows.length === 0 ? 0 : await repo.countChangedQuotes(fromAt, toAt);
    totals = { quotes: distinct, changedQuotes: distinct, changes: changeCount, delta };
  } else {
    totals = {
      quotes: rows.reduce((a, r) => a + r.quotes, 0),
      changedQuotes: rows.reduce((a, r) => a + r.changedQuotes, 0),
      changes: changeCount,
      delta,
    };
  }
  return { groupBy: q.groupBy, from: range.from, to: range.to, rows, totals };
}

/** Rate card gaps: why NO_MATCH quotes found no price, grouped by what would fix it. */
export async function gaps(q: QuoteGapsQuery): Promise<QuoteGapsDto> {
  const range = resolveRange(q.from, q.to);
  const { fromAt, toAt } = momentBounds(range);
  const rows = await repo.findGapRows(fromAt, toAt);
  const { total, groups } = groupGaps(rows);
  return { from: range.from, to: range.to, total, groups };
}

/** What each quoted job was quoted against what its invoice line charged. */
export async function vsInvoice(q: QuoteVsInvoiceQuery): Promise<QuoteVsInvoiceDto> {
  const range = resolveRange(q.from, q.to);
  const { fromDay, toDay } = dayBounds(range);
  const rows = await repo.findQuotedInvoiceLines(fromDay, toDay, q.clientId);

  const jobs: QuoteVsInvoiceJobDto[] = [];
  for (const l of rows) {
    if (!l.quote) continue; // filtered on quoteId; the relation is optional in the type only
    const quoted = num(l.quote.total);
    const invoiced = num(l.grandTotal);
    jobs.push({
      lineId: l.id,
      consignmentId: l.consignmentId,
      orderNo: l.consignment.orderNo,
      clientId: l.quote.clientId,
      clientName: l.quote.clientName,
      quoteId: l.quote.id,
      quoteRef: l.quote.ref,
      quoteVersion: l.quote.version,
      invoiceId: l.invoice.id,
      invoiceNumber: l.invoice.number,
      invoiceStatus: l.invoice.status,
      invoiceDate: l.invoice.invoiceDate.toISOString(),
      quoted,
      invoiced,
      diff: round2(invoiced - quoted),
      priceSource: l.priceSource === 'QUOTE' ? 'QUOTE' : 'CARD',
    });
  }
  return { from: range.from, to: range.to, clients: summariseVsInvoice(jobs), jobs };
}
