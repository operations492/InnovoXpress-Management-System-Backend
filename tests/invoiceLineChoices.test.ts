/**
 * The admin's per-line choices on an invoice and the rates an operator may type:
 * a quote version or "Rate card" picked for one job, "Use rate card price" for
 * the whole invoice, and the levy % / tax % / After Hour Charge edits.
 * Pure: every repository call and the pricing engine are mocked; nothing
 * touches the database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/modules/invoices/invoices.repository.js', () => ({
  findInvoiceById: vi.fn(),
  // "Use rate card price" re-reads the status before each line.
  findInvoiceStatus: vi.fn(),
  findLine: vi.fn(),
  replaceLinePrices: vi.fn(),
  refreshTotals: vi.fn(),
  findWaitWindows: vi.fn(),
  findUserName: vi.fn(),
  findAfterHoursService: vi.fn(),
  findQuoteForPick: vi.fn(),
  findPriceableConsignment: vi.fn(),
  findQuoteRef: vi.fn(),
}));
vi.mock('../src/modules/invoices/pricing.service.js', () => ({
  priceMany: vi.fn(),
  waitsOf: vi.fn(),
}));

import * as repo from '../src/modules/invoices/invoices.repository.js';
import { priceMany, waitsOf } from '../src/modules/invoices/pricing.service.js';
import {
  editLine,
  setLineQuote,
  useCardPrices,
} from '../src/modules/invoices/invoices.service.js';

const READ_AT = new Date('2026-12-07T10:00:00.123Z');
const actor = { id: 'u1', email: 'ada@example.com' };

/* ------------------------------------------------------------ fixtures */

const priceRow = (over: Record<string, unknown>) => ({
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

function consignment(id: string, orderNo: string) {
  return {
    id,
    orderNo,
    clientReference: null,
    status: 'DELIVERED',
    deliveredAt: null,
    pickedUpAt: null,
    createdAt: new Date('2026-12-01T12:00:00Z'),
    senderName: 'Depot',
    senderLine1: null,
    senderCity: null,
    senderProvince: null,
    senderPostcode: null,
    receiverName: 'Customer',
    receiverLine1: null,
    receiverCity: null,
    receiverProvince: null,
    receiverPostcode: null,
    items: [{ qty: 1, description: 'Box', weightLb: 10 }],
  };
}

/**
 * A quoted job priced from Q-000123 v2: carriage 150 (base 100 + distance 50),
 * Tailgate 20 (editable), the After Hour Charge 30 and a fuel surcharge 12 —
 * both added by the system, so stored editable:false — a 5% levy on the
 * carriage, and 10% tax on 219.50.
 */
function quotedLine(over: Record<string, unknown> = {}) {
  return {
    id: 'l1',
    invoiceId: 'inv1',
    consignmentId: 'c1',
    updatedAt: READ_AT,
    rateCardId: 'rc1',
    levyPct: 5,
    taxPct: null,
    distanceKm: 30,
    waitMinutes: 0,
    freeWaitMinutes: 50,
    baseAmount: 150,
    serviceAmount: 62,
    levyAmount: 7.5,
    taxAmount: 21.95,
    grandTotal: 241.45,
    ratingNotes: null,
    edited: false,
    priceSource: 'QUOTE',
    cardOnly: false,
    pickedQuoteId: null,
    quoteId: 'q1',
    quoteNote: null,
    cardLevyPct: 5,
    quotedLevyPct: 5,
    cardGrandTotal: 241.45,
    quotedGrandTotal: 241.45,
    cardFreeWaitMinutes: 50,
    quotedFreeWaitMinutes: 50,
    consignment: consignment('c1', 'APX-20261201-0001'),
    quote: {
      id: 'q1',
      ref: 'Q-000123',
      version: 2,
      createdAt: new Date('2026-11-30T09:00:00Z'),
      createdByName: 'Sam',
      createdByEmail: 'sam@example.com',
    },
    priceLines: [
      priceRow({ kind: 'BASE', key: 'base', label: 'Base rate', amount: 100, sortOrder: 0, cardAmount: 100, quotedAmount: 100, source: 'QUOTE' }),
      priceRow({ kind: 'DISTANCE', key: 'distance', label: 'Distance', amount: 50, sortOrder: 1, cardAmount: 50, quotedAmount: 50, source: 'QUOTE' }),
      priceRow({ kind: 'SERVICE', key: 'service:TG', label: 'Tailgate', amount: 20, sortOrder: 3, cardAmount: 20, quotedAmount: 20, source: 'QUOTE' }),
      priceRow({ kind: 'SERVICE', key: 'service:AH', label: 'After Hour Charge', amount: 30, sortOrder: 4, editable: false, cardAmount: 30, quotedAmount: 30, source: 'QUOTE' }),
      priceRow({ kind: 'SERVICE', key: 'service:FUEL', label: 'Fuel surcharge', amount: 12, sortOrder: 5, editable: false, cardAmount: 12, quotedAmount: 12, source: 'QUOTE' }),
      priceRow({ kind: 'LEVY', key: 'levy', label: 'Levy 5%', amount: 7.5, sortOrder: 900, editable: false, cardAmount: 7.5, quotedAmount: 7.5, source: 'QUOTE' }),
      priceRow({ kind: 'TAX', key: 'tax', label: 'Tax', amount: 21.95, sortOrder: 950, editable: false }),
    ],
    ...over,
  };
}

function invoiceWith(lines: unknown[], over: Record<string, unknown> = {}) {
  return {
    id: 'inv1',
    number: 'INV-1001',
    status: 'OPEN',
    currency: 'CAD',
    taxPct: 10,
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
    ...over,
  };
}

/** What the pricing engine answers for one job: the rate card's price by default. */
function pricedJob(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    problem: null,
    consignmentId: 'c1',
    orderNo: 'APX-20261201-0001',
    rateCardId: 'rc1',
    levyPct: 5,
    distanceKm: 30,
    waitMinutes: 0,
    freeWaitMinutes: 50,
    baseAmount: 160,
    serviceAmount: 30,
    levyAmount: 8,
    taxAmount: 19.8,
    grandTotal: 217.8,
    ratingNotes: 'Rate card RC1',
    warnings: [],
    priceSource: 'CARD',
    quoteId: null,
    quoteNote: null,
    cardLevyPct: null,
    quotedLevyPct: null,
    cardGrandTotal: null,
    quotedGrandTotal: null,
    cardFreeWaitMinutes: null,
    quotedFreeWaitMinutes: null,
    lines: [
      { kind: 'BASE', key: 'base', label: 'Base rate', detail: null, amount: 160, sortOrder: 0, editable: true },
      { kind: 'SERVICE', key: 'service:AH', label: 'After Hour Charge', detail: null, amount: 30, sortOrder: 3, editable: true },
      { kind: 'LEVY', key: 'levy', label: 'Levy 5%', detail: null, amount: 8, sortOrder: 900, editable: false },
      { kind: 'TAX', key: 'tax', label: 'Tax', detail: null, amount: 19.8, sortOrder: 950, editable: false },
    ],
    ...over,
  };
}

/* -------------------------------------------------------------- helpers */

type Saved = {
  kind: string;
  key: string;
  label: string;
  amount: number;
  detail: string | null;
  source: string | null;
  cardAmount: number | null;
};
type Log = Record<string, unknown>;

const writeCall = (i = 0) => vi.mocked(repo.replaceLinePrices).mock.calls[i]!;
const savedData = (i = 0) => writeCall(i)[2] as unknown as Record<string, unknown>;
const savedRows = (i = 0) => writeCall(i)[3] as unknown as Saved[];
const savedLogs = (i = 0) => (writeCall(i)[4] ?? []) as unknown as Log[];
const rowByKey = (key: string, i = 0) => savedRows(i).find((r) => r.key === key);
const priceOpts = (i = 0) =>
  vi.mocked(priceMany).mock.calls[i]![1] as unknown as {
    taxPct: number;
    cardOnly?: ReadonlySet<string>;
    pickedQuotes?: ReadonlyMap<string, string>;
  };

beforeEach(() => {
  vi.mocked(repo.findInvoiceById).mockResolvedValue(invoiceWith([quotedLine()]) as never);
  vi.mocked(repo.findInvoiceStatus).mockResolvedValue({ status: 'OPEN', number: 'INV-1001' } as never);
  vi.mocked(repo.findLine).mockResolvedValue(quotedLine() as never);
  vi.mocked(repo.replaceLinePrices).mockResolvedValue(true);
  vi.mocked(repo.refreshTotals).mockResolvedValue({ id: 'inv1' } as never);
  vi.mocked(repo.findWaitWindows).mockResolvedValue(new Map());
  vi.mocked(repo.findUserName).mockResolvedValue('Ada Admin' as never);
  vi.mocked(repo.findAfterHoursService).mockResolvedValue({ id: 'AH' } as never);
  vi.mocked(repo.findPriceableConsignment).mockImplementation(
    async (id: string) => ({ id }) as never,
  );
  // Prisma returns a thenable client, not a plain promise: the cast is for tsc.
  vi.mocked(repo.findQuoteRef).mockImplementation(
    (async (id: string) => ({ id, ref: 'Q-000123', version: 1 })) as never,
  );
  vi.mocked(repo.findQuoteForPick).mockResolvedValue(null as never);
  vi.mocked(waitsOf).mockReturnValue({ pickup: null, delivery: null } as never);
  vi.mocked(priceMany).mockResolvedValue([pricedJob()] as never);
});

afterEach(() => {
  vi.clearAllMocks();
});

/* ------------------------------------------------------ typed rates (F3) */

describe('editLine — the levy % typed by hand', () => {
  it('recomputes the levy from the carriage and the tax on the new sub total, and saves the %', async () => {
    await editLine('inv1', 'l1', { levyPct: 10 } as never);

    // 10% of the carriage (150), not of carriage + services.
    expect(savedData()).toMatchObject({
      levyPct: 10,
      baseAmount: 150,
      serviceAmount: 62,
      levyAmount: 15,
      // 10% of 150 + 62 + 15 = 227.
      taxAmount: 22.7,
      grandTotal: 249.7,
      edited: true,
    });
    // The tax % was not typed, so none is stored for the line.
    expect(savedData()).not.toHaveProperty('taxPct');

    expect(rowByKey('levy')).toMatchObject({
      kind: 'LEVY',
      label: 'Levy 10%',
      detail: '10% of 150.00 base price',
      amount: 15,
      // A typed % is neither side's, so it is no longer a quoted price change…
      source: null,
      // …but the card's figure is kept for "Use card price".
      cardAmount: 7.5,
    });
    expect(rowByKey('tax')).toMatchObject({ amount: 22.7, detail: '10% of 227.00 sub total' });
    // Nothing else was touched.
    expect(rowByKey('base')).toMatchObject({ amount: 100, source: 'QUOTE' });
    expect(rowByKey('service:AH')).toMatchObject({ amount: 30, source: 'QUOTE' });
    expect(repo.refreshTotals).toHaveBeenCalledTimes(1);
  });

  it('the same levy % resent is not a hand edit: the levy row stays quoted', async () => {
    await editLine('inv1', 'l1', { levyPct: 5 } as never);
    expect(rowByKey('levy')).toMatchObject({ amount: 7.5, source: 'QUOTE' });
    expect(savedData()).toMatchObject({ levyPct: 5, levyAmount: 7.5, grandTotal: 241.45 });
  });
});

describe('editLine — the tax % typed by hand', () => {
  it('recomputes the tax at the typed % and stores it on the line', async () => {
    await editLine('inv1', 'l1', { taxPct: 20 } as never);

    expect(savedData()).toMatchObject({
      taxPct: 20,
      levyAmount: 7.5,
      // 20% of 150 + 62 + 7.5 = 219.50.
      taxAmount: 43.9,
      grandTotal: 263.4,
    });
    // The levy % was not typed, so it is not rewritten.
    expect(savedData()).not.toHaveProperty('levyPct');
    expect(rowByKey('tax')).toMatchObject({ amount: 43.9, detail: '20% of 219.50 sub total' });
    expect(rowByKey('levy')).toMatchObject({ amount: 7.5, source: 'QUOTE' });
  });

  it('a tax % typed earlier keeps applying to the next edit', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(quotedLine({ taxPct: 0 }) as never);
    await editLine('inv1', 'l1', { levyPct: 10 } as never);

    expect(savedData()).toMatchObject({ levyAmount: 15, taxAmount: 0, grandTotal: 227 });
    expect(rowByKey('tax')).toBeUndefined();
  });
});

describe('editLine — the After Hour Charge', () => {
  it('may be re-priced even though the system added it (stored editable:false)', async () => {
    const res = await editLine('inv1', 'l1', {
      serviceAmounts: [{ key: 'service:AH', amount: 45 }],
    } as never);

    expect(rowByKey('service:AH')).toMatchObject({
      amount: 45,
      source: null,
      detail: 'edited by hand',
    });
    // 20 + 45 + 12; levy unchanged (carriage only); tax on 150 + 77 + 7.5.
    expect(savedData()).toMatchObject({
      serviceAmount: 77,
      levyAmount: 7.5,
      taxAmount: 23.45,
      grandTotal: 257.95,
    });
    expect(repo.refreshTotals).toHaveBeenCalledTimes(1);

    // The detail reports the row editable although it was stored as not.
    const rows = (res as { lines: Array<{ priceLines: Array<{ key: string; editable: boolean }> }> })
      .lines[0]!.priceLines;
    expect(rows.find((p) => p.key === 'service:AH')!.editable).toBe(true);
    expect(rows.find((p) => p.key === 'service:FUEL')!.editable).toBe(false);
  });

  it('still refuses another system-added service with 400, writing nothing', async () => {
    await expect(
      editLine('inv1', 'l1', { serviceAmounts: [{ key: 'service:FUEL', amount: 1 }] } as never),
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });

  it('is refused like any system row when there is no After Hour Charge service', async () => {
    vi.mocked(repo.findAfterHoursService).mockResolvedValue(null as never);
    await expect(
      editLine('inv1', 'l1', { serviceAmounts: [{ key: 'service:AH', amount: 45 }] } as never),
    ).rejects.toMatchObject({ status: 400 });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
  });
});

/* --------------------------------------------------- quote version (F1) */

describe('setLineQuote — a quote version picked for one job', () => {
  it("refuses another job's quote with 400 and writes nothing", async () => {
    vi.mocked(repo.findQuoteForPick).mockResolvedValue({
      id: 'q9',
      ref: 'Q-000900',
      version: 1,
      consignmentId: 'c-other',
    } as never);

    await expect(setLineQuote('inv1', 'l1', { quoteId: 'q9' } as never, actor)).rejects.toMatchObject({
      status: 400,
    });
    expect(priceMany).not.toHaveBeenCalled();
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });

  it('refuses a quote id that does not exist with 400', async () => {
    await expect(setLineQuote('inv1', 'l1', { quoteId: 'nope' } as never, actor)).rejects.toMatchObject({
      status: 400,
    });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
  });

  it('prices from the picked version and stores the pick, clearing a typed tax %', async () => {
    // The line had a tax % typed by hand; picking a version puts the system's back.
    vi.mocked(repo.findLine).mockResolvedValue(quotedLine({ taxPct: 7 }) as never);
    vi.mocked(repo.findQuoteForPick).mockResolvedValue({
      id: 'q0',
      ref: 'Q-000123',
      version: 1,
      consignmentId: 'c1',
    } as never);
    vi.mocked(priceMany).mockResolvedValue([
      pricedJob({ priceSource: 'QUOTE', quoteId: 'q0', quotedLevyPct: 5 }),
    ] as never);

    await setLineQuote('inv1', 'l1', { quoteId: 'q0' } as never, actor);

    expect(priceMany).toHaveBeenCalledTimes(1);
    const opts = priceOpts();
    expect(opts.taxPct).toBe(10);
    expect(opts.pickedQuotes).toBeInstanceOf(Map);
    expect(opts.pickedQuotes!.get('c1')).toBe('q0');
    expect(opts.cardOnly).toBeUndefined();

    expect(writeCall()[0]).toBe('l1');
    expect(writeCall()[1]).toBe(READ_AT);
    expect(savedData()).toMatchObject({
      pickedQuote: { connect: { id: 'q0' } },
      cardOnly: false,
      taxPct: null,
      priceSource: 'QUOTE',
      quote: { connect: { id: 'q0' } },
      edited: false,
      grandTotal: 217.8,
    });

    const log = savedLogs().find((l) => l.field === 'quoteVersion');
    expect(log).toMatchObject({
      event: 'LINE_SOURCE_SWITCHED',
      label: 'Quote version',
      fromValue: 'Q-000123 v2',
      toValue: 'Q-000123 v1',
      quoteId: 'q0',
      quoteVersion: 1,
      actorUserId: 'u1',
      actorName: 'Ada Admin',
      invoiceLineId: 'l1',
      consignmentId: 'c1',
      amount: 217.8,
    });
    expect(repo.refreshTotals).toHaveBeenCalledTimes(1);
  });

  it('"Rate card" (null) prices card-only and stores cardOnly, dropping the old pick', async () => {
    vi.mocked(repo.findLine).mockResolvedValue(quotedLine({ pickedQuoteId: 'q0' }) as never);

    await setLineQuote('inv1', 'l1', { quoteId: null } as never, actor);

    expect(repo.findQuoteForPick).not.toHaveBeenCalled();
    const opts = priceOpts();
    expect(opts.cardOnly).toBeInstanceOf(Set);
    expect(opts.cardOnly!.has('c1')).toBe(true);
    expect(opts.pickedQuotes).toBeUndefined();

    expect(savedData()).toMatchObject({
      cardOnly: true,
      taxPct: null,
      priceSource: 'CARD',
      rateCard: { connect: { id: 'rc1' } },
      quote: { disconnect: true },
      pickedQuote: { disconnect: true },
    });
    const fields = savedLogs().map((l) => l.field);
    expect(fields).toContain('priceSource');
    expect(savedLogs().find((l) => l.field === 'quoteVersion')).toMatchObject({
      fromValue: 'Q-000123 v2',
      toValue: 'Rate card',
    });
  });

  it('"Rate card" with no card to price it is refused with 409, nothing written', async () => {
    vi.mocked(priceMany).mockResolvedValue([pricedJob({ rateCardId: null })] as never);
    await expect(setLineQuote('inv1', 'l1', { quoteId: null } as never, actor)).rejects.toMatchObject({
      status: 409,
    });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });

  it('"Rate card" on a card-priced line that carries an unmatched quote reprices but logs no version change', async () => {
    // Priced from the card already: the quote on the line did not match, so it
    // never priced the job and "Rate card" → "Rate card" is not a change.
    vi.mocked(repo.findLine).mockResolvedValue(
      quotedLine({ priceSource: 'CARD', quoteNote: 'Quote is for another service level' }) as never,
    );

    await setLineQuote('inv1', 'l1', { quoteId: null } as never, actor);

    // Still repriced and the choice stored…
    expect(repo.replaceLinePrices).toHaveBeenCalledTimes(1);
    expect(savedData()).toMatchObject({ cardOnly: true, priceSource: 'CARD', grandTotal: 217.8 });
    expect(repo.refreshTotals).toHaveBeenCalledTimes(1);
    // …but nothing logged: no version change, and CARD → CARD is no source switch.
    expect(savedLogs().find((l) => l.field === 'quoteVersion')).toBeUndefined();
    expect(savedLogs()).toEqual([]);
  });

  it('a picked version that falls back to the card logs "Rate card" as what priced it', async () => {
    vi.mocked(repo.findQuoteForPick).mockResolvedValue({
      id: 'q0',
      ref: 'Q-000123',
      version: 1,
      consignmentId: 'c1',
    } as never);
    // The picked version did not price the job (e.g. it is for another level).
    vi.mocked(priceMany).mockResolvedValue([pricedJob()] as never);

    await setLineQuote('inv1', 'l1', { quoteId: 'q0' } as never, actor);

    // The pick is stored, as asked…
    expect(savedData()).toMatchObject({
      pickedQuote: { connect: { id: 'q0' } },
      cardOnly: false,
      priceSource: 'CARD',
      quote: { disconnect: true },
    });
    // …and the log says what actually priced it, not what was asked for.
    expect(savedLogs().find((l) => l.field === 'quoteVersion')).toMatchObject({
      fromValue: 'Q-000123 v2',
      toValue: 'Rate card',
      // No quote priced it: the row names the one picked.
      quoteId: 'q0',
      quoteVersion: 1,
      amount: 217.8,
    });
    expect(savedLogs().map((l) => l.field)).toContain('priceSource');
  });

  it('a picked version not found names the version that did price it, and logs nothing when unchanged', async () => {
    vi.mocked(repo.findQuoteForPick).mockResolvedValue({
      id: 'q0',
      ref: 'Q-000123',
      version: 1,
      consignmentId: 'c1',
    } as never);
    // The engine fell back to the current version, q1 v2 — already pricing the line.
    vi.mocked(repo.findQuoteRef).mockImplementation(
      (async (id: string) => ({ id, ref: 'Q-000123', version: id === 'q1' ? 2 : 1 })) as never,
    );
    vi.mocked(priceMany).mockResolvedValue([
      pricedJob({ priceSource: 'QUOTE', quoteId: 'q1', quotedLevyPct: 5 }),
    ] as never);

    await setLineQuote('inv1', 'l1', { quoteId: 'q0' } as never, actor);

    expect(repo.findQuoteRef).toHaveBeenCalledWith('q1');
    expect(savedData()).toMatchObject({ pickedQuote: { connect: { id: 'q0' } }, priceSource: 'QUOTE' });
    expect(savedLogs().find((l) => l.field === 'quoteVersion')).toBeUndefined();
  });
});

/* ---------------------------------------------- use rate card price (F2) */

describe('useCardPrices — every job from the rate card', () => {
  const line2 = () =>
    quotedLine({
      id: 'l2',
      consignmentId: 'c2',
      quoteId: 'q2',
      consignment: consignment('c2', 'APX-20261201-0002'),
    });

  beforeEach(() => {
    vi.mocked(repo.findInvoiceById).mockResolvedValue(
      invoiceWith([quotedLine(), line2()]) as never,
    );
    vi.mocked(repo.findLine).mockImplementation(
      (async (_id: string, lineId: string) => (lineId === 'l2' ? line2() : quotedLine())) as never,
    );
    vi.mocked(priceMany).mockImplementation(async (jobs) => {
      const id = (jobs as Array<{ id: string }>)[0]!.id;
      return (
        id === 'c2'
          ? [
              pricedJob({
                ok: false,
                problem: 'No rate for this zone',
                consignmentId: 'c2',
                orderNo: 'APX-20261201-0002',
                rateCardId: null,
              }),
            ]
          : [pricedJob()]
      ) as never;
    });
  });

  it('skips a job the card cannot price, prices the rest, and refreshes totals once', async () => {
    const res = await useCardPrices('inv1', actor);

    expect(res.priced).toBe(1);
    expect(res.skipped).toEqual([
      {
        lineId: 'l2',
        orderNo: 'APX-20261201-0002',
        reason: expect.stringContaining('No rate for this zone'),
      },
    ]);
    expect(res.invoice).toMatchObject({ id: 'inv1' });

    // Only the priced job was written, card-only, with the typed tax cleared.
    expect(repo.replaceLinePrices).toHaveBeenCalledTimes(1);
    expect(writeCall()[0]).toBe('l1');
    expect(savedData()).toMatchObject({ cardOnly: true, priceSource: 'CARD', taxPct: null });

    // Both were asked of the card only.
    expect(priceMany).toHaveBeenCalledTimes(2);
    expect(priceOpts(0).cardOnly!.has('c1')).toBe(true);
    expect(priceOpts(1).cardOnly!.has('c2')).toBe(true);

    expect(repo.refreshTotals).toHaveBeenCalledTimes(1);
    expect(repo.refreshTotals).toHaveBeenCalledWith('inv1');
  });

  it('stops when the invoice is approved mid-run: the rest are skipped unchanged, the written one totalled', async () => {
    vi.mocked(repo.findInvoiceStatus)
      .mockResolvedValueOnce({ status: 'OPEN', number: 'INV-1001' } as never)
      .mockResolvedValue({ status: 'APPROVED', number: 'INV-1001' } as never);

    const res = await useCardPrices('inv1', actor);

    expect(repo.findInvoiceStatus).toHaveBeenCalledTimes(2);
    expect(repo.findInvoiceStatus).toHaveBeenCalledWith('inv1');
    expect(res.priced).toBe(1);
    expect(res.skipped).toEqual([
      {
        lineId: 'l2',
        orderNo: 'APX-20261201-0002',
        reason: 'Invoice was approved while pricing — not changed',
      },
    ]);
    // l2 was never read, priced or written.
    expect(repo.findLine).toHaveBeenCalledTimes(1);
    expect(priceMany).toHaveBeenCalledTimes(1);
    expect(repo.replaceLinePrices).toHaveBeenCalledTimes(1);
    expect(writeCall()[0]).toBe('l1');
    // l1 was written before the stop, so the totals are refreshed once.
    expect(repo.refreshTotals).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['approved', { status: 'APPROVED', number: 'INV-1001' }],
    ['deleted', null],
  ])('stops before the first line when the invoice was %s meanwhile, refreshing nothing', async (_, live) => {
    vi.mocked(repo.findInvoiceStatus).mockResolvedValue(live as never);

    const res = await useCardPrices('inv1', actor);

    expect(res.priced).toBe(0);
    expect(res.skipped.map((s) => s.lineId)).toEqual(['l1', 'l2']);
    expect(res.skipped.every((s) => s.reason === 'Invoice was approved while pricing — not changed')).toBe(
      true,
    );
    expect(repo.findLine).not.toHaveBeenCalled();
    expect(priceMany).not.toHaveBeenCalled();
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });

  it('a fault that is not a refusal is skipped as a server error, logged, and not shown raw', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(priceMany).mockImplementation(async (jobs) => {
      const id = (jobs as Array<{ id: string }>)[0]!.id;
      if (id === 'c1') throw new Error('ECONNRESET: terminating connection');
      return [pricedJob({ consignmentId: 'c2', orderNo: 'APX-20261201-0002' })] as never;
    });

    try {
      const res = await useCardPrices('inv1', actor);

      // The fault on l1 does not stop l2.
      expect(res.priced).toBe(1);
      expect(res.skipped).toEqual([
        { lineId: 'l1', orderNo: 'APX-20261201-0001', reason: 'Could not be priced — server error' },
      ]);
      expect(JSON.stringify(res.skipped)).not.toContain('ECONNRESET');
      expect(repo.replaceLinePrices).toHaveBeenCalledTimes(1);
      expect(writeCall()[0]).toBe('l2');
      expect(repo.refreshTotals).toHaveBeenCalledTimes(1);

      // Logged on the server with the invoice and the line.
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(String(consoleError.mock.calls[0]![0])).toContain('inv1');
      expect(String(consoleError.mock.calls[0]![0])).toContain('l1');
    } finally {
      consoleError.mockRestore();
    }
  });
});

/* -------------------------------------------------------- approved lock */

describe('an approved invoice', () => {
  beforeEach(() => {
    vi.mocked(repo.findInvoiceById).mockResolvedValue(
      invoiceWith([quotedLine()], { status: 'APPROVED' }) as never,
    );
  });

  it('refuses a quote version pick with 409', async () => {
    await expect(setLineQuote('inv1', 'l1', { quoteId: null } as never, actor)).rejects.toMatchObject({
      status: 409,
    });
    expect(repo.findLine).not.toHaveBeenCalled();
    expect(priceMany).not.toHaveBeenCalled();
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
  });

  it('refuses "Use rate card price" with 409', async () => {
    await expect(useCardPrices('inv1', actor)).rejects.toMatchObject({ status: 409 });
    expect(repo.findLine).not.toHaveBeenCalled();
    expect(priceMany).not.toHaveBeenCalled();
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });
});
