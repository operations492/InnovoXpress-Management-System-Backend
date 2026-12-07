import { z } from 'zod';

/*
 * Quote reports — query strings for /api/quote-reports. Every report takes a
 * business-day range; the defaults (to = business today, from = to − 29 days)
 * and the two range 400s live in quoteReports.rules.ts `resolveRange`, because
 * "today" depends on the business time zone, not on the schema.
 */

/** "2026-02-31" matches the pattern but is not a day; Date would roll it into March. */
const isRealDay = (v: string): boolean => {
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealDay, 'Not a real date');

const range = { from: day.optional(), to: day.optional() };

export const savedQuotesQuerySchema = z
  .object({
    ...range,
    q: z.string().trim().max(80).optional(),
    kind: z.enum(['ALL', 'QUICK', 'ORDER']).default('ALL'),
    match: z.enum(['MATCHED', 'NO_MATCH']).optional(),
    allVersions: z.enum(['true', 'false']).default('false'),
    page: z.coerce.number().int().min(1).max(1000).default(1),
  })
  .strict();

export const quoteChangesQuerySchema = z
  .object({ ...range, groupBy: z.enum(['operator', 'client', 'level', 'field']).default('operator') })
  .strict();

export const quoteGapsQuerySchema = z.object({ ...range }).strict();

export const quoteVsInvoiceQuerySchema = z
  .object({ ...range, clientId: z.string().trim().min(1).max(64).optional() })
  .strict();

export type SavedQuotesQuery = z.infer<typeof savedQuotesQuerySchema>;
export type QuoteChangesQuery = z.infer<typeof quoteChangesQuerySchema>;
export type QuoteGapsQuery = z.infer<typeof quoteGapsQuerySchema>;
export type QuoteVsInvoiceQuery = z.infer<typeof quoteVsInvoiceQuerySchema>;
