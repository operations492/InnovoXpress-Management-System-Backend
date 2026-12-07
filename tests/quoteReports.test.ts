import { describe, expect, it } from 'vitest';
import {
  dayBounds,
  groupGaps,
  resolveRange,
  summariseVsInvoice,
  type GapRow,
  type QuoteVsInvoiceJobDto,
} from '../src/modules/quotes/quoteReports.rules.js';
import {
  quoteChangesQuerySchema,
  quoteGapsQuerySchema,
  savedQuotesQuerySchema,
} from '../src/schemas/quoteReports.schema.js';

/*
 * Quote reports — the pure parts only: gap grouping, the shared date range
 * and the query schemas. Nothing here touches the database.
 */

let seq = 0;
function gap(over: Partial<GapRow> & Pick<GapRow, 'matchReason'>): GapRow {
  seq += 1;
  return {
    id: `q${seq}`,
    ref: `Q-${String(seq).padStart(6, '0')}`,
    createdAt: new Date(Date.UTC(2026, 11, 1, 12, 0, 0) - seq * 60_000),
    clientId: null,
    clientCode: 'APL',
    clientName: 'Apple Express',
    rateCardId: null,
    rateCardName: null,
    dropPostcode: 'M5V 3L9',
    zoneListName: null,
    serviceLevelId: null,
    serviceLevelName: 'Expedite',
    zoneId: null,
    zoneName: null,
    ...over,
  };
}

describe('groupGaps — keys, labels, hints', () => {
  it('NO_CARD groups by customer', () => {
    const { groups } = groupGaps([gap({ matchReason: 'NO_CARD', clientName: 'Brampton Florist' })]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ reasonCode: 'NO_CARD', label: 'Customer has no rate card', count: 1 });
    expect(groups[0]!.items[0]).toMatchObject({
      key: 'Brampton Florist',
      label: 'Brampton Florist',
      hint: 'Create a rate card for Brampton Florist.',
    });
  });

  it('CARD_NOT_IN_FORCE groups by card name', () => {
    const { groups } = groupGaps([
      gap({ matchReason: 'CARD_NOT_IN_FORCE', rateCardId: 'rc1', rateCardName: 'Apple 2025', clientName: 'Apple Express' }),
    ]);
    expect(groups[0]).toMatchObject({ reasonCode: 'CARD_NOT_IN_FORCE', label: 'Rate card not in force' });
    expect(groups[0]!.items[0]).toMatchObject({
      key: 'rc1',
      label: 'Apple 2025 (Apple Express)',
      hint: 'Renew or extend Apple 2025 for Apple Express.',
    });
  });

  it('INVALID_POSTCODE groups by the postcode as typed', () => {
    const { groups } = groupGaps([gap({ matchReason: 'INVALID_POSTCODE', dropPostcode: 'ZZZ' })]);
    expect(groups[0]).toMatchObject({ reasonCode: 'INVALID_POSTCODE', label: 'Drop postcode not valid' });
    expect(groups[0]!.items[0]).toMatchObject({
      key: 'ZZZ',
      label: 'ZZZ',
      hint: 'Check the drop postcode ZZZ — it is not a valid Canadian postcode.',
    });
  });

  it('POSTCODE_NOT_IN_ZONE groups by FSA', () => {
    const { groups } = groupGaps([
      gap({ matchReason: 'POSTCODE_NOT_IN_ZONE', dropPostcode: 'L5B 1M2', zoneListName: 'GTA Zones' }),
    ]);
    expect(groups[0]).toMatchObject({ reasonCode: 'POSTCODE_NOT_IN_ZONE', label: 'Postcode not in any zone' });
    expect(groups[0]!.items[0]).toMatchObject({
      key: 'GTA Zones|L5B',
      label: 'L5B (GTA Zones)',
      hint: 'Add L5B to a zone in the "GTA Zones" zone list.',
    });
  });

  it('NO_RATE_FOR_LEVEL groups by card, level and zone', () => {
    const { groups } = groupGaps([
      gap({
        matchReason: 'NO_RATE_FOR_LEVEL',
        rateCardId: 'rc1',
        rateCardName: 'Apple 2026',
        serviceLevelId: 'sl1',
        serviceLevelName: '5 Ton Truck',
        zoneId: 'z1',
        zoneName: 'Zone C',
      }),
    ]);
    expect(groups[0]).toMatchObject({ reasonCode: 'NO_RATE_FOR_LEVEL', label: 'No price for this level and zone' });
    expect(groups[0]!.items[0]).toMatchObject({
      key: 'rc1|sl1|z1',
      label: '5 Ton Truck → Zone C on Apple 2026',
      hint: 'Add a 5 Ton Truck price for zone Zone C on Apple 2026.',
    });
  });
});

describe('groupGaps — FSA grouping', () => {
  it('folds every spelling of codes in one FSA into one item', () => {
    const rows = [
      gap({ matchReason: 'POSTCODE_NOT_IN_ZONE', dropPostcode: 'M5V 3L9', zoneListName: 'GTA Zones' }),
      gap({ matchReason: 'POSTCODE_NOT_IN_ZONE', dropPostcode: 'm5v3l8', zoneListName: 'GTA Zones' }),
      gap({ matchReason: 'POSTCODE_NOT_IN_ZONE', dropPostcode: ' M5V ', zoneListName: 'GTA Zones' }),
      gap({ matchReason: 'POSTCODE_NOT_IN_ZONE', dropPostcode: 'M4C 1A1', zoneListName: 'GTA Zones' }),
    ];
    const { total, groups } = groupGaps(rows);
    expect(total).toBe(4);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.count).toBe(4);
    expect(groups[0]!.items.map((i) => [i.key, i.count])).toEqual([
      ['GTA Zones|M5V', 3],
      ['GTA Zones|M4C', 1],
    ]);
  });
});

describe('groupGaps — items are keyed by ids, not names', () => {
  it('one customer is one gap by id, labelled with the newest snapshot name; code WLK is nothing special', () => {
    const { groups } = groupGaps([
      gap({ matchReason: 'NO_CARD', clientId: 'c9', clientCode: 'ACM', clientName: 'Acme Ltd' }),
      gap({ matchReason: 'NO_CARD', clientId: 'c9', clientCode: 'ACM', clientName: 'Acme' }),
      gap({ matchReason: 'NO_CARD', clientId: 'wlk', clientCode: 'WLK', clientName: 'Walk-in (Bob)' }),
    ]);
    const items = groups[0]!.items;
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.key === 'c9')).toMatchObject({
      count: 2,
      label: 'Acme Ltd',
      hint: 'Create a rate card for Acme Ltd.',
    });
    expect(items.find((i) => i.key === 'wlk')).toMatchObject({ count: 1, label: 'Walk-in (Bob)' });
  });

  it("two customers' cards with the same name are two gaps", () => {
    const { groups } = groupGaps([
      gap({ matchReason: 'CARD_NOT_IN_FORCE', clientId: 'd', clientName: 'Daraz', rateCardId: 'rcD', rateCardName: '2026 Standard' }),
      gap({ matchReason: 'CARD_NOT_IN_FORCE', clientId: 't', clientName: 'TCS', rateCardId: 'rcT', rateCardName: '2026 Standard' }),
    ]);
    expect(groups[0]!.items.map((i) => i.label).sort()).toEqual(['2026 Standard (Daraz)', '2026 Standard (TCS)']);
  });

  it('the same FSA missing from two zone lists is two gaps', () => {
    const { groups } = groupGaps([
      gap({ matchReason: 'POSTCODE_NOT_IN_ZONE', dropPostcode: 'L5B 1M2', zoneListName: 'GTA Zones' }),
      gap({ matchReason: 'POSTCODE_NOT_IN_ZONE', dropPostcode: 'L5B 1M2', zoneListName: 'Ottawa Zones' }),
    ]);
    expect(groups[0]!.items).toHaveLength(2);
  });
});

describe('groupGaps — sort order', () => {
  it('groups in table order, items by count desc, newest quote carried, empty groups left out', () => {
    const newest = gap({ matchReason: 'NO_RATE_FOR_LEVEL', rateCardName: 'C', zoneName: 'Z' });
    const rows: GapRow[] = [
      newest,
      gap({ matchReason: 'NO_CARD', clientName: 'Solo' }),
      gap({ matchReason: 'NO_CARD', clientName: 'Busy' }),
      gap({ matchReason: 'NO_CARD', clientName: 'Busy' }),
      gap({ matchReason: 'NO_RATE_FOR_LEVEL', rateCardName: 'C', zoneName: 'Z' }),
      gap({ matchReason: 'INVALID_POSTCODE', dropPostcode: '12345' }),
      gap({ matchReason: null }), // a MATCHED row never reaches here; an unknown reason is ignored
    ];
    const { total, groups } = groupGaps(rows);
    expect(total).toBe(6);
    expect(groups.map((g) => g.reasonCode)).toEqual(['NO_CARD', 'INVALID_POSTCODE', 'NO_RATE_FOR_LEVEL']);

    const noCard = groups[0]!;
    expect(noCard.count).toBe(3);
    expect(noCard.items.map((i) => i.key)).toEqual(['Busy', 'Solo']);
    // The newer of the two "Busy" rows is the one the item points at.
    const busyRows = rows.filter((r) => r.clientName === 'Busy' && r.matchReason === 'NO_CARD');
    expect(noCard.items[0]).toMatchObject({
      count: 2,
      lastQuoteId: busyRows[0]!.id,
      lastQuoteRef: busyRows[0]!.ref,
      lastAt: busyRows[0]!.createdAt.toISOString(),
    });

    const level = groups[2]!;
    expect(level.items[0]).toMatchObject({ count: 2, lastQuoteId: newest.id, lastQuoteRef: newest.ref });
  });

  it('keeps the newest row whatever order the rows arrive in', () => {
    const older = gap({ matchReason: 'NO_CARD', clientName: 'X' });
    const newer = { ...gap({ matchReason: 'NO_CARD', clientName: 'X' }), createdAt: new Date('2026-12-05T10:00:00Z') };
    const { groups } = groupGaps([older, newer]);
    expect(groups[0]!.items[0]).toMatchObject({ count: 2, lastQuoteId: newer.id, lastAt: '2026-12-05T10:00:00.000Z' });
  });

  it('ties on count go newest first', () => {
    const a = { ...gap({ matchReason: 'NO_CARD', clientName: 'A' }), createdAt: new Date('2026-11-01T00:00:00Z') };
    const b = { ...gap({ matchReason: 'NO_CARD', clientName: 'B' }), createdAt: new Date('2026-11-02T00:00:00Z') };
    const { groups } = groupGaps([a, b]);
    expect(groups[0]!.items.map((i) => i.key)).toEqual(['B', 'A']);
  });

  it('no rows → no groups', () => {
    expect(groupGaps([])).toEqual({ total: 0, groups: [] });
  });
});

describe('resolveRange', () => {
  // Noon UTC is the same calendar day in Toronto and in Karachi.
  const now = new Date('2026-12-07T12:00:00Z');

  it('defaults to the last 30 business days ending today', () => {
    expect(resolveRange(undefined, undefined, now)).toEqual({ from: '2026-11-08', to: '2026-12-07' });
  });

  it('defaults from to 29 days before an explicit to', () => {
    expect(resolveRange(undefined, '2026-03-01', now)).toEqual({ from: '2026-01-31', to: '2026-03-01' });
  });

  it('keeps an explicit from with the default to', () => {
    expect(resolveRange('2026-12-01', undefined, now)).toEqual({ from: '2026-12-01', to: '2026-12-07' });
  });

  it('a single day is fine', () => {
    expect(resolveRange('2026-06-15', '2026-06-15', now)).toEqual({ from: '2026-06-15', to: '2026-06-15' });
  });

  it('400 when from is after to', () => {
    expect(() => resolveRange('2026-12-08', '2026-12-07', now)).toThrowError(
      expect.objectContaining({ status: 400, message: 'From must be on or before To' }),
    );
    // A future from with the default to is reversed too.
    expect(() => resolveRange('2026-12-20', undefined, now)).toThrowError(
      expect.objectContaining({ status: 400, message: 'From must be on or before To' }),
    );
  });

  it('400 when the span is more than a year', () => {
    expect(resolveRange('2025-01-01', '2026-01-02', now)).toEqual({ from: '2025-01-01', to: '2026-01-02' }); // 366 days
    expect(() => resolveRange('2025-01-01', '2026-01-03', now)).toThrowError(
      expect.objectContaining({ status: 400, message: 'Pick a range of a year or less' }),
    );
  });

  it('invoice day bounds are midnight UTC, end exclusive', () => {
    expect(dayBounds({ from: '2026-12-01', to: '2026-12-31' })).toEqual({
      fromDay: new Date('2026-12-01T00:00:00.000Z'),
      toDay: new Date('2027-01-01T00:00:00.000Z'),
    });
  });
});

describe('query schemas', () => {
  it('saved quotes defaults', () => {
    expect(savedQuotesQuerySchema.parse({})).toEqual({ kind: 'ALL', allVersions: 'false', page: 1 });
    expect(savedQuotesQuerySchema.parse({ page: '3', q: '  Q-0001 ' })).toMatchObject({ page: 3, q: 'Q-0001' });
  });

  it('rejects unknown keys, bad and impossible dates', () => {
    expect(quoteGapsQuerySchema.safeParse({ from: '2026-12-01', extra: '1' }).success).toBe(false);
    expect(quoteGapsQuerySchema.safeParse({ from: '01/12/2026' }).success).toBe(false);
    expect(quoteGapsQuerySchema.safeParse({ to: '2026-02-31' }).success).toBe(false);
    expect(quoteGapsQuerySchema.safeParse({ to: '2028-02-29' }).success).toBe(true);
  });

  it('changes groupBy defaults to operator and is a closed list', () => {
    expect(quoteChangesQuerySchema.parse({}).groupBy).toBe('operator');
    expect(quoteChangesQuerySchema.safeParse({ groupBy: 'driver' }).success).toBe(false);
  });
});

describe('summariseVsInvoice', () => {
  const job = (over: Partial<QuoteVsInvoiceJobDto>): QuoteVsInvoiceJobDto => ({
    lineId: 'l',
    consignmentId: 'c',
    orderNo: 'AE-20261201-0001',
    clientId: 'c1',
    clientName: 'Apple Express',
    quoteId: 'q',
    quoteRef: 'Q-000001',
    quoteVersion: 1,
    invoiceId: 'i',
    invoiceNumber: 'INV-1',
    invoiceStatus: 'OPEN',
    invoiceDate: '2026-12-01T00:00:00.000Z',
    quoted: 100,
    invoiced: 100,
    diff: 0,
    priceSource: 'QUOTE',
    ...over,
  });

  it('sums per customer, keyed by id then name, biggest diff first', () => {
    const clients = summariseVsInvoice([
      job({ clientId: 'c1', quoted: 163.85, invoiced: 187.58 }),
      job({ clientId: 'c1', quoted: 10.1, invoiced: 10.2 }),
      job({ clientId: null, clientName: 'Gone Ltd', quoted: 50, invoiced: 40 }),
      job({ clientId: 'c2', clientName: 'Daraz', quoted: 20, invoiced: 20 }),
    ]);
    expect(clients).toEqual([
      { clientId: 'c1', clientName: 'Apple Express', jobs: 2, quoted: 173.95, invoiced: 197.78, diff: 23.83 },
      { clientId: 'c2', clientName: 'Daraz', jobs: 1, quoted: 20, invoiced: 20, diff: 0 },
      { clientId: null, clientName: 'Gone Ltd', jobs: 1, quoted: 50, invoiced: 40, diff: -10 },
    ]);
  });
});
