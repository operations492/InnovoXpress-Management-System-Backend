/**
 * A discount is a percentage taken off a TOTAL — never off a single price row.
 *
 * It is applied to the amount the customer would otherwise pay, tax included (the business
 * chose "after tax"): the tax line is left on the full price and the discount comes off the
 * grand total. Quotes and invoices both call this one function, so a 10% discount rounds the
 * same way everywhere.
 */
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export interface DiscountResult {
  /** The percentage actually applied, clamped to 0–100. */
  discountPct: number;
  /** The money taken off, always ≥ 0, rounded to cents. */
  discountAmount: number;
  /** The total after the discount. */
  total: number;
}

export function applyDiscount(totalBefore: number, pct: number | null | undefined): DiscountResult {
  const p = Number.isFinite(pct) ? Math.min(100, Math.max(0, Number(pct))) : 0;
  const before = round2(totalBefore);
  if (p === 0 || before <= 0) return { discountPct: p, discountAmount: 0, total: before };
  const discountAmount = round2((before * p) / 100);
  return { discountPct: p, discountAmount, total: round2(before - discountAmount) };
}
