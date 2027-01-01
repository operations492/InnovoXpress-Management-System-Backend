import { z } from 'zod';
import { hourlyRate } from './client.schema.js';

/**
 * Money arrives as a number and is stored as Decimal(12,2). Two decimals is
 * enforced here rather than left to the database, because a rounding surprise
 * found at INSERT time is a 500 and found here is a readable 400. The check
 * allows for binary float noise — 19.99 * 100 is 1998.9999999999998 — so an
 * amount an operator can type is not refused for it.
 */
const money = z.coerce
  .number()
  .min(-9_999_999)
  .max(9_999_999)
  .refine((n) => Number.isFinite(n) && Math.abs(Math.round(n * 100) - n * 100) < 1e-6, {
    message: 'Use at most two decimal places',
  });

/**
 * A rate in percent (levy, tax), stored as Decimal(5,2), so the same two
 * decimals as money, with the same allowance for float noise (8.13 * 100 is
 * 813.0000000000001). Not coerced: a JSON body sends a number, and coercion
 * would turn null, "" or false into a typed 0% rate rather than a 400.
 */
const pct = z
  .number()
  .min(0)
  .max(100)
  .refine((n) => Number.isFinite(n) && Math.abs(Math.round(n * 100) - n * 100) < 1e-6, {
    message: 'Use at most two decimal places',
  });

const id = z.string().min(1);
const ids = z.array(id).min(1).max(500);
/**
 * The same list, but allowed to be empty.
 *
 * An invoice can legitimately be raised with nothing on it — a customer agreed
 * to be billed this cycle and the work is still being delivered — and jobs are
 * added to it afterwards. Adding jobs is a different act and still demands at
 * least one, because an add of nothing is a mistake rather than an intention.
 */
const maybeIds = z.array(id).max(500);

/**
 * The delivered, uninvoiced jobs in a window, LISTED but not priced: no paid
 * routing lookups, so the list is instant. Pricing is asked for separately,
 * for only the jobs an operator ticks (`priceJobsSchema`).
 */
export const invoiceCandidatesSchema = z
  .object({
    clientId: id,
    /** Inclusive both ends, judged on the delivery date in the business zone. */
    from: z.coerce.date(),
    to: z.coerce.date(),
  })
  .strict();

/**
 * Price just these jobs, as they would go on an invoice. Capped per call so a
 * ticked screenful is priced in small batches the screen can show as they land.
 */
export const priceJobsSchema = z
  .object({
    clientId: id,
    consignmentIds: z.array(id).min(1).max(50),
    /** Price for this existing invoice (its stored tax rate) instead of a new one. */
    invoiceId: id.optional(),
  })
  .strict();

/** Which delivered, uninvoiced jobs could go on an invoice for this customer. */
export const previewInvoiceSchema = z
  .object({
    clientId: id,
    /** Inclusive both ends, judged on the delivery date. */
    from: z.coerce.date(),
    to: z.coerce.date(),
  })
  .strict();

export const createInvoiceSchema = z
  .object({
    clientId: id,
    /** Defaults to today in the service, which is what the button does. */
    invoiceDate: z.coerce.date().optional(),
    consignmentIds: maybeIds.default([]),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict();

/**
 * Open and close only. Approval is its own endpoint because it stamps a person
 * against a decision, and burying that in a generic PATCH makes it look like
 * an ordinary field change.
 */
/** Blank and absent both mean "not given"; stored as null. */
const optionalLine = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => v || null);

/**
 * A Bill To for one invoice. Only the name is required: a cash sale may have
 * no address worth printing. Address text is not validated, as everywhere else.
 */
export const billToOverrideSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(160),
    line1: optionalLine(200),
    line2: optionalLine(200),
    city: optionalLine(80),
    province: optionalLine(40),
    postcode: optionalLine(20),
    email: z
      .string()
      .trim()
      .toLowerCase()
      .max(160)
      .refine((v) => v === '' || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), 'Invalid email')
      .nullable()
      .optional()
      .transform((v) => v || null),
  })
  .strict();

export const updateInvoiceSchema = z
  .object({
    status: z.enum(['OPEN', 'CLOSED']).optional(),
    invoiceDate: z.coerce.date().optional(),
    dueDate: z.coerce.date().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
    /** Bill To for this invoice only; null goes back to the customer's saved details. */
    billTo: billToOverrideSchema.nullable().optional(),
    /**
     * Discount in percent (0–100, two decimals) taken off the invoice's total
     * AFTER tax. Invoice-level only: a quote's own discount never carries in.
     */
    discountPct: pct.optional(),
  })
  .strict();

export const addLinesSchema = z.object({ consignmentIds: ids }).strict();

/**
 * One side's distance and waiting terms for one job: the free kilometres, the
 * rate per km, the free waiting minutes and the rate per minute. All four are
 * required. A side is replaced whole, so its distance and waiting rows are
 * always worked out from one consistent set.
 */
const termsInput = z
  .object({
    freeKm: z.number().finite().min(0).max(10_000),
    ratePerKm: z.number().finite().min(0).max(1000),
    freeWaitMinutes: z.number().int().min(0).max(1440),
    waitRatePerMinute: z.number().finite().min(0).max(100),
  })
  .strict();

/**
 * Editing one job's money.
 *
 * The base-side amounts can be set, and so can the levy and tax PERCENTAGES —
 * never their amounts, and never a total. Levy and tax are percentages of
 * something else and their amounts are always computed from the rate, so the
 * invoice still agrees with its own arithmetic. A Reprice, a quote version
 * pick or "Use rate card price" puts the system's rates back (tax to the
 * invoice's own).
 */
export const editLineSchema = z
  .object({
    baseAmount: money.optional(),
    /**
     * Distance and Waiting are worked out from their terms (`rateTerms`), never
     * typed: an amount equal to the stored one is accepted and ignored, any
     * other is a 400.
     */
    distanceAmount: money.optional(),
    waitingAmount: money.optional(),
    /** The levy rate for this job, in percent. Its amount is still computed. */
    levyPct: pct.optional(),
    /** The tax rate for this job only, in percent. Its amount is still computed. */
    taxPct: pct.optional(),
    /**
     * Corrections to individual service charges, keyed by the price line's own
     * key (`service:<id>`).
     *
     * Charges an operator ticked can be set this way, and so can the After
     * Hours charge even when the system added it from the clock — it is a rate,
     * and the one system charge an operator is trusted to correct. Any other
     * system-added charge is refused, because editing it would let the invoice
     * disagree with the rule that produced it. A key that is not on the line,
     * or is not editable, is a 400 rather than a silent no-op.
     */
    serviceAmounts: z
      .array(z.object({ key: z.string().min(1).max(80), amount: money }).strict())
      .max(50)
      .optional(),
    /**
     * Replaces every manual line on this job, rather than appending. One
     * request carries the whole set, so removing a line is expressible — with
     * append-only there is no way to say "take that one back off".
     */
    manualLines: z
      .array(
        z
          .object({ label: z.string().trim().min(1).max(120), amount: money })
          .strict(),
      )
      .max(20)
      .optional(),
    /**
     * The distance and waiting terms for this job, per side: `card` (the rate
     * card's side, which is the job's own price when it is not quoted) and
     * `quote` (a quoted job only; 400 otherwise). The side's Distance and
     * Waiting rows are worked out again from them; this is the only way to
     * change those amounts. A Reprice puts the card's and quote's own terms back.
     */
    rateTerms: z
      .object({ card: termsInput.optional(), quote: termsInput.optional() })
      .strict()
      .optional(),
  })
  .strict();

export const listInvoicesQuerySchema = z
  .object({
    clientId: id.optional(),
    status: z.enum(['OPEN', 'CLOSED', 'APPROVED']).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    /** Matches an invoice number or a customer name, case-insensitively. */
    q: z.string().trim().max(120).optional(),
  })
  .strict();

export const invoiceIdParamSchema = z.object({ id }).strict();
export const invoiceLineParamSchema = z.object({ id, lineId: id }).strict();

/* Driver shifts billed by the hour. */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-10-19');

export const shiftCandidatesQuerySchema = z
  .object({ clientId: id, from: day.optional(), to: day.optional() })
  .strict();
export type ShiftCandidatesQuery = z.infer<typeof shiftCandidatesQuerySchema>;

export const addShiftLinesSchema = z.object({ shiftIds: ids }).strict();
export type AddShiftLinesInput = z.infer<typeof addShiftLinesSchema>;

/** The service asks for the reason; filling in a rate nobody had set needs none. */
export const editShiftLineSchema = z
  .object({
    billedSeconds: z.number().int().min(0).max(14 * 24 * 3600).optional(),
    hourlyRate: hourlyRate.optional(),
    reason: z.string().trim().min(3, 'Say why, in a few words').max(500).optional(),
  })
  .strict();
export type EditShiftLineInput = z.infer<typeof editShiftLineSchema>;

/**
 * Emailing an approved invoice. Up to 50 addresses each in To and Cc: the most
 * one email accepts from the provider (Resend).
 */
export const sendInvoiceSchema = z
  .object({
    to: z.array(z.email()).min(1, 'Add at least one recipient').max(50),
    cc: z.array(z.email()).max(50).optional(),
    /** An optional line added to the email body above the payment details. */
    message: z.string().trim().max(2000).optional(),
  })
  .strict();

/** Admin-only, and the only place the tax rate and the counter can be moved. */
export const updateFinanceSettingsSchema = z
  .object({
    taxPct: z.coerce.number().min(0).max(100).optional(),
    invoicePrefix: z.string().trim().max(12).optional(),
    invoiceNextNumber: z.coerce.number().int().min(1).max(99_999_999).optional(),
  })
  .strict();

/**
 * Charge one row of a quoted job from the rate card or from the quote. Admin
 * only (see the route). `key` is the price line's key: 'base', 'distance',
 * 'waiting', 'service:<id>' or 'levy'.
 */
export const linePriceSourceSchema = z
  .object({
    key: z.string().trim().min(1).max(80),
    source: z.enum(['CARD', 'QUOTE']),
  })
  .strict();

/**
 * Which saved version of the job's quote prices this line. Admin only (see the
 * route). `null` is the rate card alone, exactly as if the job had no quote.
 */
export const lineQuoteSchema = z.object({ quoteId: id.nullable() }).strict();

export type PreviewInvoiceInput = z.infer<typeof previewInvoiceSchema>;
export type InvoiceCandidatesInput = z.infer<typeof invoiceCandidatesSchema>;
export type PriceJobsInput = z.infer<typeof priceJobsSchema>;
export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;
export type UpdateInvoiceInput = z.infer<typeof updateInvoiceSchema>;
export type BillToOverrideInput = z.infer<typeof billToOverrideSchema>;
export type AddLinesInput = z.infer<typeof addLinesSchema>;
export type EditLineInput = z.infer<typeof editLineSchema>;
export type RateTermsInput = z.infer<typeof termsInput>;
export type ListInvoicesQuery = z.infer<typeof listInvoicesQuerySchema>;
export type UpdateFinanceSettingsInput = z.infer<typeof updateFinanceSettingsSchema>;
export type SendInvoiceInput = z.infer<typeof sendInvoiceSchema>;
export type LinePriceSourceInput = z.infer<typeof linePriceSourceSchema>;
export type LineQuoteInput = z.infer<typeof lineQuoteSchema>;
