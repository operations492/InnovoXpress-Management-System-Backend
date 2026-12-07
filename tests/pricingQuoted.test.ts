/**
 * Invoice pricing for jobs with a saved quote (B5). Pure: every repository
 * call is mocked, nothing touches the database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/modules/invoices/invoices.repository.js', () => ({
  findCurrentQuotes: vi.fn(),
  findWaitWindows: vi.fn(),
  findAfterHoursService: vi.fn(),
  findActiveCardFor: vi.fn(),
  findLevelAfterHours: vi.fn(),
  storeBillableDistance: vi.fn(),
}));
vi.mock('../src/modules/rateCards/rateCards.service.js', () => ({ quoteRateCard: vi.fn() }));
vi.mock('../src/modules/routing/routing.google.js', () => ({ billableDistanceM: vi.fn() }));

import * as repo from '../src/modules/invoices/invoices.repository.js';
import { quoteRateCard } from '../src/modules/rateCards/rateCards.service.js';
import { billableDistanceM } from '../src/modules/routing/routing.google.js';
import {
  applyQuotes,
  priceConsignment,
  priceMany,
  quotedJob,
  type PricedJob,
} from '../src/modules/invoices/pricing.service.js';
import { switchSource, type ChargedRow } from '../src/modules/quotes/quote.engine.js';

const PDF_KM = /^([\d.]+) km, ([\d.]+) free x ([\d.]+)$/;

function job(over: Partial<repo.InvoiceableRow> = {}): repo.InvoiceableRow {
  return {
    id: 'c1',
    orderNo: 'APX-20261201-0001',
    clientReference: null,
    deliveredAt: new Date('2026-12-01T17:00:00Z'),
    senderName: 'Sender',
    senderCity: 'Toronto',
    senderPostcode: 'M5V 1A1',
    senderLat: 43.6,
    senderLng: -79.4,
    receiverName: 'Receiver',
    receiverCity: 'Mississauga',
    receiverPostcode: 'L5B 1A1',
    receiverLat: 43.59,
    receiverLng: -79.64,
    billableDistanceM: 30000,
    pickedUpAt: new Date('2026-12-01T15:30:00Z'),
    pickupAfter: null,
    deliverBefore: null,
    serviceLevelId: 'sl1',
    clientId: 'cl1',
    client: { name: 'Apple Express' },
    serviceLevel: { name: 'Expedite' },
    items: [],
    services: [{ additionalServiceId: 'LG', additionalService: { name: 'Lift Gate', defaultRate: null } }],
    ...over,
  } as repo.InvoiceableRow;
}

/** Example 5's card side: base 80, distance 60, waiting 9, Lift Gate 5, tax 20.02 → 174.02. */
function cardJob(over: Partial<PricedJob> = {}): PricedJob {
  return {
    consignmentId: 'c1',
    orderNo: 'APX-20261201-0001',
    ok: true,
    problem: null,
    rateCardId: 'rc1',
    levyPct: 0,
    distanceKm: 30,
    waitMinutes: 62,
    freeWaitMinutes: 50,
    baseAmount: 149,
    serviceAmount: 5,
    levyAmount: 0,
    taxAmount: 20.02,
    grandTotal: 174.02,
    ratingNotes: 'Apple Express (Expedite)',
    lines: [
      { kind: 'BASE', key: 'base', label: 'Base rate', detail: null, amount: 80, sortOrder: 0, editable: true },
      { kind: 'DISTANCE', key: 'distance', label: 'Distance', detail: '30 km, 0 free x 2', amount: 60, sortOrder: 1, editable: true },
      { kind: 'WAITING', key: 'waiting', label: 'Waiting', detail: '62 min, 50 free x 0.75 (pickup 30 + delivery 32 min)', amount: 9, sortOrder: 2, editable: true },
      { kind: 'SERVICE', key: 'service:LG', label: 'Lift Gate', detail: null, amount: 5, sortOrder: 3, editable: true },
      { kind: 'TAX', key: 'tax', label: 'Tax 13%', detail: '13% of 154.00', amount: 20.02, sortOrder: 4, editable: false },
    ],
    warnings: [],
    ...over,
  };
}

/** Example 4/5's quote: ratePerKm 2.50 and Lift Gate 2, each with a reason. */
function quote(over: Partial<repo.CurrentQuoteRow> = {}): repo.CurrentQuoteRow {
  return {
    id: 'q1',
    ref: 'Q-000123',
    version: 2,
    consignmentId: 'c1',
    clientId: 'cl1',
    clientName: 'Apple Express',
    serviceLevelId: 'sl1',
    serviceLevelName: 'Expedite',
    distanceKm: 30,
    base: 80,
    freeKm: 0,
    ratePerKm: 2.5,
    freeWaitMinutes: 50,
    waitRatePerMinute: 0.75,
    levyPct: 0,
    afterHoursIncluded: false,
    createdByName: 'Sam Operator',
    createdByEmail: 'sam@example.com',
    services: [{ additionalServiceId: 'LG', name: 'Lift Gate', isAfterHours: false, price: 2 }],
    changes: [
      { field: 'ratePerKm', label: 'Price per km', reason: 'Customer negotiated', automatic: false },
      { field: 'service:LG', label: 'Lift Gate', reason: 'Loyalty discount', automatic: false },
    ],
    ...over,
  } as unknown as repo.CurrentQuoteRow;
}

/** Pickup wait 30 min, delivery wait 32 min → 62 combined. */
const windows: repo.WaitWindow = {
  pickupArrivedAt: new Date('2026-12-01T15:00:00Z'),
  pickupProvedAt: new Date('2026-12-01T15:30:00Z'),
  deliveryArrivedAt: new Date('2026-12-01T16:28:00Z'),
  deliveryProvedAt: new Date('2026-12-01T17:00:00Z'),
};

const ctx = { taxPct: 13 };

beforeEach(() => {
  vi.mocked(repo.findCurrentQuotes).mockResolvedValue(new Map());
  vi.mocked(repo.findWaitWindows).mockResolvedValue(new Map());
  vi.mocked(repo.findAfterHoursService).mockResolvedValue(null);
  vi.mocked(repo.findActiveCardFor).mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('applyQuotes — parity for jobs without a quote', () => {
  it('returns the very same objects when no job has a current quote', async () => {
    const jobs = [job(), job({ id: 'c2', orderNo: 'APX-2' })];
    const priced = [cardJob(), cardJob({ consignmentId: 'c2', orderNo: 'APX-2' })];
    const out = await applyQuotes(jobs, priced, ctx);
    expect(out).toBe(priced);
    expect(out[0]).toBe(priced[0]);
    expect(out[1]).toBe(priced[1]);
    expect(repo.findWaitWindows).not.toHaveBeenCalled();
    expect(Object.keys(out[0]!)).not.toContain('priceSource');
  });

  it('asks nothing for an empty batch', async () => {
    const priced: PricedJob[] = [];
    expect(await applyQuotes([], priced, ctx)).toBe(priced);
    expect(repo.findCurrentQuotes).not.toHaveBeenCalled();
  });

  it('leaves an unquoted job untouched beside a quoted one', async () => {
    vi.mocked(repo.findCurrentQuotes).mockResolvedValue(new Map([['c1', quote()]]));
    vi.mocked(repo.findWaitWindows).mockResolvedValue(new Map([['c1', windows]]));
    const other = cardJob({ consignmentId: 'c2', orderNo: 'APX-2' });
    const out = await applyQuotes([job(), job({ id: 'c2', orderNo: 'APX-2' })], [cardJob(), other], ctx);
    expect(out[1]).toBe(other);
    expect(out[0]!.priceSource).toBe('QUOTE');
    expect(repo.findWaitWindows).toHaveBeenCalledWith(['c1']);
  });

  it('priceMany gives an unquoted job exactly what priceConsignment does', async () => {
    const j = job();
    const [viaMany] = await priceMany([j], ctx);
    const direct = await priceConsignment(j, ctx);
    expect(viaMany).toEqual(direct);
    expect(Object.keys(viaMany!)).not.toContain('priceSource');
  });
});

describe('quotedJob — quote for another customer or service level', () => {
  it('keeps the rate card price and says why', () => {
    const card = cardJob();
    const q = quote({ clientId: 'cl9', clientName: 'Daraz', serviceLevelName: '5 Ton Truck' });
    const out = quotedJob(job(), card, q, windows, null, ctx);
    const note =
      'Quote Q-000123 v2 is for Daraz · 5 Ton Truck, order is Apple Express · Expedite — priced from rate card.';
    expect(out.priceSource).toBe('CARD');
    expect(out.quoteId).toBe('q1');
    expect(out.quoteNote).toBe(note);
    expect(out.warnings).toEqual([note]);
    expect(out.grandTotal).toBe(174.02);
    expect(out.lines).toBe(card.lines);
  });

  it('names a missing service level', () => {
    const q = quote({ serviceLevelId: 'sl2', serviceLevelName: 'Expedite' });
    const out = quotedJob(job({ serviceLevelId: null, serviceLevel: null }), cardJob(), q, windows, null, ctx);
    expect(out.quoteNote).toBe(
      'Quote Q-000123 v2 is for Apple Express · Expedite, order is Apple Express · no service level — priced from rate card.',
    );
  });
});

describe('quotedJob — priced from the quote (example 5)', () => {
  const run = () => quotedJob(job(), cardJob(), quote(), windows, null, ctx);

  it('charges the quote and keeps the card beside it', () => {
    const out = run();
    expect(out.ok).toBe(true);
    expect(out.priceSource).toBe('QUOTE');
    expect(out.quoteId).toBe('q1');
    expect(out.quoteNote).toBeNull();
    expect(out.rateCardId).toBe('rc1');
    expect(out.grandTotal).toBe(187.58);
    expect(out.taxAmount).toBe(21.58);
    expect(out.baseAmount).toBe(164);
    expect(out.serviceAmount).toBe(2);
    expect(out.cardGrandTotal).toBe(174.02);
    expect(out.quotedGrandTotal).toBe(187.58);
    expect(out.distanceKm).toBe(30);
    expect(out.waitMinutes).toBe(62);
    expect(out.freeWaitMinutes).toBe(50);
    expect(out.cardFreeWaitMinutes).toBe(50);
    expect(out.quotedFreeWaitMinutes).toBe(50);
    expect(out.cardLevyPct).toBe(0);
    expect(out.quotedLevyPct).toBe(0);
  });

  it('carries both sides and the reasons on each row', () => {
    const out = run();
    const by = (k: string) => out.lines.find((l) => l.key === k)!;
    expect(by('distance')).toMatchObject({
      amount: 75,
      cardAmount: 60,
      quotedAmount: 75,
      source: 'QUOTE',
      detail: '30 km, 0 free x 2.5',
      reason: 'Price per km: Customer negotiated',
      reasonBy: 'Sam Operator',
    });
    expect(by('service:LG')).toMatchObject({ amount: 2, cardAmount: 5, reason: 'Lift Gate: Loyalty discount' });
    expect(by('base')).toMatchObject({ amount: 80, cardAmount: 80, reason: null });
    // The quoted waiting working gets the per-stop split, like the card's.
    expect(by('waiting')).toMatchObject({
      amount: 9,
      detail: '62 min, 50 free x 0.75 (pickup 30 + delivery 32 min)',
      quotedDetail: '62 min, 50 free x 0.75 (pickup 30 + delivery 32 min)',
    });
  });

  it('writes rating notes with no "(null)"', () => {
    const notes = run().ratingNotes.split('\n');
    expect(notes[0]).toBe('Priced from quote Q-000123 v2 (by Sam Operator).');
    expect(notes).toContain('Base rate = 80.00');
    expect(notes).toContain('Distance = 75.00  (30 km, 0 free x 2.5)');
    expect(notes).toContain('Rate card price for this job: 174.02.');
    expect(notes[notes.length - 1]).toBe('Total = 187.58');
    expect(notes.join('\n')).not.toContain('(null)');
  });

  it('falls back to the creator email and says when the card could not price', () => {
    const out = quotedJob(
      job(),
      cardJob({ ok: false, problem: 'No delivery postcode, so no zone and no rate.', rateCardId: null, lines: [] }),
      quote({ createdByName: null }),
      windows,
      null,
      ctx,
    );
    expect(out.cardGrandTotal).toBeNull();
    expect(out.cardFreeWaitMinutes).toBeNull();
    expect(out.lines.every((l) => l.cardAmount === null || l.kind === 'TAX')).toBe(true);
    const notes = out.ratingNotes.split('\n');
    expect(notes[0]).toBe('Priced from quote Q-000123 v2 (by sam@example.com).');
    expect(notes).toContain('No rate card price for this job: No delivery postcode, so no zone and no rate.');
  });

  it('uses the quoted km when the job was never measured', () => {
    const out = quotedJob(
      job({ billableDistanceM: null }),
      cardJob({ ok: false, problem: 'x', rateCardId: null, distanceKm: null, lines: [] }),
      quote({ distanceKm: 28 } as unknown as Partial<repo.CurrentQuoteRow>),
      windows,
      null,
      ctx,
    );
    expect(out.distanceKm).toBe(28);
    expect(out.warnings).toContain('Distance was not measured for this job, so the quoted 28 km was used.');
  });

  it('keeps the PDF km formula through a switch to CARD and back', () => {
    const rows = run().lines as ChargedRow[];
    const opts = {
      cardLevyPct: 0,
      quotedLevyPct: 0,
      currentLevyPct: 0,
      cardFreeWaitMinutes: 50,
      quotedFreeWaitMinutes: 50,
      currentFreeWaitMinutes: 50,
      taxPct: 13,
    };
    const toCard = switchSource(rows, 'distance', 'CARD', opts);
    expect(toCard.grandTotal).toBe(170.63);
    expect(toCard.rows.find((r) => r.key === 'distance')!.detail).toMatch(PDF_KM);
    const back = switchSource(toCard.rows, 'distance', 'QUOTE', opts);
    expect(back.grandTotal).toBe(187.58);
    expect(back.rows.find((r) => r.key === 'distance')!.detail).toMatch(PDF_KM);
  });
});

describe('priceMany — a quoted job its card cannot price', () => {
  it('bills the km measured while pricing, not the quoted km', async () => {
    // Not measured when logged (engine down), so pricing measures it now: 35 km.
    vi.mocked(repo.findActiveCardFor).mockResolvedValue([{ id: 'rc1' }] as never);
    vi.mocked(billableDistanceM).mockResolvedValue(35_000);
    vi.mocked(repo.storeBillableDistance).mockResolvedValue({ count: 1 } as never);
    vi.mocked(quoteRateCard).mockResolvedValue({
      ok: false,
      problem: 'Postcode L5B is not in any zone on this card.',
      warnings: [],
    } as never);
    vi.mocked(repo.findWaitWindows).mockResolvedValue(new Map([['c1', windows]]));
    vi.mocked(repo.findCurrentQuotes).mockResolvedValue(
      new Map([['c1', quote({ distanceKm: 20 } as unknown as Partial<repo.CurrentQuoteRow>)]]),
    );

    const [out] = await priceMany([job({ billableDistanceM: null })], ctx);

    expect(repo.storeBillableDistance).toHaveBeenCalledOnce();
    expect(out!.priceSource).toBe('QUOTE');
    expect(out!.distanceKm).toBe(35);
    expect(out!.warnings.join('\n')).not.toContain('not measured');
  });
});

describe('applyQuotes — a quote that cannot be applied', () => {
  it('returns the card result with the fallback warning', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = quote({ services: null } as unknown as Partial<repo.CurrentQuoteRow>);
    vi.mocked(repo.findCurrentQuotes).mockResolvedValue(new Map([['c1', broken]]));
    const card = cardJob({ warnings: ['earlier'] });
    const [out] = await applyQuotes([job()], [card], ctx);
    expect(out).not.toBe(card);
    expect(out!.grandTotal).toBe(174.02);
    expect(out!.lines).toBe(card.lines);
    expect(out!.priceSource).toBeUndefined();
    expect(out!.warnings).toEqual([
      'earlier',
      'The saved quote could not be applied, so this job was priced from the rate card.',
    ]);
  });
});
