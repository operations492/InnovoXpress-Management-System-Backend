/**
 * Hours and money for shifts billed by the hour.
 *
 * Time is never rounded: it is kept in whole seconds from the tap to the invoice.
 * Only the amount is, once, to the cent, and it is worked out in whole numbers
 * because 0.1 + 0.2 is not 0.3 in a computer.
 */

const MS = 1000;

/** The second a moment falls in. Every time a shift stores goes through here. */
export const wholeSecond = (at: Date): Date => new Date(Math.floor(at.getTime() / MS) * MS);

export const secondsBetween = (from: Date, to: Date): number =>
  Math.round((to.getTime() - from.getTime()) / MS);

/** n / d as a whole number, halves up. Both must be whole and not negative. */
const divide = (n: number, d: number): number => Math.floor((2 * n + d) / (2 * d));

const cents = (amount: number): number => Math.round(amount * 100);

/** seconds × rate ÷ 3600, to the cent. 29,280 s at $45 an hour is exactly $366.00. */
export function shiftAmount(seconds: number, hourlyRate: number | null): number {
  if (hourlyRate === null) return 0;
  return divide(seconds * cents(hourlyRate), 3600) / 100;
}

/** An amount, its tax and both together, each to the cent. */
export function withTax(amount: number, taxPct: number) {
  const net = cents(amount);
  const tax = divide(net * cents(taxPct), 10_000);
  return { taxAmount: tax / 100, grandTotal: (net + tax) / 100 };
}

/** `8:08:05`, the exact time as it is printed. Hours are not turned into days. */
export function hms(seconds: number): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(seconds / 3600)}:${two(Math.floor((seconds % 3600) / 60))}:${two(seconds % 60)}`;
}
