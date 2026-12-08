import { describe, it, expect } from 'vitest';
import {
  round2,
  fmtNum,
  fmtRate,
  priceQuote,
  changeImpacts,
  priceQuotedJob,
  switchSource,
  reapplySources,
  type QuoteValues,
  type CardSide,
  type QuoteForPricing,
  type QuotedJobInput,
  type ChargedRow,
  type SwitchOptions,
} from '../src/modules/quotes/quote.engine.js';

// Pure engine — no database, no mocks.

const KM_DETAIL = /^([\d.]+) km, ([\d.]+) free x ([\d.]+)$/;
const MIN_DETAIL = /^([\d.]+) min, ([\d.]+) free x ([\d.]+)$/;

const byKey = <T extends { key: string }>(rows: T[], key: string): T | undefined => rows.find((r) => r.key === key);
const row = (rows: ChargedRow[], key: string): ChargedRow => {
  const r = rows.find((x) => x.key === key);
  if (!r) throw new Error(`no row ${key}`);
  return r;
};

// ── Fixtures ────────────────────────────────────────────────────────────────

/** A customer with no rate card, on typed values: base, freeKm, ratePerKm, freeWaitMinutes, waitRatePerMinute, levyPct. */
const TYPED_VALUES: QuoteValues = { base: 60, freeKm: 0, ratePerKm: 1.5, freeWaitMinutes: 30, waitRatePerMinute: 0.5, levyPct: 0 };

/** Apple Express card values. */
const APPLE_CARD: QuoteValues = { base: 80, freeKm: 0, ratePerKm: 2, freeWaitMinutes: 50, waitRatePerMinute: 0.75, levyPct: 0 };
/** Apple Express quote: price per km changed to 2.50 (Lift Gate changed to 2 separately). */
const APPLE_FINAL: QuoteValues = { ...APPLE_CARD, ratePerKm: 2.5 };

const DIST_REASON = 'Regular run, agreed rate';
const LG_REASON = 'Customer supplies own lift';

const appleCardSide: CardSide = {
  ok: true,
  rateCardId: 'rc1',
  levyPct: 0,
  grandTotal: 174.02,
  lines: [
    { key: 'base', label: 'Base rate', detail: null, amount: 80 },
    { key: 'distance', label: 'Distance', detail: '30 km, 0 free x 2', amount: 60 },
    { key: 'waiting', label: 'Waiting', detail: '62 min, 50 free x 0.75', amount: 9 },
    { key: 'service:LG', label: 'Lift Gate', detail: 'rate card price', amount: 5 },
    { key: 'tax', label: 'Tax', detail: '13% of 154.00 sub total', amount: 20.02 },
  ],
};

const appleQuote = (over: Partial<QuoteForPricing> = {}): QuoteForPricing => ({
  id: 'q1',
  ref: 'Q-000001',
  version: 1,
  distanceKm: 30,
  values: APPLE_FINAL,
  services: [{ additionalServiceId: 'LG', name: 'Lift Gate', isAfterHours: false, price: 2 }],
  afterHoursIncluded: false,
  changes: [
    { field: 'ratePerKm', label: 'Price per km', reason: DIST_REASON, automatic: false },
    { field: 'service:LG', label: 'Lift Gate', reason: LG_REASON, automatic: false },
  ],
  createdBy: 'Ops One',
  ...over,
});

const appleJob = (over: Partial<QuotedJobInput> = {}): QuotedJobInput => ({
  quote: appleQuote(),
  card: appleCardSide,
  actualKm: 30,
  waitMinutes: 62,
  ticked: [{ id: 'LG', name: 'Lift Gate', defaultRate: 5 }],
  afterHoursServiceId: null,
  taxPct: 13,
  ...over,
});

const opts = (over: Partial<SwitchOptions> = {}): SwitchOptions => ({
  cardLevyPct: 0,
  quotedLevyPct: 0,
  currentLevyPct: 0,
  cardFreeWaitMinutes: 50,
  quotedFreeWaitMinutes: 50,
  currentFreeWaitMinutes: 50,
  taxPct: 13,
  ...over,
});

const NO_CARD: CardSide = { ok: true, rateCardId: null, levyPct: 0, grandTotal: 0, lines: [] };

const noCardQuote: QuoteForPricing = {
  id: 'q0',
  ref: 'Q-000000',
  version: 1,
  distanceKm: 22.4,
  values: TYPED_VALUES,
  services: [{ additionalServiceId: 'TL', name: 'Tail Lift', isAfterHours: false, price: 30 }],
  afterHoursIncluded: false,
  changes: [],
  createdBy: 'Ops One',
};

// ── priceQuote ──────────────────────────────────────────────────────────────

describe('priceQuote', () => {
  it('1. no card, typed values → 139.67 with no waiting and no levy line', () => {
    const r = priceQuote({
      values: TYPED_VALUES,
      distanceKm: 22.4,
      waitMinutes: null,
      services: [{ key: 'service:TL', label: 'Tail Lift', detail: 'quoted price', price: 30 }],
      taxPct: 13,
    });
    expect(r.lines.map((l) => [l.key, l.kind, l.amount])).toEqual([
      ['base', 'BASE', 60],
      ['distance', 'DISTANCE', 33.6],
      ['service:TL', 'SERVICE', 30],
      ['tax', 'TAX', 16.07],
    ]);
    expect(byKey(r.lines, 'waiting')).toBeUndefined();
    expect(byKey(r.lines, 'levy')).toBeUndefined();
    expect(r.subTotal).toBe(123.6);
    expect(r.taxAmount).toBe(16.07);
    expect(r.total).toBe(139.67);
    expect(r.baseAmount).toBe(60);
    expect(r.distanceAmount).toBe(33.6);
    expect(r.waitingAmount).toBe(0);
    expect(r.serviceAmount).toBe(30);
    expect(r.levyAmount).toBe(0);
    expect(byKey(r.lines, 'base')).toMatchObject({ label: 'Base price', detail: null });
    expect(byKey(r.lines, 'distance')).toMatchObject({ label: 'Distance', detail: '22.4 km − 0 free × $1.50' });
    expect(byKey(r.lines, 'tax')).toMatchObject({ label: 'Tax 13%', detail: '13% of $123.60' });
  });

  it('3. Apple Express card, 30 km, Lift Gate 5 → 163.85 (tax 18.85)', () => {
    const r = priceQuote({
      values: APPLE_CARD,
      distanceKm: 30,
      waitMinutes: null,
      services: [{ key: 'service:LG', label: 'Lift Gate', detail: 'rate card price', price: 5 }],
      taxPct: 13,
    });
    expect(r.distanceAmount).toBe(60);
    expect(r.subTotal).toBe(145);
    expect(r.taxAmount).toBe(18.85);
    expect(r.total).toBe(163.85);
    expect(byKey(r.lines, 'distance')?.detail).toBe('30 km − 0 free × $2.00');
  });

  it('4. changed price per km 2.50 and Lift Gate 2 → 177.41 (157 + 20.41)', () => {
    const r = priceQuote({
      values: APPLE_FINAL,
      distanceKm: 30,
      waitMinutes: null,
      services: [{ key: 'service:LG', label: 'Lift Gate', detail: 'quoted price', price: 2 }],
      taxPct: 13,
    });
    expect(r.subTotal).toBe(157);
    expect(r.taxAmount).toBe(20.41);
    expect(r.total).toBe(177.41);
  });

  it('matches the card path with waiting (parity with the invoice card side, 174.02)', () => {
    const r = priceQuote({
      values: APPLE_CARD,
      distanceKm: 30,
      waitMinutes: 62,
      services: [{ key: 'service:LG', label: 'Lift Gate', detail: null, price: 5 }],
      taxPct: 13,
    });
    expect(r.waitingAmount).toBe(9);
    expect(byKey(r.lines, 'waiting')).toMatchObject({ kind: 'WAITING', label: 'Waiting', detail: '62 min − 50 free × $0.75' });
    expect(r.taxAmount).toBe(20.02);
    expect(r.total).toBe(174.02);
  });

  it('7. levy 5% on base + distance → 6.68, total 231.97', () => {
    const r = priceQuote({
      values: { base: 100, freeKm: 10, ratePerKm: 1.5, freeWaitMinutes: 0, waitRatePerMinute: 0, levyPct: 5 },
      distanceKm: 32.4,
      waitMinutes: null,
      services: [
        { key: 'service:A', label: 'A', detail: null, price: 25 },
        { key: 'service:B', label: 'B', detail: null, price: 40 },
      ],
      taxPct: 13,
    });
    expect(r.distanceAmount).toBe(33.6);
    expect(r.levyAmount).toBe(6.68);
    expect(byKey(r.lines, 'levy')).toMatchObject({
      kind: 'LEVY',
      label: 'Levy 5%',
      detail: '5% of $133.60 (base + distance)',
      amount: 6.68,
    });
    expect(r.serviceAmount).toBe(65);
    expect(r.subTotal).toBe(205.28);
    expect(r.taxAmount).toBe(26.69);
    expect(r.total).toBe(231.97);
    // Lines in order: base, distance, services, levy, tax.
    expect(r.lines.map((l) => l.key)).toEqual(['base', 'distance', 'service:A', 'service:B', 'levy', 'tax']);
  });

  it('levy detail names waiting when a waiting line exists', () => {
    const r = priceQuote({
      values: { ...APPLE_CARD, levyPct: 5 },
      distanceKm: 30,
      waitMinutes: 62,
      services: [],
      taxPct: 0,
    });
    expect(byKey(r.lines, 'levy')?.detail).toBe('5% of $149.00 (base + distance + waiting)');
    expect(r.levyAmount).toBe(7.45);
    expect(byKey(r.lines, 'tax')).toBeUndefined();
    expect(r.total).toBe(156.45);
  });

  it('8. within free km → distance 0 with the "within" detail', () => {
    const r = priceQuote({
      values: { ...APPLE_CARD, freeKm: 10 },
      distanceKm: 8,
      waitMinutes: null,
      services: [],
      taxPct: 13,
    });
    expect(r.distanceAmount).toBe(0);
    expect(byKey(r.lines, 'distance')?.detail).toBe('8 km, within 10 free km');
  });

  it('formats numbers and rates', () => {
    expect(fmtNum(32.4)).toBe('32.4');
    expect(fmtNum(30)).toBe('30');
    expect(fmtNum(12.345)).toBe('12.35');
    expect(fmtRate(2.5)).toBe('2.50');
    expect(fmtRate(2.125)).toBe('2.1250');
  });
});

describe('9. rounding', () => {
  it('round2 rounds half up, including 1.005', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(0.125)).toBe(0.13);
    expect(round2(1.625)).toBe(1.63);
  });

  it('a 0.125 tax rounds half up', () => {
    const one = priceQuote({
      values: { base: 12.5, freeKm: 0, ratePerKm: 0, freeWaitMinutes: 0, waitRatePerMinute: 0, levyPct: 0 },
      distanceKm: 0,
      waitMinutes: null,
      services: [],
      taxPct: 1,
    });
    expect(one.taxAmount).toBe(0.13);
    expect(one.total).toBe(12.63);

    const thirteen = priceQuote({
      values: { base: 12.5, freeKm: 0, ratePerKm: 0, freeWaitMinutes: 0, waitRatePerMinute: 0, levyPct: 0 },
      distanceKm: 0,
      waitMinutes: null,
      services: [],
      taxPct: 13,
    });
    expect(thirteen.taxAmount).toBe(1.63); // 1.625 → 1.63
    expect(thirteen.total).toBe(14.13);
  });
});

// ── changeImpacts ───────────────────────────────────────────────────────────

describe('changeImpacts', () => {
  it('4. ratePerKm 16.95 and Lift Gate -3.39, nothing else', () => {
    const impacts = changeImpacts({
      card: APPLE_CARD,
      final: APPLE_FINAL,
      distanceKm: 30,
      taxPct: 13,
      services: [{ key: 'service:LG', cardPrice: 5, price: 2 }],
    });
    expect(impacts).toEqual({ ratePerKm: 16.95, 'service:LG': -3.39 });
  });

  it('17. After Hour suggested by the card, operator excludes it → afterHours -50.85', () => {
    const card = priceQuote({
      values: APPLE_CARD,
      distanceKm: 30,
      waitMinutes: null,
      services: [
        { key: 'service:LG', label: 'Lift Gate', detail: null, price: 5 },
        { key: 'service:AH', label: 'After Hour Charge', detail: null, price: 45 },
      ],
      taxPct: 13,
    });
    const final = priceQuote({
      values: APPLE_CARD,
      distanceKm: 30,
      waitMinutes: null,
      services: [{ key: 'service:LG', label: 'Lift Gate', detail: null, price: 5 }],
      taxPct: 13,
    });
    // The card total keeps the suggested After Hour charge, with its tax.
    expect(card.total).toBe(round2(163.85 + 45 * 1.13));
    expect(card.total).toBe(214.7);
    expect(round2(final.total - card.total)).toBe(-50.85);

    const impacts = changeImpacts({
      card: APPLE_CARD,
      final: APPLE_CARD,
      distanceKm: 30,
      taxPct: 13,
      services: [{ key: 'service:LG', cardPrice: 5, price: 5 }],
      afterHours: { key: 'service:AH', cardPrice: 45, price: 45, cardIncluded: true, included: false },
    });
    expect(impacts).toEqual({ afterHours: -50.85 });
  });

  it('17. lockedOn → After Hour in both totals, no afterHours impact', () => {
    const impacts = changeImpacts({
      card: APPLE_CARD,
      final: APPLE_CARD,
      distanceKm: 30,
      taxPct: 13,
      services: [{ key: 'service:LG', cardPrice: 5, price: 5 }],
      afterHours: { key: 'service:AH', cardPrice: 45, price: 45, cardIncluded: true, included: true },
    });
    expect(impacts).toEqual({});
  });

  it('operator adds After Hour the card did not suggest, at a changed price', () => {
    const impacts = changeImpacts({
      card: APPLE_CARD,
      final: APPLE_CARD,
      distanceKm: 30,
      taxPct: 13,
      services: [],
      afterHours: { key: 'service:AH', cardPrice: 45, price: 40, cardIncluded: false, included: true },
    });
    expect(impacts.afterHours).toBe(50.85);
    expect(impacts['service:AH']).toBe(-5.65);
  });

  it('a field that cannot move a quote total has a zero impact', () => {
    const impacts = changeImpacts({
      card: APPLE_CARD,
      final: { ...APPLE_CARD, freeWaitMinutes: 30 },
      distanceKm: 30,
      taxPct: 13,
      services: [],
    });
    expect(impacts).toEqual({ freeWaitMinutes: 0 });
  });
});

// ── priceQuotedJob ──────────────────────────────────────────────────────────

describe('priceQuotedJob', () => {
  it('2. no-card quote on the invoice → 148.14, every cardAmount null', () => {
    const r = priceQuotedJob({
      quote: noCardQuote,
      card: NO_CARD,
      actualKm: 22.4,
      waitMinutes: 45,
      ticked: [{ id: 'TL', name: 'Tail Lift', defaultRate: 20 }],
      afterHoursServiceId: null,
      taxPct: 13,
    });
    expect(r.lines.map((l) => [l.key, l.amount])).toEqual([
      ['base', 60],
      ['distance', 33.6],
      ['waiting', 7.5],
      ['service:TL', 30],
      ['tax', 17.04],
    ]);
    expect(r.lines.every((l) => l.cardAmount === null)).toBe(true);
    expect(r.lines.every((l) => l.cardDetail === null)).toBe(true);
    expect(r.taxAmount).toBe(17.04);
    expect(r.grandTotal).toBe(148.14);
    expect(r.quotedGrandTotal).toBe(148.14);
    expect(r.cardGrandTotal).toBeNull();
    expect(r.cardLevyPct).toBeNull();
    expect(byKey(r.lines, 'levy')).toBeUndefined();
    expect(r.baseAmount).toBe(101.1);
    expect(r.serviceAmount).toBe(30);
    expect(r.distanceFromQuote).toBe(false);
    expect(r.warnings).toEqual([]);
  });

  it('5. Apple Express invoice → 187.58 against a card 174.02', () => {
    const r = priceQuotedJob(appleJob());
    expect(r.lines.map((l) => [l.key, l.kind, l.amount, l.source])).toEqual([
      ['base', 'BASE', 80, 'QUOTE'],
      ['distance', 'DISTANCE', 75, 'QUOTE'],
      ['waiting', 'WAITING', 9, 'QUOTE'],
      ['service:LG', 'SERVICE', 2, 'QUOTE'],
      ['tax', 'TAX', 21.58, null],
    ]);
    expect(r.grandTotal).toBe(187.58);
    expect(r.cardGrandTotal).toBe(174.02);
    expect(r.quotedGrandTotal).toBe(187.58);
    expect(r.taxAmount).toBe(21.58);
    expect(r.baseAmount).toBe(164);
    expect(r.serviceAmount).toBe(2);
    expect(r.levyAmount).toBe(0);
    expect(r.levyPct).toBe(0);
    expect(r.cardLevyPct).toBe(0);

    const base = row(r.lines, 'base');
    expect(base).toMatchObject({
      label: 'Base rate',
      sortOrder: 0,
      editable: true,
      cardAmount: 80,
      quotedAmount: 80,
      detail: null,
      quotedDetail: null,
      reason: null,
      reasonBy: null,
    });

    const distance = row(r.lines, 'distance');
    expect(distance).toMatchObject({
      label: 'Distance',
      sortOrder: 1,
      editable: true,
      cardAmount: 60,
      quotedAmount: 75,
      detail: '30 km, 0 free x 2.5',
      quotedDetail: '30 km, 0 free x 2.5',
      cardDetail: '30 km, 0 free x 2',
      reason: `Price per km: ${DIST_REASON}`,
      reasonBy: 'Ops One',
    });
    expect(distance.detail).toMatch(KM_DETAIL);

    const waiting = row(r.lines, 'waiting');
    expect(waiting).toMatchObject({ sortOrder: 2, cardAmount: 9, quotedAmount: 9, detail: '62 min, 50 free x 0.75' });
    expect(waiting.detail).toMatch(MIN_DETAIL);

    const lg = row(r.lines, 'service:LG');
    expect(lg).toMatchObject({
      label: 'Lift Gate',
      sortOrder: 10,
      editable: true,
      cardAmount: 5,
      quotedAmount: 2,
      detail: 'quoted price',
      cardDetail: 'rate card price',
      reason: `Lift Gate: ${LG_REASON}`,
      reasonBy: 'Ops One',
    });

    const tax = row(r.lines, 'tax');
    expect(tax).toMatchObject({
      label: 'Tax',
      sortOrder: 950,
      editable: false,
      cardAmount: 20.02,
      quotedAmount: 21.58,
      detail: '13% of 166.00 sub total',
      source: null,
      cardDetail: null,
      quotedDetail: null,
    });
  });

  it('10. After Hour included in the quote is charged even when the order did not tick it', () => {
    const r = priceQuotedJob(
      appleJob({
        ticked: [],
        afterHoursServiceId: 'AH',
        quote: appleQuote({
          services: [{ additionalServiceId: 'AH', name: 'After Hour Charge', isAfterHours: true, price: 45 }],
          afterHoursIncluded: true,
          changes: [],
        }),
      }),
    );
    const ah = row(r.lines, 'service:AH');
    expect(ah).toMatchObject({
      kind: 'SERVICE',
      label: 'After Hour Charge',
      amount: 45,
      quotedAmount: 45,
      cardAmount: 0,
      sortOrder: 10,
      // After Hours is editable like any service row; only levy and tax are not.
      editable: true,
      detail: 'quoted price',
      source: 'QUOTE',
    });
    // 80 + 75 + 9 + 45 = 209, tax 27.17
    expect(r.grandTotal).toBe(236.17);
  });

  it('10. After Hour not in the quote but on the card → charged 0, card amount kept, reason from afterHours', () => {
    const r = priceQuotedJob(
      appleJob({
        ticked: [
          { id: 'LG', name: 'Lift Gate', defaultRate: 5 },
          { id: 'AH', name: 'After Hour Charge', defaultRate: 45 },
        ],
        afterHoursServiceId: 'AH',
        card: {
          ...appleCardSide,
          lines: [
            ...appleCardSide.lines.filter((l) => l.key !== 'tax'),
            { key: 'service:AH', label: 'After Hour Charge', detail: 'after hours', amount: 45 },
          ],
        },
        quote: appleQuote({
          changes: [{ field: 'afterHours', label: 'After Hour Charge', reason: 'Booked in hours', automatic: false }],
        }),
      }),
    );
    const ah = row(r.lines, 'service:AH');
    expect(ah).toMatchObject({
      label: 'After Hour Charge',
      amount: 0,
      quotedAmount: 0,
      cardAmount: 45,
      detail: 'not in quote',
      quotedDetail: 'not in quote',
      cardDetail: 'after hours',
      sortOrder: 12,
      editable: true,
      source: 'QUOTE',
      reason: 'After Hour Charge: Booked in hours',
      reasonBy: 'Ops One',
    });
    // Only one After Hour row even though the order ticked it.
    expect(r.lines.filter((l) => l.key === 'service:AH')).toHaveLength(1);
    expect(r.grandTotal).toBe(187.58);
  });

  it('10. a quoted After Hour is still charged after the After Hour service is switched off', () => {
    const r = priceQuotedJob(
      appleJob({
        ticked: [],
        afterHoursServiceId: null,
        quote: appleQuote({
          services: [{ additionalServiceId: 'AH', name: 'After Hour Charge', isAfterHours: true, price: 45 }],
          afterHoursIncluded: true,
          changes: [],
        }),
      }),
    );
    expect(row(r.lines, 'service:AH')).toMatchObject({ amount: 45, quotedAmount: 45, source: 'QUOTE' });
    expect(r.grandTotal).toBe(236.17);
  });

  it('10. no After Hour row when neither the quote nor the card has one', () => {
    const r = priceQuotedJob(appleJob({ afterHoursServiceId: 'AH' }));
    expect(byKey(r.lines, 'service:AH')).toBeUndefined();
  });

  it('11. a ticked service not in the quote is priced from the card, or its standard price', () => {
    const withCard = priceQuotedJob(
      appleJob({
        ticked: [
          { id: 'LG', name: 'Lift Gate', defaultRate: 5 },
          { id: 'TL', name: 'Tail Lift', defaultRate: 12 },
        ],
        card: {
          ...appleCardSide,
          lines: [...appleCardSide.lines, { key: 'service:TL', label: 'Tail Lift', detail: 'rate card price', amount: 15 }],
        },
      }),
    );
    expect(row(withCard.lines, 'service:TL')).toMatchObject({
      source: 'CARD',
      amount: 15,
      cardAmount: 15,
      quotedAmount: null,
      quotedDetail: null,
      detail: 'not in quote, rate card price',
      cardDetail: 'not in quote, rate card price',
      sortOrder: 11,
      editable: true,
      reason: null,
      reasonBy: null,
    });

    const noCard = priceQuotedJob(
      appleJob({
        card: NO_CARD,
        ticked: [
          { id: 'LG', name: 'Lift Gate', defaultRate: 5 },
          { id: 'TL', name: 'Tail Lift', defaultRate: 12 },
        ],
      }),
    );
    expect(row(noCard.lines, 'service:TL')).toMatchObject({
      source: 'CARD',
      amount: 12,
      cardAmount: 12,
      quotedAmount: null,
      detail: 'not in quote, standard price',
    });
  });

  it('12. actual km unknown → the quoted km and a warning', () => {
    const r = priceQuotedJob(appleJob({ actualKm: null, quote: appleQuote({ distanceKm: 28.5 }) }));
    expect(r.distanceKm).toBe(28.5);
    expect(r.distanceFromQuote).toBe(true);
    expect(r.warnings).toEqual(['Distance was not measured for this job, so the quoted 28.5 km was used.']);
    expect(row(r.lines, 'distance')).toMatchObject({ amount: 71.25, detail: '28.5 km, 0 free x 2.5' });
  });

  it('13. automatic NO_MATCH reasons never become row reasons', () => {
    const auto = 'No matching rate card — Brampton Florist has no rate card';
    const r = priceQuotedJob({
      quote: {
        ...noCardQuote,
        changes: [
          { field: 'base', label: 'Base price', reason: auto, automatic: true },
          { field: 'freeKm', label: 'Free km', reason: auto, automatic: true },
          { field: 'ratePerKm', label: 'Price per km', reason: auto, automatic: true },
          { field: 'freeWaitMinutes', label: 'Free waiting (min)', reason: auto, automatic: true },
          { field: 'waitRatePerMinute', label: 'Waiting price per min', reason: auto, automatic: true },
        ],
      },
      card: NO_CARD,
      actualKm: 22.4,
      waitMinutes: 45,
      ticked: [],
      afterHoursServiceId: null,
      taxPct: 13,
    });
    for (const key of ['base', 'distance', 'waiting']) {
      expect(row(r.lines, key).reason).toBeNull();
      expect(row(r.lines, key).reasonBy).toBeNull();
    }
  });

  it('levy row exists when only the card has a levy, charged at the quote percentage', () => {
    const r = priceQuotedJob(appleJob({ card: { ...appleCardSide, levyPct: 5, lines: [...appleCardSide.lines, { key: 'levy', label: 'Levy 5%', detail: null, amount: 7.45 }] } }));
    expect(row(r.lines, 'levy')).toMatchObject({
      kind: 'LEVY',
      label: 'Levy 0%',
      amount: 0,
      quotedAmount: 0,
      cardAmount: 7.45,
      sortOrder: 900,
      editable: false,
      source: 'QUOTE',
      detail: '0% of 164.00 base price',
      cardDetail: null,
      quotedDetail: null,
    });
    expect(r.cardLevyPct).toBe(5);
    expect(r.quotedLevyPct).toBe(0);
    expect(r.grandTotal).toBe(187.58);
  });
});

// ── switchSource ────────────────────────────────────────────────────────────

describe('switchSource', () => {
  const rows5 = () => priceQuotedJob(appleJob()).lines;

  it('6. distance to CARD → 170.63, back to QUOTE → 187.58, formula kept each way', () => {
    const toCard = switchSource(rows5(), 'distance', 'CARD', opts());
    expect(row(toCard.rows, 'distance')).toMatchObject({ amount: 60, source: 'CARD', detail: '30 km, 0 free x 2' });
    expect(row(toCard.rows, 'distance').detail).toMatch(KM_DETAIL);
    expect(toCard.baseAmount).toBe(149);
    expect(toCard.serviceAmount).toBe(2);
    expect(toCard.taxAmount).toBe(19.63);
    expect(toCard.grandTotal).toBe(170.63);
    expect(row(toCard.rows, 'tax')).toMatchObject({ amount: 19.63, detail: '13% of 151.00 sub total' });
    // reason never changes with a switch
    expect(row(toCard.rows, 'distance').reason).toBe(`Price per km: ${DIST_REASON}`);

    const back = switchSource(toCard.rows, 'distance', 'QUOTE', opts());
    expect(row(back.rows, 'distance')).toMatchObject({ amount: 75, source: 'QUOTE', detail: '30 km, 0 free x 2.5' });
    expect(row(back.rows, 'distance').detail).toMatch(KM_DETAIL);
    expect(back.taxAmount).toBe(21.58);
    expect(back.grandTotal).toBe(187.58);
  });

  it('does not mutate the rows it is given', () => {
    const rows = rows5();
    const snapshot = JSON.stringify(rows);
    switchSource(rows, 'distance', 'CARD', opts());
    expect(JSON.stringify(rows)).toBe(snapshot);
  });

  it('6. refuses: NO_CARD_AMOUNT, NO_QUOTED_AMOUNT, NOT_SWITCHABLE, NO_SUCH_LINE', () => {
    const noCardRows = priceQuotedJob({
      quote: noCardQuote,
      card: NO_CARD,
      actualKm: 22.4,
      waitMinutes: 45,
      ticked: [{ id: 'TL', name: 'Tail Lift', defaultRate: 20 }],
      afterHoursServiceId: null,
      taxPct: 13,
    }).lines;
    expect(() => switchSource(noCardRows, 'base', 'CARD', opts())).toThrow('NO_CARD_AMOUNT');
    expect(() => switchSource(rows5(), 'tax', 'CARD', opts())).toThrow('NOT_SWITCHABLE');
    expect(() => switchSource(rows5(), 'nope', 'CARD', opts())).toThrow('NO_SUCH_LINE');

    const notQuoted = priceQuotedJob(
      appleJob({
        ticked: [
          { id: 'LG', name: 'Lift Gate', defaultRate: 5 },
          { id: 'TL', name: 'Tail Lift', defaultRate: 12 },
        ],
      }),
    ).lines;
    expect(() => switchSource(notQuoted, 'service:TL', 'QUOTE', opts())).toThrow('NO_QUOTED_AMOUNT');
  });

  it('6. a row typed by hand (source null) switches to either side', () => {
    const edited = rows5().map((r) =>
      r.key === 'distance' ? { ...r, amount: 70, source: null, detail: 'edited by hand' } : r,
    );
    const toCard = switchSource(edited, 'distance', 'CARD', opts());
    expect(row(toCard.rows, 'distance')).toMatchObject({ amount: 60, source: 'CARD', detail: '30 km, 0 free x 2' });
    expect(toCard.grandTotal).toBe(170.63);

    const toQuote = switchSource(edited, 'distance', 'QUOTE', opts());
    expect(row(toQuote.rows, 'distance')).toMatchObject({ amount: 75, source: 'QUOTE', detail: '30 km, 0 free x 2.5' });
    expect(toQuote.grandTotal).toBe(187.58);
  });

  it('falls back to generic wording when a side has no working', () => {
    const rows = rows5().map((r) => (r.key === 'base' ? { ...r, cardDetail: null, quotedDetail: null } : r));
    expect(row(switchSource(rows, 'base', 'CARD', opts()).rows, 'base').detail).toBe('rate card price');
    expect(row(switchSource(rows, 'base', 'QUOTE', opts()).rows, 'base').detail).toBe('quoted price');
  });

  it('14. no LEVY row and currentLevyPct 5 → levyPct stays 5', () => {
    const res = switchSource(rows5(), 'distance', 'CARD', opts({ currentLevyPct: 5 }));
    expect(byKey(res.rows, 'levy')).toBeUndefined();
    expect(res.levyPct).toBe(5);
    expect(res.levyAmount).toBe(0);
    expect(res.grandTotal).toBe(170.63);
  });

  it('switching the levy row recomputes it at the chosen side percentage', () => {
    const rows = priceQuotedJob(
      appleJob({
        quote: appleQuote({ values: { ...APPLE_FINAL, levyPct: 5 } }),
        card: { ...appleCardSide, levyPct: 2, lines: [...appleCardSide.lines, { key: 'levy', label: 'Levy 2%', detail: null, amount: 2.98 }] },
      }),
    ).lines;
    // quoted: carriage 164, levy 8.20
    expect(row(rows, 'levy').amount).toBe(8.2);
    const o = opts({ cardLevyPct: 2, quotedLevyPct: 5, currentLevyPct: 5 });
    const toCard = switchSource(rows, 'levy', 'CARD', o);
    expect(toCard.levyPct).toBe(2);
    expect(row(toCard.rows, 'levy')).toMatchObject({
      source: 'CARD',
      amount: 3.28,
      label: 'Levy 2%',
      detail: '2% of 164.00 base price',
    });
    expect(toCard.levyAmount).toBe(3.28);
    // 164 + 2 + 3.28 = 169.28, tax 22.01
    expect(toCard.taxAmount).toBe(22.01);
    expect(toCard.grandTotal).toBe(191.29);

    const back = switchSource(toCard.rows, 'levy', 'QUOTE', o);
    expect(back.levyPct).toBe(5);
    expect(row(back.rows, 'levy').amount).toBe(8.2);
  });

  it('15. waiting terms follow the side: CARD → 50 free, QUOTE → 30 free', () => {
    const rows = priceQuotedJob(
      appleJob({ quote: appleQuote({ values: { ...APPLE_FINAL, freeWaitMinutes: 30 } }) }),
    ).lines;
    expect(row(rows, 'waiting')).toMatchObject({ amount: 24, detail: '62 min, 30 free x 0.75' });
    const o = opts({ cardFreeWaitMinutes: 50, quotedFreeWaitMinutes: 30, currentFreeWaitMinutes: 30 });

    const toCard = switchSource(rows, 'waiting', 'CARD', o);
    expect(toCard.freeWaitMinutes).toBe(50);
    expect(row(toCard.rows, 'waiting')).toMatchObject({ amount: 9, detail: '62 min, 50 free x 0.75' });
    expect(row(toCard.rows, 'waiting').detail).toMatch(MIN_DETAIL);

    const back = switchSource(toCard.rows, 'waiting', 'QUOTE', o);
    expect(back.freeWaitMinutes).toBe(30);
    expect(row(back.rows, 'waiting')).toMatchObject({ amount: 24, detail: '62 min, 30 free x 0.75' });
  });

  it('appends a tax row when none exists and tax is due', () => {
    const rows = rows5().filter((r) => r.kind !== 'TAX');
    const res = switchSource(rows, 'distance', 'CARD', opts());
    expect(row(res.rows, 'tax')).toMatchObject({
      kind: 'TAX',
      label: 'Tax',
      sortOrder: 950,
      amount: 19.63,
      source: null,
      cardAmount: null,
      quotedAmount: null,
    });
    expect(res.grandTotal).toBe(170.63);
  });
});

// ── reapplySources ──────────────────────────────────────────────────────────

describe('16. reapplySources', () => {
  const toOld = (rows: ChargedRow[]) =>
    rows.map((r) => ({ key: r.key, label: r.label, source: r.source, amount: r.amount }));

  it('re-applies an earlier CARD choice onto fresh QUOTE rows', () => {
    const before = switchSource(priceQuotedJob(appleJob()).lines, 'distance', 'CARD', opts()).rows;
    const fresh = priceQuotedJob(appleJob()).lines;
    const { result, lost } = reapplySources(toOld(before), fresh, opts());
    expect(lost).toEqual([]);
    expect(result).not.toBeNull();
    expect(row(result!.rows, 'distance')).toMatchObject({ source: 'CARD', amount: 60 });
    expect(result!.taxAmount).toBe(19.63);
    expect(result!.grandTotal).toBe(170.63);
  });

  it('reports a choice it cannot re-apply and returns result null', () => {
    const before = switchSource(priceQuotedJob(appleJob()).lines, 'distance', 'CARD', opts()).rows;
    const fresh = priceQuotedJob(appleJob({ card: { ...appleCardSide, ok: false, rateCardId: null } })).lines;
    expect(row(fresh, 'distance').cardAmount).toBeNull();
    const { result, lost } = reapplySources(toOld(before), fresh, opts());
    expect(result).toBeNull();
    expect(lost).toEqual([{ key: 'distance', label: 'Distance', from: 'Rate card $60.00', to: 'Quoted $75.00' }]);
    expect(`${lost[0].from} → ${lost[0].to}`).toBe('Rate card $60.00 → Quoted $75.00');
  });

  it('ignores old rows typed by hand', () => {
    const old = toOld(priceQuotedJob(appleJob()).lines).map((r) =>
      r.key === 'distance' ? { ...r, source: null, amount: 70 } : r,
    );
    const { result, lost } = reapplySources(old, priceQuotedJob(appleJob()).lines, opts());
    expect(result).toBeNull();
    expect(lost).toEqual([]);
  });
});
