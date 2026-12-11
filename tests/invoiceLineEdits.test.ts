/**
 * Editing a quoted job's prices on an invoice, and refusing a stale write.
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
  // The After Hour Charge's row may be re-priced by hand; the service looks it up.
  findAfterHoursService: vi.fn(),
}));
vi.mock('../src/modules/invoices/pricing.service.js', () => ({
  priceMany: vi.fn(),
  waitsOf: vi.fn(),
}));

import * as repo from '../src/modules/invoices/invoices.repository.js';
import { editLine, setLinePriceSource } from '../src/modules/invoices/invoices.service.js';

const READ_AT = new Date('2026-12-07T10:00:00.123Z');

const invoice = {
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
  _count: { lines: 0 },
  lines: [],
  sends: [],
};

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

/** A quoted job: base and Tailgate differ from the card, each with a reason. */
function quotedLine() {
  return {
    id: 'l1',
    invoiceId: 'inv1',
    consignmentId: 'c1',
    updatedAt: READ_AT,
    levyPct: 0,
    priceSource: 'QUOTE',
    cardLevyPct: 0,
    quotedLevyPct: 0,
    freeWaitMinutes: 50,
    cardFreeWaitMinutes: 50,
    quotedFreeWaitMinutes: 50,
    consignment: { id: 'c1', orderNo: 'APX-20261201-0001' },
    quote: { id: 'q1', ref: 'Q-000123', version: 2 },
    priceLines: [
      row({ kind: 'BASE', key: 'base', label: 'Base rate', amount: 95, sortOrder: 0, cardAmount: 80, quotedAmount: 95, source: 'QUOTE', reason: 'Fragile load', reasonBy: 'Sam' }),
      row({ kind: 'DISTANCE', key: 'distance', label: 'Distance', detail: '30 km, 0 free x 2', amount: 60, sortOrder: 1, cardAmount: 60, quotedAmount: 60, source: 'QUOTE' }),
      row({ kind: 'WAITING', key: 'waiting', label: 'Waiting', detail: '62 min, 50 free x 0.75', amount: 9, sortOrder: 2, cardAmount: 9, quotedAmount: 9, source: 'QUOTE' }),
      row({ kind: 'SERVICE', key: 'service:TG', label: 'Tailgate', amount: 10, sortOrder: 3, cardAmount: 15, quotedAmount: 10, source: 'QUOTE', reason: 'Loyalty discount', reasonBy: 'Sam' }),
    ],
  };
}

type Saved = { key: string; amount: number; detail: string | null; source: string | null; reason: string | null };
const savedRows = () => vi.mocked(repo.replaceLinePrices).mock.calls[0]![3] as unknown as Saved[];
const byKey = (key: string) => savedRows().find((r) => r.key === key)!;

beforeEach(() => {
  vi.mocked(repo.findInvoiceById).mockResolvedValue(invoice as never);
  vi.mocked(repo.findLine).mockResolvedValue(quotedLine() as never);
  vi.mocked(repo.replaceLinePrices).mockResolvedValue(true);
  vi.mocked(repo.refreshTotals).mockResolvedValue({ id: 'inv1' });
  vi.mocked(repo.findWaitWindows).mockResolvedValue(new Map());
  vi.mocked(repo.findUserName).mockResolvedValue('Ada Admin' as never);
  // No After Hour Charge service: every row keeps its stored editable flag.
  vi.mocked(repo.findAfterHoursService).mockResolvedValue(null as never);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('editLine — a group resaved with one value changed', () => {
  it('keeps the quote reason and working on every value that did not change', async () => {
    // The console sends the whole Base group and every service, though only
    // the Tailgate charge changed and a manual line was added.
    await editLine('inv1', 'l1', {
      baseAmount: 95,
      distanceAmount: 60,
      waitingAmount: 9,
      serviceAmounts: [{ key: 'service:TG', amount: 12 }],
      manualLines: [{ label: 'Extra stop', amount: 5 }],
    } as never);

    expect(byKey('base')).toMatchObject({ amount: 95, source: 'QUOTE', reason: 'Fragile load', detail: null });
    expect(byKey('distance')).toMatchObject({ amount: 60, source: 'QUOTE', detail: '30 km, 0 free x 2' });
    expect(byKey('waiting')).toMatchObject({ amount: 9, source: 'QUOTE', detail: '62 min, 50 free x 0.75' });
    // The one value that did change is typed by hand.
    expect(byKey('service:TG')).toMatchObject({ amount: 12, source: null, detail: 'edited by hand' });
    expect(byKey('manual:0')).toMatchObject({ amount: 5 });
  });

  it('treats a changed service as typed by hand', async () => {
    await editLine('inv1', 'l1', { serviceAmounts: [{ key: 'service:TG', amount: 12 }] } as never);
    expect(byKey('service:TG')).toMatchObject({ amount: 12, source: null, detail: 'edited by hand' });
    expect(byKey('base')).toMatchObject({ source: 'QUOTE', reason: 'Fragile load' });
  });
});

describe('editLine — Distance and Waiting are worked out from their terms, never typed', () => {
  const REFUSED =
    'Distance and Waiting are worked out from their terms — change Free km / Price per km or Free waiting / Waiting price per min instead.';

  it('refuses a typed Distance amount that differs from the stored one, writing nothing', async () => {
    await expect(
      editLine('inv1', 'l1', { baseAmount: 99, distanceAmount: 75 } as never),
    ).rejects.toMatchObject({ status: 400, message: REFUSED });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });

  it('refuses a typed Waiting amount that differs from the stored one, writing nothing', async () => {
    await expect(editLine('inv1', 'l1', { waitingAmount: 12 } as never)).rejects.toMatchObject({
      status: 400,
      message: REFUSED,
    });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();
  });

  it('refuses a Distance amount for a job with no Distance row unless it is 0', async () => {
    const line = quotedLine();
    line.priceLines = line.priceLines.filter((p) => (p as { key?: unknown }).key !== 'distance');
    vi.mocked(repo.findLine).mockResolvedValue(line as never);
    await expect(editLine('inv1', 'l1', { distanceAmount: 5 } as never)).rejects.toMatchObject({ status: 400 });
    expect(repo.replaceLinePrices).not.toHaveBeenCalled();

    await editLine('inv1', 'l1', { distanceAmount: 0, baseAmount: 99 } as never);
    // Accepted and ignored: no Distance row is invented.
    expect(savedRows().some((r) => r.key === 'distance')).toBe(false);
  });

  it('accepts and ignores a Distance and Waiting amount equal to the stored one', async () => {
    await editLine('inv1', 'l1', { distanceAmount: 60.0, waitingAmount: 9 } as never);
    expect(byKey('distance')).toMatchObject({ amount: 60, source: 'QUOTE', detail: '30 km, 0 free x 2' });
    expect(byKey('waiting')).toMatchObject({ amount: 9, source: 'QUOTE', detail: '62 min, 50 free x 0.75' });
  });

  it('still works Distance and Waiting out again from rateTerms', async () => {
    vi.mocked(repo.findLine).mockResolvedValue({ ...quotedLine(), distanceKm: 30, waitMinutes: 62 } as never);
    await editLine('inv1', 'l1', {
      // An older console echoing the stored amounts alongside new terms.
      distanceAmount: 60,
      waitingAmount: 9,
      rateTerms: { quote: { freeKm: 5, ratePerKm: 3, freeWaitMinutes: 20, waitRatePerMinute: 1 } },
    } as never);
    // (30 - 5) x 3 = 75; (62 - 20) x 1 = 42 — both rows are charged from the quote.
    expect(byKey('distance')).toMatchObject({ amount: 75, detail: '30 km, 5 free x 3', source: 'QUOTE' });
    expect(byKey('waiting')).toMatchObject({ amount: 42, detail: '62 min, 20 free x 1', source: 'QUOTE' });
  });

  it('still lets the Base amount be typed', async () => {
    await editLine('inv1', 'l1', { baseAmount: 120 } as never);
    expect(byKey('base')).toMatchObject({ amount: 120, source: null, detail: 'edited by hand' });
    expect(byKey('distance')).toMatchObject({ amount: 60, source: 'QUOTE' });
  });
});

describe('a line changed by someone else after it was read', () => {
  beforeEach(() => {
    vi.mocked(repo.replaceLinePrices).mockResolvedValue(false);
  });

  it('refuses a hand edit with 409 and touches no totals', async () => {
    await expect(editLine('inv1', 'l1', { baseAmount: 120 } as never)).rejects.toMatchObject({
      status: 409,
    });
    expect(vi.mocked(repo.replaceLinePrices).mock.calls[0]![1]).toBe(READ_AT);
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });

  it('refuses a price-source switch with 409, its log row unwritten', async () => {
    await expect(
      setLinePriceSource('inv1', 'l1', { key: 'base', source: 'CARD' } as never, {
        id: 'u1',
        email: 'ada@example.com',
      }),
    ).rejects.toMatchObject({ status: 409 });
    const call = vi.mocked(repo.replaceLinePrices).mock.calls[0]!;
    expect(call[1]).toBe(READ_AT);
    // The log row rode in the guarded write, so refusing it wrote no log either.
    expect(call[4]).toHaveLength(1);
    expect(repo.refreshTotals).not.toHaveBeenCalled();
  });
});
