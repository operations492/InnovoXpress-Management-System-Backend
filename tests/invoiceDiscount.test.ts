import { describe, it, expect } from 'vitest';
import { updateInvoiceSchema } from '../src/schemas/invoice.schema.js';
import { applyDiscount } from '../src/utils/discount.js';

// DB-free: the request rule for the invoice discount and the total maths refreshTotals uses.
describe('invoice discount', () => {
  it('accepts a 0–100 percentage with at most two decimals', () => {
    for (const v of [0, 10, 12.5, 33.33, 100]) {
      expect(updateInvoiceSchema.safeParse({ discountPct: v }).success).toBe(true);
    }
  });

  it('rejects out-of-range, over-precise and non-numeric values', () => {
    for (const v of [-1, 100.01, 12.345, '10']) {
      expect(updateInvoiceSchema.safeParse({ discountPct: v }).success).toBe(false);
    }
  });

  it('stays strict — an unknown key is still a 400', () => {
    expect(updateInvoiceSchema.safeParse({ discountPct: 5, discount: 5 }).success).toBe(false);
  });

  it('takes the discount off the total after tax', () => {
    // Two jobs of 100 + 13% tax = 226.00 on the invoice; 10% off is 22.60.
    expect(applyDiscount(226, 10)).toEqual({ discountPct: 10, discountAmount: 22.6, total: 203.4 });
    expect(applyDiscount(226, 0)).toEqual({ discountPct: 0, discountAmount: 0, total: 226 });
  });
});
