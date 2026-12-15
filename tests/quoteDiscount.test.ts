import { describe, it, expect } from 'vitest';
import { applyDiscount } from '../src/utils/discount.js';
import { priceQuote, type PriceQuoteInput } from '../src/modules/quotes/quote.engine.js';
import {
  calcHashOf,
  requiredReasons,
  buildChanges,
  DISCOUNT_KEY,
  type CalcHashParts,
} from '../src/modules/quotes/quotes.rules.js';

type QuoteCalcDto = Parameters<typeof requiredReasons>[0];
import {
  discountPctSchema,
  calculateQuoteSchema,
  saveOrderQuoteSchema,
} from '../src/schemas/quote.schema.js';

/*
 * Discount % on a quote's TOTAL, after tax. DB-free: pure helper, engine,
 * hash/reason rules and the request schemas.
 */

describe('applyDiscount', () => {
  it('takes 10% off 113 → 11.30 off, 101.70 left', () => {
    expect(applyDiscount(113, 10)).toEqual({ discountPct: 10, discountAmount: 11.3, total: 101.7 });
  });

  it('leaves the total unchanged at 0, null or undefined', () => {
    expect(applyDiscount(113, 0)).toEqual({ discountPct: 0, discountAmount: 0, total: 113 });
    expect(applyDiscount(113, null).total).toBe(113);
    expect(applyDiscount(113, undefined).total).toBe(113);
  });

  it('100% leaves nothing', () => {
    expect(applyDiscount(113, 100)).toEqual({ discountPct: 100, discountAmount: 113, total: 0 });
  });

  it('clamps above 100', () => {
    const d = applyDiscount(113, 150);
    expect(d.discountPct).toBe(100);
    expect(d.discountAmount).toBe(113);
    expect(d.total).toBe(0);
  });

  it('rounds to cents: 33.33% of 100 → 33.33 off, 66.67 left', () => {
    expect(applyDiscount(100, 33.33)).toEqual({ discountPct: 33.33, discountAmount: 33.33, total: 66.67 });
  });
});

describe('priceQuote with a discount', () => {
  // base 80 + 20 km × $1 + one $10 service, 10% levy on carriage (100) = 10 → sub total 120; 13% tax = 15.60 → 135.60
  const input: PriceQuoteInput = {
    values: { base: 80, freeKm: 0, ratePerKm: 1, freeWaitMinutes: 0, waitRatePerMinute: 0, levyPct: 10 },
    distanceKm: 20,
    waitMinutes: null,
    services: [{ key: 'service:s1', label: 'Tailgate', detail: null, price: 10 }],
    taxPct: 13,
  };

  it('discount 0 matches no discount on every old field', () => {
    const none = priceQuote(input);
    const zero = priceQuote({ ...input, discountPct: 0 });
    for (const k of [
      'lines',
      'baseAmount',
      'distanceAmount',
      'waitingAmount',
      'serviceAmount',
      'levyAmount',
      'subTotal',
      'taxAmount',
      'total',
    ] as const) {
      expect(zero[k]).toEqual(none[k]);
    }
    expect(none.total).toBe(135.6);
    expect(none.totalBeforeDiscount).toBe(135.6);
    expect(none.discountPct).toBe(0);
    expect(none.discountAmount).toBe(0);
  });

  it('10% comes off the total after tax; sub total, tax and lines are unchanged', () => {
    const none = priceQuote(input);
    const ten = priceQuote({ ...input, discountPct: 10 });
    expect(ten.subTotal).toBe(none.subTotal);
    expect(ten.taxAmount).toBe(none.taxAmount);
    expect(ten.lines).toEqual(none.lines);
    expect(ten.totalBeforeDiscount).toBe(135.6);
    expect(ten.discountPct).toBe(10);
    expect(ten.discountAmount).toBe(13.56);
    expect(ten.total).toBe(122.04);
  });
});

describe('calcHashOf with a discount', () => {
  const parts: CalcHashParts = {
    inputsKey: 'a'.repeat(64),
    afterHoursIncluded: false,
    distanceKm: 20,
    distanceSource: 'GOOGLE',
    matchStatus: 'MATCHED',
    matchReason: null,
    rateCardId: 'card-1',
    routeRateId: 'rr-1',
    zoneId: 'zone-1',
    card: [80, 0, 1, 0, 0, 10],
    final: [80, 0, 1, 0, 0, 10],
    services: [['s1', 10, 'CARD', 10]],
    taxPct: 13,
    finalTotal: 135.6,
    cardTotal: 135.6,
  };

  it('is identical with no discount, 0 or null', () => {
    const base = calcHashOf(parts);
    expect(calcHashOf({ ...parts, discountPct: 0 })).toBe(base);
    expect(calcHashOf({ ...parts, discountPct: undefined })).toBe(base);
    expect(calcHashOf({ ...parts, discountPct: null })).toBe(base);
  });

  it('differs with 10%, and between 10% and 12.5%', () => {
    const base = calcHashOf(parts);
    const ten = calcHashOf({ ...parts, discountPct: 10 });
    expect(ten).not.toBe(base);
    expect(ten).toMatch(/^[0-9a-f]{64}$/);
    expect(calcHashOf({ ...parts, discountPct: 12.5 })).not.toBe(ten);
  });
});

describe('requiredReasons with a discount', () => {
  // Only the fields requiredReasons / buildChanges read; nothing else changed from the card.
  const unchanged = { card: 1, final: 1, changed: false };
  const calcWith = (discountPct: number): QuoteCalcDto =>
    ({
      match: { status: 'MATCHED' },
      values: {
        base: unchanged,
        freeKm: unchanged,
        ratePerKm: unchanged,
        freeWaitMinutes: unchanged,
        waitRatePerMinute: unchanged,
        levyPct: unchanged,
      },
      services: [],
      afterHours: { lockedOn: false, suggested: null, included: false },
      final: { discountPct },
    }) as unknown as QuoteCalcDto;

  it('asks for no reason without a discount', () => {
    expect(requiredReasons(calcWith(0))).toEqual([]);
  });

  it("asks for a 'discount' reason when one is given", () => {
    expect(requiredReasons(calcWith(10)).map((r) => r.key)).toEqual([DISCOUNT_KEY]);
  });

  it('buildChanges leaves the discount row to withDiscountChange (no crash, no duplicate)', () => {
    expect(buildChanges(calcWith(10), { [DISCOUNT_KEY]: 'loyal customer' }, {})).toEqual([]);
  });
});

describe('discountPct in the quote schemas', () => {
  it('accepts 12.5, 0 and 100; rejects -1, 101 and 12.345', () => {
    expect(discountPctSchema.safeParse(12.5).success).toBe(true);
    expect(discountPctSchema.safeParse(0).success).toBe(true);
    expect(discountPctSchema.safeParse(100).success).toBe(true);
    expect(discountPctSchema.safeParse(-1).success).toBe(false);
    expect(discountPctSchema.safeParse(101).success).toBe(false);
    expect(discountPctSchema.safeParse(12.345).success).toBe(false);
  });

  const calcBody = {
    clientId: 'client-1',
    serviceLevelId: 'level-1',
    pickup: { line1: '1 Main St', city: 'Toronto', province: 'ON', postcode: 'M5V 1A1', lat: 43.64, lng: -79.39 },
    drop: { line1: '2 King St', city: 'Mississauga', province: 'ON', postcode: 'L5B 1A1', lat: 43.59, lng: -79.64 },
  };

  it('the calculate body accepts 12.5 and a missing value, rejects -1, 101 and 12.345', () => {
    const ok = calculateQuoteSchema.safeParse({ ...calcBody, discountPct: 12.5 });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.discountPct).toBe(12.5);
    const missing = calculateQuoteSchema.safeParse(calcBody);
    expect(missing.success).toBe(true);
    if (missing.success) expect(missing.data.discountPct).toBeUndefined();
    for (const bad of [-1, 101, 12.345]) {
      expect(calculateQuoteSchema.safeParse({ ...calcBody, discountPct: bad }).success).toBe(false);
    }
  });

  it('the order-quote save body accepts 12.5 and a missing value, rejects -1, 101 and 12.345', () => {
    const body = { afterHours: false, calcHash: 'a'.repeat(64) };
    expect(saveOrderQuoteSchema.safeParse({ ...body, discountPct: 12.5 }).success).toBe(true);
    expect(saveOrderQuoteSchema.safeParse(body).success).toBe(true);
    for (const bad of [-1, 101, 12.345]) {
      expect(saveOrderQuoteSchema.safeParse({ ...body, discountPct: bad }).success).toBe(false);
    }
  });
});
