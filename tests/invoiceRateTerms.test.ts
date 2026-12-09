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
  findActiveCardFor: vi.fn(),
  findGenericCard: vi.fn(),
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
  repriceLine,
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
      distanceAmount: 70,
      rateTerms: { card: { freeKm: 2, ratePerKm: 5, freeWaitMinutes: 10, waitRatePerMinute: 2 } },
    } as never);

    // No figure to work from, so the amount sent for distance applies as typed.
    expect(byKey('distance')).toMatchObject({ amount: 70, detail: 'edited by hand' });
    expect(byKey('waiting')).toMatchObject({ amount: 360, detail: '43 min, 7 free x 10' });
    expect(savedData()).toMatchObject({ cardFreeKm: 2, cardRatePerKm: 5, cardWaitRatePerMinute: 2 });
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
