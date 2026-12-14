/**
 * The Generic rate card on invoices: who it prices, and that everything it does
 * not price ends exactly where it did before there was one.
 *
 * Fully mocked — the repository, the card quote and the routing engine — so no
 * database is touched. `quote.engine` is real: it is pure.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/modules/invoices/invoices.repository.js', () => ({
  findCurrentQuotes: vi.fn(),
  findQuotesByIds: vi.fn(),
  findWaitWindows: vi.fn(),
  findAfterHoursService: vi.fn(),
  findActiveCardFor: vi.fn(),
  findGenericCard: vi.fn(),
  findLevelAfterHours: vi.fn(),
  storeBillableDistance: vi.fn(),
}));
vi.mock('../src/modules/rateCards/rateCards.service.js', () => ({ quoteRateCard: vi.fn() }));
vi.mock('../src/modules/routing/routing.google.js', () => ({ billableDistanceM: vi.fn() }));

import * as repo from '../src/modules/invoices/invoices.repository.js';
import { quoteRateCard } from '../src/modules/rateCards/rateCards.service.js';
import { priceConsignment, priceMany } from '../src/modules/invoices/pricing.service.js';

const ctx = { taxPct: 0 };
const round2 = (n: number) => Math.round(n * 100) / 100;

/* ------------------------------------------------------------ fixtures */

const DELIVERED = new Date('2026-12-01T17:00:00Z'); // noon in Toronto, 1 Dec
const minutes = (from: Date, m: number) => new Date(from.getTime() + m * 60_000);
const PICKUP_ARRIVED = new Date('2026-12-01T14:00:00Z');
const DROP_ARRIVED = new Date('2026-12-01T16:30:00Z');

// 25 min at pickup + 18 min at delivery = 43 min.
const windows = {
  pickupArrivedAt: PICKUP_ARRIVED,
  pickupProvedAt: minutes(PICKUP_ARRIVED, 25),
  deliveryArrivedAt: DROP_ARRIVED,
  deliveryProvedAt: minutes(DROP_ARRIVED, 18),
};

function job(over: Record<string, unknown> = {}): repo.InvoiceableRow {
  return {
    id: 'c1',
    orderNo: 'ACM-20261201-0001',
    clientReference: null,
    deliveredAt: DELIVERED,
    senderName: 'Depot',
    senderCity: 'Mississauga',
    senderPostcode: 'L5T 2H5',
    senderLat: 43.6,
    senderLng: -79.7,
    receiverName: 'Shop',
    receiverCity: 'Mississauga',
    receiverPostcode: 'L5B 1M2',
    receiverLat: 43.59,
    receiverLng: -79.64,
    billableDistanceM: 12_400, // 12.40 km
    pickedUpAt: minutes(PICKUP_ARRIVED, 25),
    pickupAfter: null,
    deliverBefore: null,
    serviceLevelId: 'sl1',
    clientId: 'cl1',
    client: { name: 'Acme Freight' },
    serviceLevel: { name: 'Same Day' },
    items: [],
    services: [],
    ...over,
  } as unknown as repo.InvoiceableRow;
}

const CUSTOMER_CARD = {
  id: 'rc1',
  name: 'Acme 2026',
  levyPct: 0,
  currency: 'CAD',
  zoneListId: 'zl1',
  isGeneric: false,
  revision: 5,
};
const GENERIC = {
  id: 'gen',
  name: 'Generic',
  levyPct: 0,
  currency: 'CAD',
  zoneListId: 'zl-gen',
  isGeneric: true,
  revision: 3,
};

type T = { freeKm: number; ratePerKm: number; freeWaitMinutes: number; waitRatePerMinute: number };
const GENERIC_TERMS: T = { freeKm: 4, ratePerKm: 6, freeWaitMinutes: 7, waitRatePerMinute: 10 };
const CUSTOMER_TERMS: T = { freeKm: 10, ratePerKm: 2, freeWaitMinutes: 15, waitRatePerMinute: 1 };

const LEVEL = { id: 'sl1', name: 'Same Day' };
const ZONE = { zoneId: 'z1', zoneName: 'Zone A', input: 'L5B 1M2' };

/** What `quoteRateCard` answers for a card that prices the job. */
function matched(cardId: string, name: string, t: T) {
  const distance = round2(Math.max(0, 12.4 - t.freeKm) * t.ratePerKm);
  const waiting = round2(Math.max(0, 43 - t.freeWaitMinutes) * t.waitRatePerMinute);
  const lines = [
    { key: 'base', label: 'Base rate', detail: null, amount: 100 },
    { key: 'distance', label: 'Distance', detail: `12.4 km, ${t.freeKm} free x ${t.ratePerKm}`, amount: distance },
    { key: 'waiting', label: 'Waiting', detail: `43 min, ${t.freeWaitMinutes} free x ${t.waitRatePerMinute}`, amount: waiting },
  ];
  const total = round2(lines.reduce((s, l) => s + l.amount, 0));
  return {
    card: { id: cardId, name },
    serviceLevel: LEVEL,
    from: null,
    to: ZONE,
    warnings: [],
    ok: true,
    problem: null,
    reason: null,
    rate: { baseRate: 100, ...t },
    freeWaitMinutes: t.freeWaitMinutes,
    terms: t,
    lines,
    subTotal: total,
    total,
  };
}

type Reason = 'INVALID_POSTCODE' | 'POSTCODE_NOT_IN_ZONE' | 'NO_RATE_FOR_LEVEL';
function miss(cardId: string, reason: Reason, problem: string, to: typeof ZONE | null) {
  return {
    card: { id: cardId, name: cardId },
    serviceLevel: LEVEL,
    from: null,
    to,
    warnings: [],
    ok: false,
    problem,
    reason,
    rate: null,
    terms: null,
    lines: [],
    subTotal: 0,
    total: 0,
  };
}
const ZONE_MISS = (id: string) =>
  miss(id, 'POSTCODE_NOT_IN_ZONE', 'Delivery postcode "L5B 1M2" is not in the "Acme zones" zone list', null);
const RATE_MISS = (id: string) =>
  miss(id, 'NO_RATE_FOR_LEVEL', 'This card has no rate to Zone A on Same Day', ZONE);
const NO_ZONE_LIST = (id: string) => miss(id, 'POSTCODE_NOT_IN_ZONE', 'This card has no zone list', null);
const NOT_A_POSTCODE = (id: string) =>
  miss(id, 'INVALID_POSTCODE', 'Delivery postcode "12345" is not a Canadian postcode', null);

/** Answer `quoteRateCard` per card id. */
function answers(byCard: Record<string, unknown>) {
  vi.mocked(quoteRateCard).mockImplementation(async (id: string) => {
    if (!(id in byCard)) throw new Error(`no answer for card ${id}`);
    return byCard[id] as never;
  });
}

const quotedCards = () => vi.mocked(quoteRateCard).mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(repo.findCurrentQuotes).mockResolvedValue(new Map());
  vi.mocked(repo.findQuotesByIds).mockResolvedValue(new Map());
  vi.mocked(repo.findWaitWindows).mockResolvedValue(new Map([['c1', windows]]));
  vi.mocked(repo.findAfterHoursService).mockResolvedValue(null);
  vi.mocked(repo.findActiveCardFor).mockResolvedValue([]);
  vi.mocked(repo.findGenericCard).mockResolvedValue(null);
  vi.mocked(repo.findLevelAfterHours).mockResolvedValue(null);
});

/* --------------------------------------------------------------- tests */

describe('priceConsignment — the Generic card prices what the customer card cannot', () => {
  it('prices a job whose customer has no rate card from the Generic card', async () => {
    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);
    answers({ gen: matched('gen', 'Generic', GENERIC_TERMS) });

    const out = await priceConsignment(job(), ctx);

    expect(out.ok).toBe(true);
    expect(out.rateCardId).toBe('gen');
    expect(out.rateCardName).toBe('Generic');
    expect(out.rateCardIsGeneric).toBe(true);
    expect(out.rateCardRevision).toBe(3);
    expect(out.cardTerms).toEqual(GENERIC_TERMS);
    expect(out.quotedTerms).toBeNull();
    expect(out.freeWaitMinutes).toBe(7);
    expect(out.baseAmount).toBe(round2(100 + 50.4 + 360));
    expect(out.warnings.some((w) => w.startsWith('No rate card'))).toBe(false);
    expect(quotedCards()).toEqual(['gen']);
    // The same business day the customer's card was asked for.
    const day = vi.mocked(repo.findActiveCardFor).mock.calls[0]![1];
    expect(repo.findGenericCard).toHaveBeenCalledWith(day);
  });

  it('writes the rating notes in plain steps, headed with the job\'s customer', async () => {
    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);
    answers({ gen: matched('gen', 'Generic', GENERIC_TERMS) });

    const notes = (await priceConsignment(job(), ctx)).ratingNotes.split('\n');

    expect(notes[0]).toBe('Acme Freight (Same Day)');
    expect(notes).toContain('--- Generic ---');
    expect(notes).toContain(
      'Priced from the Generic rate card: Acme Freight has no rate card in force on 2026-12-01.',
    );
    expect(notes).toContain('Distance: 12.40 km driven. First 4.00 km free -> 8.40 km x $6.00/km = $50.40');
    expect(notes).toContain(
      'Waiting: 25 min at pickup + 18 min at delivery = 43 min. First 7 min free -> 36 min x $10.00/min = $360.00',
    );
  });

  it.each([
    ['the drop is outside its zones', CUSTOMER_CARD, ZONE_MISS('rc1'), 'postcode L5B 1M2 is not in its zones'],
    ['it has no rate for the service level', CUSTOMER_CARD, RATE_MISS('rc1'), 'it has no Same Day rate to Zone A'],
    ['it has no zone list', { ...CUSTOMER_CARD, zoneListId: null }, NO_ZONE_LIST('rc1'), 'it has no zone list'],
  ])('falls back to the Generic card when the customer card misses: %s', async (_why, card, answer, said) => {
    vi.mocked(repo.findActiveCardFor).mockResolvedValue([card] as never);
    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);
    answers({ rc1: answer, gen: matched('gen', 'Generic', GENERIC_TERMS) });

    const out = await priceConsignment(job(), ctx);

    expect(out.ok).toBe(true);
    expect(out.rateCardId).toBe('gen');
    expect(out.rateCardIsGeneric).toBe(true);
    expect(out.cardTerms).toEqual(GENERIC_TERMS);
    expect(quotedCards()).toEqual(['rc1', 'gen']);
    expect(out.ratingNotes).toContain(`Priced from the Generic rate card: Acme 2026 could not price this job: ${said}.`);
  });

  it('never looks the Generic card up when the customer card prices the job', async () => {
    vi.mocked(repo.findActiveCardFor).mockResolvedValue([CUSTOMER_CARD] as never);
    answers({ rc1: matched('rc1', 'Acme 2026', CUSTOMER_TERMS) });

    const out = await priceConsignment(job(), ctx);

    expect(out.ok).toBe(true);
    expect(out.rateCardId).toBe('rc1');
    expect(out.rateCardName).toBe('Acme 2026');
    expect(out.rateCardIsGeneric).toBe(false);
    expect(out.rateCardRevision).toBe(5);
    expect(out.cardTerms).toEqual(CUSTOMER_TERMS);
    expect(repo.findGenericCard).not.toHaveBeenCalled();
    expect(out.ratingNotes).not.toContain('Generic');
  });

  it('decides after hours by the Generic card\'s own level when it prices the job', async () => {
    const AH = {
      id: 'AH',
      name: 'After Hour Charge',
      defaultRate: 40,
      weekdayFrom: '18:00',
      weekdayTo: '08:00',
      weekendFrom: null,
      weekendTo: null,
      weekendAllDay: true,
    };
    vi.mocked(repo.findAfterHoursService).mockResolvedValue(AH as never);
    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);
    vi.mocked(repo.findLevelAfterHours).mockResolvedValue({
      rate: 55,
      weekdayFrom: null,
      weekdayTo: null,
      weekendFrom: null,
      weekendTo: null,
      weekendAllDay: false,
    } as never);
    answers({ gen: matched('gen', 'Generic', GENERIC_TERMS) });

    // 20:00 Toronto on a Tuesday: inside the standard 18:00–08:00 range.
    await priceConsignment(job({ pickupAfter: new Date('2026-12-02T01:00:00Z') }), ctx);

    expect(repo.findLevelAfterHours).toHaveBeenCalledWith('gen', 'sl1');
    expect(vi.mocked(quoteRateCard).mock.calls[0]![1].additionalServiceIds).toEqual(['AH']);
  });
});

describe('priceConsignment — when the Generic card cannot price it either, nothing changes', () => {
  it('no card and a Generic miss: priced by hand exactly as with no Generic card', async () => {
    const today = await priceConsignment(job(), ctx); // Generic missing / switched off

    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);
    answers({ gen: ZONE_MISS('gen') });
    const out = await priceConsignment(job(), ctx);

    expect(out).toEqual(today);
    expect(out.ok).toBe(true);
    expect(out.rateCardId).toBeNull();
    expect(out.rateCardIsGeneric).toBe(false);
    expect(out.cardTerms).toBeNull();
    expect(out.baseAmount).toBe(0);
    expect(out.lines.map((l) => [l.key, l.detail, l.amount])).toEqual([['base', 'no rate card, enter by hand', 0]]);
    expect(out.ratingNotes.split('\n')[0]).toBe('No active rate card for this customer on 2026-12-01.');
    expect(out.warnings.at(-1)).toMatch(/^No rate card: enter this job's base rate by hand/);
  });

  it('a customer card miss and a Generic miss: the customer card\'s own answer stands', async () => {
    vi.mocked(repo.findActiveCardFor).mockResolvedValue([CUSTOMER_CARD] as never);
    answers({ rc1: ZONE_MISS('rc1') });
    const today = await priceConsignment(job(), ctx); // Generic missing / switched off

    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);
    answers({ rc1: ZONE_MISS('rc1'), gen: RATE_MISS('gen') });
    const out = await priceConsignment(job(), ctx);

    expect(out).toEqual(today);
    expect(out.ok).toBe(false);
    expect(out.problem).toBe('Delivery postcode "L5B 1M2" is not in the "Acme zones" zone list');
    expect(out.rateCardId).toBe('rc1');
    expect(out.rateCardIsGeneric).toBe(false);
    // The card is named but priced nothing: no terms, and its reason kept for the line.
    expect(out.cardTerms).toBeNull();
    expect(out.cardProblem).toBe(out.problem);
    expect(out.distanceKm).toBe(12.4);
    expect(out.lines).toEqual([]);
  });

  it('a postcode that is not a postcode never goes to the Generic card', async () => {
    vi.mocked(repo.findActiveCardFor).mockResolvedValue([CUSTOMER_CARD] as never);
    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);
    answers({ rc1: NOT_A_POSTCODE('rc1') });

    const out = await priceConsignment(job({ receiverPostcode: '12345' }), ctx);

    expect(out.ok).toBe(false);
    expect(out.problem).toBe('Delivery postcode "12345" is not a Canadian postcode');
    expect(out.rateCardId).toBe('rc1');
    expect(repo.findGenericCard).not.toHaveBeenCalled();
  });

  it('missing data with a customer card is refused as before, without the Generic card', async () => {
    vi.mocked(repo.findActiveCardFor).mockResolvedValue([CUSTOMER_CARD] as never);
    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);

    const out = await priceConsignment(job({ receiverPostcode: null }), ctx);

    expect(out.ok).toBe(false);
    expect(out.problem).toBe('No delivery postcode, so no zone and no rate.');
    expect(repo.findGenericCard).not.toHaveBeenCalled();
    expect(quoteRateCard).not.toHaveBeenCalled();
  });

  it('no card and no service level: priced by hand, the Generic card not asked', async () => {
    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);

    const out = await priceConsignment(job({ serviceLevelId: null, serviceLevel: null }), ctx);

    expect(out.ok).toBe(true);
    expect(out.rateCardId).toBeNull();
    expect(repo.findGenericCard).not.toHaveBeenCalled();
    expect(quoteRateCard).not.toHaveBeenCalled();
  });
});

describe('priceMany — a saved quote still beats the Generic card', () => {
  const quote = {
    id: 'q1',
    ref: 'Q-000001',
    version: 1,
    consignmentId: 'c1',
    clientId: 'cl1',
    serviceLevelId: 'sl1',
    clientName: 'Acme Freight',
    serviceLevelName: 'Same Day',
    createdByName: 'Olive Operator',
    createdByEmail: 'olive@example.com',
    distanceKm: '12.4',
    base: '250',
    freeKm: '5',
    ratePerKm: '2',
    freeWaitMinutes: 10,
    waitRatePerMinute: '1',
    levyPct: '0',
    services: [],
    afterHoursIncluded: false,
    changes: [],
  };
  const QUOTED_TERMS: T = { freeKm: 5, ratePerKm: 2, freeWaitMinutes: 10, waitRatePerMinute: 1 };

  beforeEach(() => {
    vi.mocked(repo.findGenericCard).mockResolvedValue(GENERIC as never);
    answers({ gen: matched('gen', 'Generic', GENERIC_TERMS) });
  });

  it('prices from the saved quote, with the Generic card on the card side', async () => {
    vi.mocked(repo.findCurrentQuotes).mockResolvedValue(new Map([['c1', quote]]) as never);

    const [out] = await priceMany([job()], ctx);

    expect(out!.priceSource).toBe('QUOTE');
    expect(out!.quoteId).toBe('q1');
    expect(out!.quotedTerms).toEqual(QUOTED_TERMS);
    // The card side is the Generic card's, kept beside every row.
    expect(out!.rateCardId).toBe('gen');
    expect(out!.rateCardIsGeneric).toBe(true);
    expect(out!.rateCardRevision).toBe(3);
    expect(out!.cardTerms).toEqual(GENERIC_TERMS);
    expect(out!.cardProblem).toBeNull();
    const base = out!.lines.find((l) => l.key === 'base')!;
    expect(base.source).toBe('QUOTE');
    expect(base.amount).toBe(250);
    expect(base.cardAmount).toBe(100);
    expect(out!.ratingNotes.split('\n')[0]).toBe('Priced from quote Q-000001 v1 (by Olive Operator).');
  });
  it('a customer card miss and a Generic miss on a quoted job: the card is named, with its reason', async () => {
    vi.mocked(repo.findCurrentQuotes).mockResolvedValue(new Map([['c1', quote]]) as never);
    vi.mocked(repo.findActiveCardFor).mockResolvedValue([CUSTOMER_CARD] as never);
    answers({ rc1: RATE_MISS('rc1'), gen: RATE_MISS('gen') });

    const [out] = await priceMany([job()], ctx);

    expect(out!.priceSource).toBe('QUOTE');
    // The quote priced the job, so it is ok with no problem of its own…
    expect(out!.ok).toBe(true);
    expect(out!.problem).toBeNull();
    // …but the customer card on the card side priced nothing.
    expect(out!.rateCardId).toBe('rc1');
    expect(out!.rateCardIsGeneric).toBe(false);
    expect(out!.cardTerms).toBeNull();
    expect(out!.cardGrandTotal).toBeNull();
    expect(out!.cardProblem).toBe('This card has no rate to Zone A on Same Day');
    expect(out!.ratingNotes).toContain('No rate card price for this job: This card has no rate to Zone A on Same Day.');
  });

  it('a card-only job is priced from the Generic card exactly as priceConsignment prices it', async () => {
    vi.mocked(repo.findCurrentQuotes).mockResolvedValue(new Map([['c1', quote]]) as never);

    const [viaMany] = await priceMany([job()], { taxPct: 0, cardOnly: new Set(['c1']) });
    const direct = await priceConsignment(job(), ctx);

    expect(viaMany).toEqual(direct);
    expect(viaMany!.priceSource).toBeUndefined();
    expect(viaMany!.rateCardId).toBe('gen');
  });
});
