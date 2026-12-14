/**
 * Distance and waiting terms on an invoice line: typing a side's terms works
 * its Distance and Waiting rows out again, a reprice puts the card's own terms
 * back, the line DTO reports them, and the service options a job could take.
 * Pure: every repository call is mocked, nothing touches the database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/modules/invoices/invoices.repository.js', () => ({
  findInvoiceById: vi.fn(),
  findLine: vi.fn(),
  replaceLinePrices: vi.fn(),
  refreshTotals: vi.fn(),
  findWaitWindows: vi.fn(),
  findUserName: vi.fn(),
  findAfterHoursService: vi.fn(),
  findPriceableConsignment: vi.fn(),
  findQuoteRef: vi.fn(),
  findQuoteForPick: vi.fn(),
  findActiveCardFor: vi.fn(),
  findGenericCard: vi.fn(),
  findClientById: vi.fn(),
  getSettings: vi.fn(),
  findInvoiceableConsignments: vi.fn(),
}));
vi.mock('../src/modules/invoices/pricing.service.js', () => ({
  priceMany: vi.fn(),
  waitsOf: vi.fn(),
}));
vi.mock('../src/modules/rateCards/rateCards.service.js', () => ({
  servicesFor: vi.fn(),
}));

import * as repo from '../src/modules/invoices/invoices.repository.js';
import { priceMany, waitsOf } from '../src/modules/invoices/pricing.service.js';
import { servicesFor } from '../src/modules/rateCards/rateCards.service.js';
import {
  editLine,
  getInvoice,
  listLineServiceOptions,
  previewInvoice,
  repriceLine,
  setLineQuote,
} from '../src/modules/invoices/invoices.service.js';

const READ_AT = new Date('2026-12-07T10:00:00.123Z');

const invoice = (lines: unknown[] = []) => ({
  id: 'inv1',
  number: 'INV-1001',
  status: 'OPEN',
  currency: 'CAD',
  taxPct: 0,
  baseTotal: 0,
  serviceTotal: 0,
  levyTotal: 0,
  taxTotal: 0,
  grandTotal: 0,
  notes: null,
  invoiceDate: new Date('2026-12-07T00:00:00Z'),
  dueDate: new Date('2026-12-21T00:00:00Z'),
  createdAt: new Date('2026-12-07T09:00:00Z'),
  createdBy: null,
  approvedBy: null,
  approvedAt: null,
  billToName: null,
  client: {
    id: 'cl1',
    name: 'Apple Express',
    code: 'APX',
    email: null,
    ccEmails: [],
    line1: null,
    city: null,
    postcode: null,
    province: null,
  },
  _count: { lines: lines.length },
  lines,
  sends: [],
});

const row = (over: Record<string, unknown>) => ({
  id: `p-${String(over.key)}`,
  detail: null,
  sortOrder: 0,
  editable: true,
  cardAmount: null,
  quotedAmount: null,
  cardDetail: null,
  quotedDetail: null,
  source: null,
  reason: null,
  reasonBy: null,
  ...over,
});

/** A job priced from the rate card: 12.4 km and 43 min of waiting. */
function cardLine(over: Record<string, unknown> = {}) {
  return {
    id: 'l1',
    invoiceId: 'inv1',
    consignmentId: 'c1',
    updatedAt: READ_AT,
    rateCardId: 'rc1',
    rateCard: { id: 'rc1', name: 'Apple 2026', isGeneric: false, revision: 3 },
    cardRevision: 3,
    levyPct: 0,
    taxPct: null,
    priceSource: 'CARD',
    quoteId: null,
    quote: null,
    cardOnly: false,
    pickedQuoteId: null,
    edited: false,
    distanceKm: 12.4,
    waitMinutes: 43,
    freeWaitMinutes: 7,
    cardFreeWaitMinutes: null,
    quotedFreeWaitMinutes: null,
    cardFreeKm: 4,
    cardRatePerKm: 6,
    cardWaitRatePerMinute: 10,
    quotedFreeKm: null,
    quotedRatePerKm: null,
    quotedWaitRatePerMinute: null,
    consignment: {
      id: 'c1',
      orderNo: 'APX-20261201-0001',
      deliveredAt: new Date('2026-12-01T18:00:00Z'),
      serviceLevel: { id: 'sl1', name: 'Expedite' },
    },
    priceLines: [
      row({ kind: 'BASE', key: 'base', label: 'Base rate', amount: 100, sortOrder: 0 }),
      row({ kind: 'DISTANCE', key: 'distance', label: 'Distance', detail: '12.4 km, 4 free x 6', amount: 50.4, sortOrder: 1 }),
      row({ kind: 'WAITING', key: 'waiting', label: 'Waiting', detail: '43 min, 7 free x 10', amount: 360, sortOrder: 2 }),
      row({ kind: 'SERVICE', key: 'service:TG', label: 'Tailgate', amount: 15, sortOrder: 3 }),
    ],
    ...over,
  };
}

/** A job priced from its quote: distance charged from the quote, waiting from the card. */
function quotedLine() {
  return cardLine({
    priceSource: 'QUOTE',
    quoteId: 'q1',
    quote: { id: 'q1', ref: 'Q-000123', version: 2 },
    distanceKm: 30,
    waitMinutes: 62,
    freeWaitMinutes: 50,
    cardFreeWaitMinutes: 50,
    quotedFreeWaitMinutes: 40,
    quotedFreeKm: 0,
    quotedRatePerKm: 2,
    quotedWaitRatePerMinute: 0.5,
    priceLines: [
      row({ kind: 'BASE', key: 'base', label: 'Base rate', amount: 95, sortOrder: 0, cardAmount: 80, quotedAmount: 95, source: 'QUOTE', reason: 'Fragile load', reasonBy: 'Sam' }),
      row({ kind: 'DISTANCE', key: 'distance', label: 'Distance', detail: '30 km, 0 free x 2', amount: 60, sortOrder: 1, cardAmount: 156, quotedAmount: 60, cardDetail: '30 km, 4 free x 6', quotedDetail: '30 km, 0 free x 2', source: 'QUOTE' }),
      row({ kind: 'WAITING', key: 'waiting', label: 'Waiting', detail: '62 min, 50 free x 10', amount: 120, sortOrder: 2, cardAmount: 120, quotedAmount: 11, cardDetail: '62 min, 50 free x 10', quotedDetail: '62 min, 40 free x 0.5', source: 'CARD' }),
    ],
  });
}

type Saved = {
  key: string;
  amount: number;
  detail: string | null;
  source: string | null;
  cardAmount: number | null;
  quotedAmount: number | null;
  cardDetail: string | null;
  quotedDetail: string | null;
};
const savedData = () => vi.mocked(repo.replaceLinePrices).mock.calls[0]![2] as Record<string, unknown>;
const savedRows = () => vi.mocked(repo.replaceLinePrices).mock.calls[0]![3] as unknown as Saved[];
const byKey = (key: string) => savedRows().find((r) => r.key === key)!;

/** The PDF reads the working back with these; a recomputed row must still match. */
const PDF_KM = /^([\d.]+) km, ([\d.]+) free x ([\d.]+)$/;
const PDF_MIN = /^(\d+) min, (\d+) free x ([\d.]+)$/;

beforeEach(() => {
  vi.mocked(repo.findInvoiceById).mockResolvedValue(invoice() as never);
  vi.mocked(repo.findLine).mockResolvedValue(cardLine() as never);
  vi.mocked(repo.replaceLinePrices).mockResolvedValue(true);
  vi.mocked(repo.refreshTotals).mockResolvedValue({ id: 'inv1' } as never);
  vi.mocked(repo.findWaitWindows).mockResolvedValue(new Map());
  vi.mocked(repo.findUserName).mockResolvedValue('Ada Admin' as never);
  vi.mocked(repo.findAfterHoursService).mockResolvedValue(null as never);
  vi.mocked(waitsOf).mockReturnValue({ pickup: 25, delivery: 18 } as never);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('editLine — card terms on a job priced from the rate card', () => {
  it('works distance and waiting out again, stores the terms, and they win over a resent amount', async () => {
    await editLine('inv1', 'l1', {
      // The console resends the group; the stale distance must not undo the terms.
      distanceAmount: 50.4,
      rateTerms: { card: { freeKm: 2, ratePerKm: 5, freeWaitMinutes: 10, waitRatePerMinute: 2 } },
    } as never);

    // (12.4 - 2) x 5 = 52; (43 - 10) x 2 = 66.
    expect(byKey('distance')).toMatchObject({ amount: 52, detail: '12.4 km, 2 free x 5', source: null });
    expect(byKey('waiting')).toMatchObject({ amount: 66, detail: '43 min, 10 free x 2', source: null });
    expect(byKey('distance').detail).toMatch(PDF_KM);
    expect(byKey('waiting').detail).toMatch(PDF_MIN);
    expect(byKey('base')).toMatchObject({ amount: 100 });

    const data = savedData();
    expect(data).toMatchObject({
      cardFreeKm: 2,
      cardRatePerKm: 5,
      cardWaitRatePerMinute: 2,
      // Not quoted: the card's free minutes are the line's own.
      freeWaitMinutes: 10,
      baseAmount: 218,
      serviceAmount: 15,
      grandTotal: 233,
      edited: true,
    });
    expect(data).not.toHaveProperty('cardFreeWaitMinutes');
    expect(data).not.toHaveProperty('quotedFreeKm');
    expect(repo.refreshTotals).toHaveBeenCalledWith('inv1');
  });

  it('stores the terms but leaves the amounts alone when there is no distance or wait to work from', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(cardLine({ distanceKm: null, waitMinutes: null }) as never);
    await editLine('inv1', 'l1', {
      // The stored distance echoed back unchanged is accepted and ignored.
      distanceAmount: 50.4,
      rateTerms: { card: { freeKm: 2, ratePerKm: 5, freeWaitMinutes: 10, waitRatePerMinute: 2 } },
    } as never);

    // No figure to work from, so both rows keep their stored amount and working.
    expect(byKey('distance')).toMatchObject({ amount: 50.4, detail: '12.4 km, 4 free x 6' });
    expect(byKey('waiting')).toMatchObject({ amount: 360, detail: '43 min, 7 free x 10' });
    expect(savedData()).toMatchObject({ cardFreeKm: 2, cardRatePerKm: 5, cardWaitRatePerMinute: 2 });
  });

  it('refuses a typed distance amount even when there is no distance to work from', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(cardLine({ distanceKm: null, waitMinutes: null }) as never);
    await expect(
      editLine('inv1', 'l1', {
        distanceAmount: 70,
        rateTerms: { card: { freeKm: 2, ratePerKm: 5, freeWaitMinutes: 10, waitRatePerMinute: 2 } },
      } as never),
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
  });
});

describe('editLine — quote terms on a job priced from its quote', () => {
  beforeEach(() => {
    vi.mocked(repo.findLine).mockResolvedValue(quotedLine() as never);
  });

  it('updates the quoted amounts, and the charged amount only on rows charged from the quote', async () => {
    await editLine('inv1', 'l1', {
      rateTerms: { quote: { freeKm: 5, ratePerKm: 3, freeWaitMinutes: 20, waitRatePerMinute: 1 } },
    } as never);

    // Distance is charged from the quote: (30 - 5) x 3 = 75, charged.
    expect(byKey('distance')).toMatchObject({
      amount: 75,
      quotedAmount: 75,
      cardAmount: 156,
      source: 'QUOTE',
      detail: '30 km, 5 free x 3',
      quotedDetail: '30 km, 5 free x 3',
      cardDetail: '30 km, 4 free x 6',
    });
    // Waiting is charged from the card: the quoted side changes, the charge does not.
    expect(byKey('waiting')).toMatchObject({
      amount: 120,
      quotedAmount: 42,
      cardAmount: 120,
      source: 'CARD',
      detail: '62 min, 50 free x 10',
      quotedDetail: '62 min, 20 free x 1',
    });
    // The quote's reason on the base is untouched.
    expect(byKey('base')).toMatchObject({ amount: 95, source: 'QUOTE' });

    const data = savedData();
    expect(data).toMatchObject({
      quotedFreeKm: 5,
      quotedRatePerKm: 3,
      quotedFreeWaitMinutes: 20,
      quotedWaitRatePerMinute: 1,
      baseAmount: 95 + 75 + 120,
      edited: true,
    });
    // Waiting is charged from the card, so the line's free minutes stay the card's.
    expect(data).not.toHaveProperty('freeWaitMinutes');
    expect(data).not.toHaveProperty('cardFreeKm');
  });

  it('card terms on a quoted job move the card side and its free minutes', async () => {
    await editLine('inv1', 'l1', {
      rateTerms: { card: { freeKm: 10, ratePerKm: 4, freeWaitMinutes: 30, waitRatePerMinute: 2 } },
    } as never);

    // Distance is charged from the quote: only its card side moves. (30 - 10) x 4 = 80.
    expect(byKey('distance')).toMatchObject({ amount: 60, cardAmount: 80, quotedAmount: 60, source: 'QUOTE' });
    // Waiting is charged from the card: (62 - 30) x 2 = 64, charged.
    expect(byKey('waiting')).toMatchObject({ amount: 64, cardAmount: 64, source: 'CARD', detail: '62 min, 30 free x 2' });
    expect(savedData()).toMatchObject({ cardFreeWaitMinutes: 30, freeWaitMinutes: 30, cardFreeKm: 10 });
  });
});

describe('editLine — a quote side on a job with no quote', () => {
  it('is refused with 400 and nothing is written', async () => {
    await expect(
      editLine('inv1', 'l1', {
        rateTerms: { quote: { freeKm: 5, ratePerKm: 3, freeWaitMinutes: 20, waitRatePerMinute: 1 } },
      } as never),
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });
});

describe('repriceLine — puts the card terms back', () => {
  it('clears terms typed for the line and stores the card revision it priced from', async () => {
    // Terms were typed by hand earlier.
    vi.mocked(repo.findLine).mockResolvedValue(
      cardLine({ edited: true, cardFreeKm: 2, cardRatePerKm: 5, cardWaitRatePerMinute: 2, freeWaitMinutes: 10 }) as never,
    );
    vi.mocked(repo.findPriceableConsignment).mockResolvedValue({ id: 'c1' } as never);
    vi.mocked(priceMany).mockResolvedValue([
      {
        consignmentId: 'c1',
        orderNo: 'APX-20261201-0001',
        ok: true,
        problem: null,
        rateCardId: 'rc1',
        rateCardName: 'Apple 2026',
        rateCardIsGeneric: false,
        rateCardRevision: 4,
        cardTerms: { freeKm: 4, ratePerKm: 6, freeWaitMinutes: 7, waitRatePerMinute: 10 },
        quotedTerms: null,
        levyPct: 0,
        distanceKm: 12.4,
        waitMinutes: 43,
        freeWaitMinutes: 7,
        baseAmount: 510.4,
        serviceAmount: 15,
        levyAmount: 0,
        taxAmount: 0,
        grandTotal: 525.4,
        ratingNotes: '',
        lines: [],
        warnings: [],
        priceSource: 'CARD',
      },
    ] as never);

    await repriceLine('inv1', 'l1');

    expect(savedData()).toMatchObject({
      cardRevision: 4,
      cardFreeKm: 4,
      cardRatePerKm: 6,
      cardWaitRatePerMinute: 10,
      quotedFreeKm: null,
      quotedRatePerKm: null,
      quotedWaitRatePerMinute: null,
      freeWaitMinutes: 7,
      edited: false,
    });
  });
});

describe('price lines added by hand survive a reprice', () => {
  const added = [
    row({ kind: 'MANUAL', key: 'manual:0', label: 'Pallet wrap', detail: 'added by hand', amount: 25, sortOrder: 500 }),
    row({ kind: 'MANUAL', key: 'manual:1', label: 'Extra stop', detail: 'added by hand', amount: 12.5, sortOrder: 501 }),
  ];
  /** What a kept added line must still be, field for field. */
  const keptAdded = added.map(({ id: _id, ...r }) => r);

  /** The rate card's price for the job: a 10% levy on the carriage, 10% tax on the sub total. */
  const cardPriced = (over: Record<string, unknown> = {}) => ({
    consignmentId: 'c1',
    orderNo: 'APX-20261201-0001',
    ok: true,
    problem: null,
    rateCardId: 'rc1',
    rateCardName: 'Apple 2026',
    rateCardIsGeneric: false,
    rateCardRevision: 4,
    cardTerms: { freeKm: 4, ratePerKm: 6, freeWaitMinutes: 7, waitRatePerMinute: 10 },
    quotedTerms: null,
    levyPct: 10,
    distanceKm: 12.4,
    waitMinutes: 43,
    freeWaitMinutes: 7,
    baseAmount: 510.4,
    serviceAmount: 15,
    levyAmount: 51.04,
    taxAmount: 57.64,
    grandTotal: 634.08,
    ratingNotes: '',
    lines: [
      { kind: 'BASE', key: 'base', label: 'Base rate', detail: null, amount: 100, sortOrder: 0, editable: true },
      { kind: 'DISTANCE', key: 'distance', label: 'Distance', detail: '12.4 km, 4 free x 6', amount: 50.4, sortOrder: 1, editable: true },
      { kind: 'WAITING', key: 'waiting', label: 'Waiting', detail: '43 min, 7 free x 10', amount: 360, sortOrder: 2, editable: true },
      { kind: 'SERVICE', key: 'service:TG', label: 'Tailgate', detail: null, amount: 15, sortOrder: 3, editable: true },
      { kind: 'LEVY', key: 'levy', label: 'Levy 10%', detail: '10% of 510.40 base price', amount: 51.04, sortOrder: 4, editable: false },
      { kind: 'TAX', key: 'tax', label: 'Tax', detail: '10% of 576.44 sub total', amount: 57.64, sortOrder: 5, editable: false },
    ],
    warnings: [],
    priceSource: 'CARD',
    ...over,
  });

  const allRows = () => savedRows() as unknown as Array<Record<string, unknown>>;
  const addedRows = () => allRows().filter((r) => r.kind === 'MANUAL');

  beforeEach(() => {
    vi.mocked(repo.findInvoiceById).mockResolvedValue({ ...invoice(), taxPct: 10 } as never);
    vi.mocked(repo.findLine).mockResolvedValue(
      cardLine({
        edited: true,
        levyPct: 10,
        priceLines: [
          // Typed over by hand: a reprice puts the card's base back.
          row({ kind: 'BASE', key: 'base', label: 'Base rate', detail: 'edited by hand', amount: 140, sortOrder: 0 }),
          row({ kind: 'SERVICE', key: 'service:TG', label: 'Tailgate', amount: 15, sortOrder: 3 }),
          ...added,
          row({ kind: 'LEVY', key: 'levy', label: 'Levy 10%', amount: 14, sortOrder: 900, editable: false }),
          row({ kind: 'TAX', key: 'tax', label: 'Tax', amount: 21.15, sortOrder: 950, editable: false }),
        ],
      }) as never,
    );
    vi.mocked(repo.findPriceableConsignment).mockResolvedValue({ id: 'c1' } as never);
    vi.mocked(priceMany).mockResolvedValue([cardPriced()] as never);
  });

  it('Reprice keeps both, rebuilds the priced rows, and totals them as a hand edit does', async () => {
    await repriceLine('inv1', 'l1');

    expect(addedRows()).toEqual(keptAdded);
    // The hand-typed base is the card's again; the levy rides on the carriage only.
    expect(byKey('base')).toMatchObject({ amount: 100, detail: null });
    expect(byKey('levy')).toMatchObject({ amount: 51.04 });
    // Taxed with the rest: 510.40 + (15 + 25 + 12.50) + 51.04 = 613.94; 10% = 61.39.
    expect(byKey('tax')).toMatchObject({ amount: 61.39, detail: '10% of 613.94 sub total' });
    expect(allRows().map((r) => r.key)).toEqual([
      'base', 'distance', 'waiting', 'service:TG', 'levy', 'manual:0', 'manual:1', 'tax',
    ]);
    const repriced = savedData();
    expect(repriced).toMatchObject({
      baseAmount: 510.4,
      serviceAmount: 52.5,
      levyAmount: 51.04,
      taxAmount: 61.39,
      grandTotal: 675.33,
      cardRevision: 4,
      taxPct: null,
      // The added lines are still hand additions, so the line stays edited.
      edited: true,
    });

    // The same rows through a hand edit that changes nothing give the same totals.
    const stored = allRows().map((r) => row(r));
    vi.mocked(repo.replaceLinePrices).mockClear();
    vi.mocked(repo.findLine).mockResolvedValue(cardLine({ levyPct: 10, priceLines: stored }) as never);
    await editLine('inv1', 'l1', {} as never);
    const { baseAmount, serviceAmount, levyAmount, taxAmount, grandTotal } = repriced;
    expect(savedData()).toMatchObject({ baseAmount, serviceAmount, levyAmount, taxAmount, grandTotal });
  });

  it('a quote version picked for the job keeps them too', async () => {
    vi.mocked(repo.findQuoteForPick).mockResolvedValue({ id: 'q2', consignmentId: 'c1', ref: 'Q-000124', version: 3 } as never);
    vi.mocked(repo.findQuoteRef).mockResolvedValue({ id: 'q2', ref: 'Q-000124', version: 3 } as never);
    vi.mocked(priceMany).mockResolvedValue([
      cardPriced({
        priceSource: 'QUOTE',
        quoteId: 'q2',
        levyPct: 0,
        baseAmount: 300,
        serviceAmount: 15,
        levyAmount: 0,
        taxAmount: 31.5,
        grandTotal: 346.5,
        lines: [
          { kind: 'BASE', key: 'base', label: 'Base rate', detail: null, amount: 300, sortOrder: 0, editable: true, cardAmount: 100, quotedAmount: 300, source: 'QUOTE', reason: 'Two-man lift', reasonBy: 'Sam' },
          { kind: 'SERVICE', key: 'service:TG', label: 'Tailgate', detail: null, amount: 15, sortOrder: 1, editable: true, cardAmount: 15, quotedAmount: 15, source: 'QUOTE' },
          { kind: 'TAX', key: 'tax', label: 'Tax', detail: '10% of 315.00 sub total', amount: 31.5, sortOrder: 950, editable: false, cardAmount: 11.5, quotedAmount: 31.5, source: null },
        ],
      }),
    ] as never);

    await setLineQuote('inv1', 'l1', { quoteId: 'q2' } as never, { id: 'u1', email: 'ada@example.com' });

    expect(addedRows()).toEqual(keptAdded);
    expect(byKey('base')).toMatchObject({ amount: 300, source: 'QUOTE' });
    // 300 + (15 + 25 + 12.50) = 352.50; 10% = 35.25.
    expect(byKey('tax')).toMatchObject({ amount: 35.25, detail: '10% of 352.50 sub total' });
    expect(savedData()).toMatchObject({
      priceSource: 'QUOTE',
      quote: { connect: { id: 'q2' } },
      pickedQuote: { connect: { id: 'q2' } },
      cardOnly: false,
      baseAmount: 300,
      serviceAmount: 52.5,
      levyAmount: 0,
      taxAmount: 35.25,
      grandTotal: 387.75,
      edited: true,
    });
    // The log rows record the line's new total, added lines included.
    const logs = vi.mocked(repo.replaceLinePrices).mock.calls[0]![4] as Array<{ field: string; amount: number }>;
    expect(logs.map((l) => [l.field, l.amount])).toEqual([
      ['priceSource', 387.75],
      ['quoteVersion', 387.75],
    ]);
  });

  it('a Reprice with no added lines leaves the line not edited', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(
      cardLine({
        edited: true,
        levyPct: 10,
        priceLines: [
          row({ kind: 'BASE', key: 'base', label: 'Base rate', detail: 'edited by hand', amount: 140, sortOrder: 0 }),
          row({ kind: 'SERVICE', key: 'service:TG', label: 'Tailgate', amount: 15, sortOrder: 3 }),
        ],
      }) as never,
    );

    await repriceLine('inv1', 'l1');

    expect(addedRows()).toEqual([]);
    // Exactly the card's price, as before.
    expect(savedData()).toMatchObject({ serviceAmount: 15, taxAmount: 57.64, grandTotal: 634.08, edited: false });
  });

  it('a hand edit sending an empty list of added lines still removes them', async () => {
    await editLine('inv1', 'l1', { manualLines: [] } as never);

    expect(addedRows()).toEqual([]);
    // Base 140, levy 10% = 14; 140 + 15 + 14 = 169; tax 16.90.
    expect(savedData()).toMatchObject({ baseAmount: 140, serviceAmount: 15, levyAmount: 14, taxAmount: 16.9, grandTotal: 185.9 });
    // The base typed earlier is still a hand change, so the line stays edited.
    expect(savedData()).toMatchObject({ edited: true });
  });
});

describe('editLine — edited only while a hand change remains', () => {
  const added = [
    row({ kind: 'MANUAL', key: 'manual:0', label: 'Pallet wrap', detail: 'added by hand', amount: 25, sortOrder: 500 }),
    row({ kind: 'MANUAL', key: 'manual:1', label: 'Extra stop', detail: 'added by hand', amount: 12.5, sortOrder: 501 }),
  ];
  /** A card job whose base is the card's own (100) unless `base` says otherwise. */
  const lineWith = (over: { edited: boolean; base?: ReturnType<typeof row>; manual?: unknown[] }) =>
    cardLine({
      edited: over.edited,
      levyPct: 10,
      priceLines: [
        over.base ?? row({ kind: 'BASE', key: 'base', label: 'Base rate', amount: 100, sortOrder: 0 }),
        row({ kind: 'SERVICE', key: 'service:TG', label: 'Tailgate', amount: 15, sortOrder: 3 }),
        ...(over.manual ?? added),
        row({ kind: 'LEVY', key: 'levy', label: 'Levy 10%', amount: 10, sortOrder: 900, editable: false }),
        row({ kind: 'TAX', key: 'tax', label: 'Tax', amount: 16.25, sortOrder: 950, editable: false }),
      ],
    });
  const typedBase = (amount: number) =>
    row({ kind: 'BASE', key: 'base', label: 'Base rate', detail: 'edited by hand', amount, sortOrder: 0 });

  beforeEach(() => {
    vi.mocked(repo.findInvoiceById).mockResolvedValue({ ...invoice(), taxPct: 10 } as never);
  });

  it('removing the only added lines clears it', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(lineWith({ edited: true }) as never);
    await editLine('inv1', 'l1', { manualLines: [] } as never);

    expect(savedRows().some((r) => r.key.startsWith('manual:'))).toBe(false);
    expect(savedData()).toMatchObject({ serviceAmount: 15, edited: false });
  });

  it('removing the added lines keeps it while a typed base remains', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(lineWith({ edited: true, base: typedBase(140) }) as never);
    await editLine('inv1', 'l1', { manualLines: [] } as never);

    expect(savedData()).toMatchObject({ baseAmount: 140, edited: true });
  });

  it('a base typed back to the card price still reads as typed: the card price was not kept', async () => {
    // A card job stores no system price for a row once it is typed over, so
    // 100 cannot be told from any other typed amount; a Reprice clears it.
    vi.mocked(repo.findLine).mockResolvedValue(lineWith({ edited: true, base: typedBase(140), manual: [] }) as never);
    await editLine('inv1', 'l1', { baseAmount: 100 } as never);

    expect(byKey('base')).toMatchObject({ amount: 100, detail: 'edited by hand' });
    expect(savedData()).toMatchObject({ edited: true });
  });

  it('a save that changes nothing leaves the flag as it was, either way', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(lineWith({ edited: true }) as never);
    await editLine('inv1', 'l1', {} as never);
    expect(savedData()).toMatchObject({ edited: true });

    vi.mocked(repo.replaceLinePrices).mockClear();
    // Inconsistent on purpose (added lines, yet not edited): a no-op must not "fix" it.
    vi.mocked(repo.findLine).mockResolvedValue(lineWith({ edited: false }) as never);
    await editLine('inv1', 'l1', { manualLines: [{ label: 'Pallet wrap', amount: 25 }, { label: 'Extra stop', amount: 12.5 }] } as never);
    expect(savedData()).toMatchObject({ edited: false });
  });

  it('a tax % typed back to the invoice rate clears it', async () => {
    vi.mocked(repo.findLine).mockResolvedValue({ ...lineWith({ edited: true, manual: [] }), taxPct: 20 } as never);
    await editLine('inv1', 'l1', { taxPct: 10 } as never);

    expect(savedData()).toMatchObject({ taxPct: 10, edited: false });
  });
});

describe('the line as the detail screen reads it', () => {
  it('names the card, says when it has changed since, and reports both sides\' terms', async () => {
    // The columns the detail DTO reads that the edit tests do not need.
    const dtoColumns = {
      baseAmount: 510.4,
      serviceAmount: 15,
      levyAmount: 0,
      taxAmount: 0,
      grandTotal: 525.4,
      ratingNotes: '',
      quoteNote: null,
      cardLevyPct: null,
      quotedLevyPct: null,
      cardGrandTotal: null,
      quotedGrandTotal: null,
      consignment: {
        id: 'c1',
        orderNo: 'APX-20261201-0001',
        clientReference: null,
        status: 'DELIVERED',
        deliveredAt: new Date('2026-12-01T18:00:00Z'),
        pickedUpAt: null,
        createdAt: new Date('2026-12-01T09:00:00Z'),
        senderName: 'S',
        senderLine1: '1 King St',
        senderCity: 'Toronto',
        senderProvince: 'ON',
        senderPostcode: 'M5H 1A1',
        receiverName: 'R',
        receiverLine1: '2 Queen St',
        receiverCity: 'Toronto',
        receiverProvince: 'ON',
        receiverPostcode: 'M5H 2N2',
        serviceLevel: { id: 'sl1', name: 'Expedite' },
        items: [],
      },
    };
    const full = (over: Record<string, unknown>) => ({ ...cardLine(over), ...dtoColumns });
    vi.mocked(repo.findInvoiceById).mockResolvedValue(
      invoice([
        // Priced at revision 3; the card is now at 5.
        full({ id: 'l1', rateCard: { id: 'rc1', name: 'Apple 2026', isGeneric: false, revision: 5 } }),
        // Priced from the Generic card at its current revision.
        full({ id: 'l2', rateCardId: 'gen', rateCard: { id: 'gen', name: 'Generic', isGeneric: true, revision: 3 } }),
        // Priced before terms and revisions were kept: nothing to report.
        full({
          id: 'l3',
          rateCardId: null,
          rateCard: null,
          cardRevision: null,
          freeWaitMinutes: null,
          cardFreeKm: null,
          cardRatePerKm: null,
          cardWaitRatePerMinute: null,
        }),
        { ...quotedLine(), ...dtoColumns, id: 'l4' },
      ]) as never,
    );

    const dto = await getInvoice('inv1');
    const [l1, l2, l3, q] = dto.lines!;

    expect(l1).toMatchObject({
      rateCardId: 'rc1',
      rateCard: { id: 'rc1', name: 'Apple 2026', isGeneric: false },
      cardChanged: true,
      rateTerms: { card: { freeKm: 4, ratePerKm: 6, freeWaitMinutes: 7, waitRatePerMinute: 10 }, quote: null },
    });
    expect(l2).toMatchObject({ rateCard: { id: 'gen', name: 'Generic', isGeneric: true }, cardChanged: false });
    expect(l3).toMatchObject({ rateCard: null, cardChanged: false, rateTerms: { card: null, quote: null } });
    // A quoted job: the card side's free minutes are the card's own, not the line's.
    expect(q).toMatchObject({
      rateTerms: {
        card: { freeKm: 4, ratePerKm: 6, freeWaitMinutes: 50, waitRatePerMinute: 10 },
        quote: { freeKm: 0, ratePerKm: 2, freeWaitMinutes: 40, waitRatePerMinute: 0.5 },
      },
    });
  });
});

describe('rateCardPriced / rateCardProblem — did the card a line names actually price it?', () => {
  const RATE_MISS = 'This card has no rate to Peel on Car - Generic';
  const ZONE_MISS = 'Delivery postcode "L0S 1J0" is not in the "GTA" zone list';

  /** The columns the detail DTO reads beyond the edit fixtures. */
  const columns = {
    baseAmount: 0,
    serviceAmount: 0,
    levyAmount: 0,
    taxAmount: 0,
    grandTotal: 0,
    ratingNotes: '',
    quoteNote: null,
    cardLevyPct: null,
    quotedLevyPct: null,
    cardGrandTotal: null,
    quotedGrandTotal: null,
    consignment: {
      id: 'c1',
      orderNo: 'APX-20261201-0001',
      clientReference: null,
      status: 'DELIVERED',
      deliveredAt: new Date('2026-12-01T18:00:00Z'),
      pickedUpAt: null,
      createdAt: new Date('2026-12-01T09:00:00Z'),
      senderName: 'S',
      senderLine1: '1 King St',
      senderCity: 'Toronto',
      senderProvince: 'ON',
      senderPostcode: 'M5H 1A1',
      receiverName: 'R',
      receiverLine1: '2 Queen St',
      receiverCity: 'Toronto',
      receiverProvince: 'ON',
      receiverPostcode: 'M5H 2N2',
      serviceLevel: { id: 'sl1', name: 'Car - Generic' },
      items: [],
    },
  };
  const stored = (over: Record<string, unknown>) => ({ ...cardLine(), ...columns, ...over });
  const storedQuoted = (over: Record<string, unknown>) => ({ ...quotedLine(), ...columns, ...over });
  /** A quoted job whose customer card priced nothing and the Generic card could not either. */
  const cardMissNotes = (problem: string) =>
    ['Priced from quote Q-000123 v2 (by Sam).', 'Base rate = 95.00  (quoted)', `No rate card price for this job: ${problem}.`, 'Total = 95.00'].join('\n');

  it('a stored line says whether its card priced the job, and why not', async () => {
    vi.mocked(repo.findInvoiceById).mockResolvedValue(
      invoice([
        // (a) The customer's card priced it.
        stored({ id: 'l1' }),
        // (c) The Generic card priced it.
        stored({ id: 'l2', rateCardId: 'gen', rateCard: { id: 'gen', name: 'Generic', isGeneric: true, revision: 3 } }),
        // A quoted job whose card priced it too: the card's total is kept.
        storedQuoted({ id: 'l3', cardGrandTotal: 296 }),
        // (b) A quoted job: the customer card priced nothing, nor could Generic.
        storedQuoted({
          id: 'l4',
          cardFreeKm: null,
          cardRatePerKm: null,
          cardWaitRatePerMinute: null,
          cardFreeWaitMinutes: null,
          ratingNotes: cardMissNotes(RATE_MISS),
        }),
        // Card terms typed by hand do not make the card a pricer; no reason noted → plain fallback.
        storedQuoted({ id: 'l5', ratingNotes: 'Priced from quote Q-000123 v2 (by Sam).' }),
        // A reason that already reads on its own is kept as it is.
        storedQuoted({ id: 'l6', ratingNotes: cardMissNotes(ZONE_MISS) }),
        // Priced from the card because the saved quote was for another service level.
        stored({ id: 'l7', quoteId: 'q9', quoteNote: 'Quote Q-000009 v1 is for … — priced from rate card.' }),
        // No card at all: priced by hand.
        stored({ id: 'l8', rateCardId: null, rateCard: null }),
      ]) as never,
    );

    const dto = await getInvoice('inv1');
    const [l1, l2, l3, l4, l5, l6, l7, l8] = dto.lines!;

    expect(l1).toMatchObject({
      rateCard: { id: 'rc1', name: 'Apple 2026', isGeneric: false },
      rateCardPriced: true,
      rateCardProblem: null,
    });
    expect(l2).toMatchObject({
      rateCard: { id: 'gen', name: 'Generic', isGeneric: true },
      rateCardPriced: true,
      rateCardProblem: null,
    });
    expect(l3).toMatchObject({ rateCardPriced: true, rateCardProblem: null });
    // Still names the customer's card, so cardChanged keeps working.
    expect(l4).toMatchObject({
      rateCardId: 'rc1',
      rateCard: { id: 'rc1', name: 'Apple 2026', isGeneric: false },
      cardChanged: false,
      rateCardPriced: false,
      rateCardProblem: 'Apple 2026 has no rate to Peel on Car - Generic',
    });
    expect(l5).toMatchObject({ rateCardPriced: false, rateCardProblem: 'Apple 2026 has no price for this job' });
    expect(l6).toMatchObject({ rateCardPriced: false, rateCardProblem: ZONE_MISS });
    expect(l7).toMatchObject({ rateCardPriced: true, rateCardProblem: null });
    expect(l8).toMatchObject({ rateCard: null, rateCardPriced: false, rateCardProblem: null });
  });

  it('a priced job in the preview says the same, without the raw cardProblem', async () => {
    const TERMS = { freeKm: 4, ratePerKm: 6, freeWaitMinutes: 7, waitRatePerMinute: 10 };
    const priced = (id: string, over: Record<string, unknown>) => ({
      consignmentId: id,
      orderNo: `APX-${id}`,
      ok: true,
      problem: null,
      rateCardId: 'rc1',
      rateCardName: 'Apple 2026',
      rateCardIsGeneric: false,
      rateCardRevision: 3,
      cardTerms: TERMS,
      quotedTerms: null,
      levyPct: 0,
      distanceKm: 12.4,
      waitMinutes: 43,
      freeWaitMinutes: 7,
      baseAmount: 100,
      serviceAmount: 0,
      levyAmount: 0,
      taxAmount: 0,
      grandTotal: 100,
      ratingNotes: '',
      lines: [],
      warnings: [],
      ...over,
    });
    const unpriced = { ok: false, cardTerms: null, freeWaitMinutes: null, baseAmount: 0, grandTotal: 0 };
    const jobs = ['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => ({
      id,
      clientReference: null,
      deliveredAt: new Date('2026-12-01T18:00:00Z'),
      senderName: 'S',
      receiverName: 'R',
      receiverCity: 'Toronto',
      items: [],
    }));
    vi.mocked(repo.findClientById).mockResolvedValue({
      id: 'cl1',
      name: 'Apple Express',
      code: 'APX',
      taxExempt: false,
    } as never);
    vi.mocked(repo.getSettings).mockResolvedValue({ taxPct: 0 } as never);
    vi.mocked(repo.findInvoiceableConsignments).mockResolvedValue(jobs as never);
    vi.mocked(priceMany).mockResolvedValue([
      // (a) The customer's card priced it.
      priced('c1', {}),
      // (c) The Generic card priced it.
      priced('c2', { rateCardId: 'gen', rateCardName: 'Generic', rateCardIsGeneric: true }),
      // (b) The customer card priced nothing, nor could Generic: priceConsignment's answer.
      priced('c3', { ...unpriced, problem: `${RATE_MISS}.`, cardProblem: `${RATE_MISS}.` }),
      // A quoted job whose card priced nothing: ok (the quote priced it), the reason in cardProblem.
      priced('c4', { cardTerms: null, priceSource: 'QUOTE', quoteId: 'q1', cardProblem: ZONE_MISS }),
      // No card at all.
      priced('c5', { rateCardId: null, rateCardName: null, rateCardRevision: null, cardTerms: null }),
    ] as never);

    const out = await previewInvoice({
      clientId: 'cl1',
      from: new Date('2026-12-01T00:00:00Z'),
      to: new Date('2026-12-07T00:00:00Z'),
    } as never);
    const [j1, j2, j3, j4, j5] = out.jobs;

    expect(j1).toMatchObject({
      rateCard: { id: 'rc1', name: 'Apple 2026', isGeneric: false },
      rateCardPriced: true,
      rateCardProblem: null,
    });
    expect(j2).toMatchObject({
      rateCard: { id: 'gen', name: 'Generic', isGeneric: true },
      rateCardPriced: true,
      rateCardProblem: null,
    });
    expect(j3).toMatchObject({
      rateCard: { id: 'rc1', name: 'Apple 2026', isGeneric: false },
      rateCardPriced: false,
      rateCardProblem: 'Apple 2026 has no rate to Peel on Car - Generic',
    });
    expect(j4).toMatchObject({ rateCardPriced: false, rateCardProblem: ZONE_MISS });
    expect(j5).toMatchObject({ rateCard: null, rateCardPriced: false, rateCardProblem: null });
    for (const j of out.jobs) expect(j).not.toHaveProperty('cardProblem');
  });
});

describe('listLineServiceOptions', () => {
  const svc = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    name: id,
    defaultRate: 20,
    trigger: 'MANUAL',
    override: null,
    effective: { rate: 20 },
    ...over,
  });

  beforeEach(() => {
    vi.mocked(repo.findActiveCardFor).mockResolvedValue([
      { id: 'rc1', name: 'Apple 2026', isGeneric: false, revision: 3, zoneListId: 'zl1' },
    ] as never);
    vi.mocked(repo.findGenericCard).mockResolvedValue({
      id: 'gen',
      name: 'Generic',
      isGeneric: true,
      revision: 1,
      zoneListId: 'zl2',
    } as never);
    vi.mocked(servicesFor).mockImplementation((async (cardId: string) => {
      const all = [
        svc('TG'),
        svc('INSIDE'),
        svc('LIFT'),
        svc('NOPRICE', { defaultRate: null }),
        svc('AH', { trigger: 'AFTER_HOURS' }),
      ];
      if (cardId === 'rc1') {
        return all.map((s) => (s.id === 'TG' ? { ...s, override: { rate: 12 } } : s));
      }
      if (cardId === 'gen') {
        return all.map((s) =>
          s.id === 'TG' || s.id === 'INSIDE' ? { ...s, override: { rate: s.id === 'TG' ? 30 : 25 } } : s,
        );
      }
      return all;
    }) as never);
  });

  it('starts from the customer card that priced the job, then Generic, then standard; skips After Hour and unpriced', async () => {
    const out = await listLineServiceOptions('inv1', 'l1');

    expect(out.rateCard).toEqual({ id: 'rc1', name: 'Apple 2026', isGeneric: false });
    expect(out.services).toEqual([
      { id: 'TG', name: 'TG', rate: 12, source: 'CARD', onJob: true },
      { id: 'INSIDE', name: 'INSIDE', rate: 25, source: 'GENERIC', onJob: false },
      { id: 'LIFT', name: 'LIFT', rate: 20, source: 'STANDARD', onJob: false },
    ]);
    // The card on the line, not whatever the customer has in force now.
    expect(repo.findActiveCardFor).not.toHaveBeenCalled();
    expect(servicesFor).toHaveBeenCalledWith('rc1', 'sl1');
    // The Generic card in force on the delivery day, for the fallback.
    expect(repo.findGenericCard).toHaveBeenCalledWith(expect.any(Date));
    expect(servicesFor).toHaveBeenCalledWith('gen', 'sl1');
  });

  it('uses the line\'s own card even when the customer has a different card in force now', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(
      cardLine({
        rateCardId: 'old',
        rateCard: { id: 'old', name: 'Apple 2025', isGeneric: false, revision: 1 },
      }) as never,
    );
    const out = await listLineServiceOptions('inv1', 'l1');
    expect(out.rateCard).toEqual({ id: 'old', name: 'Apple 2025', isGeneric: false });
    expect(servicesFor).not.toHaveBeenCalledWith('rc1', expect.anything());
    // 'old' prices nothing for this level, so Generic then standard.
    expect(out.services.map((s) => [s.id, s.rate, s.source])).toEqual([
      ['TG', 30, 'GENERIC'],
      ['INSIDE', 25, 'GENERIC'],
      ['LIFT', 20, 'STANDARD'],
    ]);
  });

  it('starts from the Generic card when the Generic card priced the job, ignoring the customer card', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(
      cardLine({
        rateCardId: 'gen-old',
        rateCard: { id: 'gen-old', name: 'Generic 2025', isGeneric: true, revision: 2 },
      }) as never,
    );
    vi.mocked(servicesFor).mockImplementation((async (cardId: string) => {
      const all = [svc('TG'), svc('INSIDE'), svc('LIFT', { defaultRate: null })];
      return cardId === 'gen-old'
        ? all.map((s) => (s.id === 'INSIDE' ? { ...s, override: { rate: 18 } } : s))
        : cardId === 'rc1'
          ? all.map((s) => ({ ...s, override: { rate: 1 } }))
          : all;
    }) as never);

    const out = await listLineServiceOptions('inv1', 'l1');
    expect(out.rateCard).toEqual({ id: 'gen-old', name: 'Generic 2025', isGeneric: true });
    expect(out.services).toEqual([
      { id: 'TG', name: 'TG', rate: 20, source: 'STANDARD', onJob: true },
      { id: 'INSIDE', name: 'INSIDE', rate: 18, source: 'GENERIC', onJob: false },
    ]);
    // The Generic card that priced it, not the one in force now, and never the customer's.
    expect(repo.findGenericCard).not.toHaveBeenCalled();
    expect(repo.findActiveCardFor).not.toHaveBeenCalled();
    expect(servicesFor).not.toHaveBeenCalledWith('rc1', expect.anything());
  });

  it('uses the Generic card in force when no card priced the job, and reports no card', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(
      cardLine({ rateCardId: null, rateCard: null, priceSource: 'MANUAL' }) as never,
    );
    const out = await listLineServiceOptions('inv1', 'l1');
    expect(out.rateCard).toBeNull();
    expect(out.services.map((s) => [s.id, s.rate, s.source])).toEqual([
      ['TG', 30, 'GENERIC'],
      ['INSIDE', 25, 'GENERIC'],
      ['LIFT', 20, 'STANDARD'],
    ]);
    expect(repo.findActiveCardFor).not.toHaveBeenCalled();
  });

  it('offers standard prices when no card priced the job and no Generic card is in force', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(
      cardLine({ rateCardId: null, rateCard: null }) as never,
    );
    vi.mocked(repo.findGenericCard).mockResolvedValue(null as never);
    const out = await listLineServiceOptions('inv1', 'l1');
    expect(out.rateCard).toBeNull();
    expect(out.services.map((s) => [s.id, s.rate, s.source])).toEqual([
      ['TG', 20, 'STANDARD'],
      ['INSIDE', 20, 'STANDARD'],
      ['LIFT', 20, 'STANDARD'],
    ]);
  });

  it('offers standard prices only when the job has no service level', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(
      cardLine({
        rateCardId: null,
        rateCard: null,
        consignment: { id: 'c1', orderNo: 'APX-20261201-0001', deliveredAt: new Date(), serviceLevel: null },
      }) as never,
    );
    const out = await listLineServiceOptions('inv1', 'l1');
    expect(out.rateCard).toBeNull();
    expect(out.services.every((s) => s.source === 'STANDARD')).toBe(true);
    expect(repo.findActiveCardFor).not.toHaveBeenCalled();
    expect(repo.findGenericCard).not.toHaveBeenCalled();
  });
});
