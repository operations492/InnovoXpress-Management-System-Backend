import { z } from 'zod';

/*
 * Quotes — request bodies. Every object is .strict(): an unknown key is a 400.
 *
 * `id` and `isoDateTime` are the same rules consignment.schema.ts uses for its
 * ids (`z.string().min(1)`) and for `pickupAfter` (`z.coerce.date()`), so a
 * quote accepts exactly what the order form already sends.
 */
const id = z.string().min(1);
const isoDateTime = z.coerce.date();

const money = z.number().finite().min(0).max(100000);

const addressSchema = z
  .object({
    line1: z.string().trim().min(1).max(200),
    city: z.string().trim().max(80),
    province: z.string().trim().max(2).nullable(),
    postcode: z.string().trim().max(10).nullable(),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  })
  .strict();

export const overridesSchema = z
  .object({
    base: money.optional(),
    freeKm: z.number().finite().min(0).max(10000).optional(),
    ratePerKm: z.number().finite().min(0).max(1000).optional(),
    freeWaitMinutes: z.number().int().min(0).max(1440).optional(),
    waitRatePerMinute: z.number().finite().min(0).max(100).optional(),
    levyPct: z.number().finite().min(0).max(100).optional(),
  })
  .strict();

/**
 * A discount % off the quote's TOTAL, taken after tax. 0–100, at most 2 decimals.
 * Exported so the invoice schema accepts exactly the same values.
 */
export const discountPctSchema = z
  .number()
  .min(0)
  .max(100)
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, { message: 'At most 2 decimals' });

const serviceOverridesSchema = z
  .array(z.object({ additionalServiceId: id, price: money }).strict())
  .max(50);

const draftFields = {
  typedKm: z.number().finite().positive().max(5000).nullable().default(null),
  overrides: overridesSchema.default({}),
  serviceOverrides: serviceOverridesSchema.default([]),
};

/** Built once; both the calculate and the quick-save bodies derive from it. */
const calcObject = z
  .object({
    // Required: every quote is for a real, active customer. A new one is added
    // first with POST /api/clients/quick.
    clientId: z.string({ error: 'Pick a customer, or add a new one' }).min(1, 'Pick a customer, or add a new one'),
    serviceLevelId: id,
    additionalServiceIds: z.array(id).max(50).default([]),
    pickup: addressSchema,
    drop: addressSchema.extend({ postcode: z.string().trim().min(3).max(10) }).strict(),
    pickupAfter: isoDateTime.nullable().default(null),
    deliverBefore: isoDateTime.nullable().default(null),
    afterHours: z.boolean().nullable().default(null), // null = use the suggestion
    discountPct: discountPctSchema.optional(),
    ...draftFields,
  })
  .strict();

const timesInOrder = (b: { pickupAfter: Date | null; deliverBefore: Date | null }) =>
  !b.pickupAfter || !b.deliverBefore || b.pickupAfter.getTime() <= b.deliverBefore.getTime();
const timesMessage = { message: 'Pickup-after must be before deliver-by', path: ['deliverBefore'] };

export const calculateQuoteSchema = calcObject.refine(timesInOrder, timesMessage);

const reasonsSchema = z.record(z.string().max(80), z.string().trim().max(300)).default({});
const calcHash = z.string().regex(/^[0-9a-f]{64}$/);

export const saveQuickQuoteSchema = calcObject
  .extend({
    reasons: reasonsSchema,
    calcHash,
    ref: z
      .string()
      .regex(/^Q-\d{6,}$/)
      .optional(), // re-save → next version of this quick quote
  })
  .strict()
  .refine(timesInOrder, timesMessage);

export const saveOrderQuoteSchema = z
  .object({
    afterHours: z.boolean(),
    discountPct: discountPctSchema.optional(),
    ...draftFields,
    reasons: reasonsSchema,
    calcHash,
    fromQuickQuote: z.boolean().default(false),
    sourceQuoteId: id.nullable().default(null),
  })
  .strict();

export const quoteIdParamSchema = z.object({ quoteId: id }).strict();
export const consignmentQuoteParamSchema = z.object({ id }).strict();

export type CalculateQuoteInput = z.infer<typeof calculateQuoteSchema>;
export type SaveQuickQuoteInput = z.infer<typeof saveQuickQuoteSchema>;
export type SaveOrderQuoteInput = z.infer<typeof saveOrderQuoteSchema>;
export type QuoteOverrides = z.infer<typeof overridesSchema>;
