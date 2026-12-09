import { z } from 'zod';
import { afterHoursSchema } from './catalog.schema.js';

/*
 * A rate card and the five numbers that price a job into one zone through it.
 *
 * The five are deliberately all there is: a base rate, the distance it covers,
 * the rate beyond that, the waiting time it covers, and the rate beyond that.
 * Quantity, weight and minimum-charge tiers exist in other systems and are not
 * modelled here, so no field can be set that nothing reads.
 */

const name = z.string().trim().min(1, 'Name is required').max(80);
const memo = z.string().trim().max(500);

/** numeric(12,2) — money. */
const amount = z.coerce.number().min(0).max(9_999_999.99);
/** numeric(12,4) — a rate applied per kilometre or per minute. */
const perUnit = z.coerce.number().min(0).max(99_999.9999);
/** numeric(8,2) — a distance in kilometres. */
const km = z.coerce.number().min(0).max(999_999.99);
const minutes = z.coerce.number().int().min(0).max(100_000);
/** numeric(5,2) — a percentage, 50 meaning 50%. Matched by a CHECK in the database. */
const percent = z.coerce.number().min(0).max(100);

/** A row id. */
const id = z.string().min(1);

/**
 * A new card. Customers are optional — a card is a price book that any number
 * of customers can share, and one may be drafted before anyone is put on it —
 * and so is the zone list, which can be chosen later (rates and additional
 * services cannot be written until it is). The Generic card is seeded by the
 * database, never created here, so `isGeneric` is not a field.
 */
export const createRateCardSchema = z
  .object({
    name,
    clientIds: z.array(id).max(200, 'Put at most 200 customers on a card at a time').optional(),
    zoneListId: id.nullable().optional(),
    validFrom: z.coerce.date(),
    validTo: z.coerce.date(),
    memo: memo.optional(),
    levyPct: percent.optional(),
  })
  .strict()
  .refine((v) => v.validTo >= v.validFrom, {
    message: 'The expiry date cannot be before the effective date',
    path: ['validTo'],
  });

/**
 * The zone list can still be changed — or cleared with null — while the card
 * has no rates; the service refuses once it does, because every stored route
 * points into the old list. Customers are added and removed one at a time on
 * their own endpoints, and `isGeneric` can never be set by anyone.
 */
export const updateRateCardSchema = z
  .object({
    name: name.optional(),
    zoneListId: id.nullable().optional(),
    validFrom: z.coerce.date().optional(),
    validTo: z.coerce.date().optional(),
    memo: memo.nullable().optional(),
    active: z.boolean().optional(),
    levyPct: percent.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

/**
 * One cell of the grid, written whole. There is no PATCH for a single number:
 * the five are read together when a job is priced, so they are written together.
 */
export const putRouteRateSchema = z
  .object({
    serviceLevelId: z.string().min(1),
    /**
     * Where the job is going. Where it came from, and what it carries, do not
     * change the price.
     */
    toZoneId: z.string().min(1),
    baseRate: amount.default(0),
    freeKm: km.default(0),
    ratePerKm: perUnit.default(0),
    freeWaitMinutes: minutes.default(0),
    waitRatePerMinute: perUnit.default(0),
  })
  .strict();

/** The additional-services dialog is opened for one service level at a time. */
export const listCardServicesQuerySchema = z
  .object({ serviceLevelId: z.string().min(1) })
  .strict();

/**
 * The whole list of additional services added to one service level on this
 * card, each at this customer's price. It REPLACES the level's list: a service
 * left out is taken off the level (and so charges its standard price again if
 * ticked on an order), and an empty list takes every one off.
 *
 * `hours` is the level's own after-hours range and belongs to the After Hour
 * Charge only; null, absent, or a range with nothing set means "use the
 * standard times on the After Hour Charge itself".
 */
export const putCardServicesSchema = z
  .object({
    serviceLevelId: z.string().min(1),
    services: z
      .array(
        z
          .object({
            additionalServiceId: z.string().min(1),
            rate: amount,
            hours: afterHoursSchema.nullable().optional(),
          })
          .strict(),
      )
      .max(100, 'Send at most 100 additional services at a time'),
  })
  .strict()
  .refine(
    (v) => new Set(v.services.map((s) => s.additionalServiceId)).size === v.services.length,
    { message: 'Each additional service can appear only once', path: ['services'] },
  );

/**
 * A dry run of one card: what a job would cost, with nothing stored.
 *
 * Distance and waiting are typed in rather than measured. The point is to test
 * the price book, not the road, and a Routes call would put a bill on every
 * keystroke of a what-if.
 */
export const quoteSchema = z
  .object({
    /** Context only: the price is decided by the destination alone. */
    pickupPostalCode: z.string().trim().min(1).max(12).optional(),
    deliveryPostalCode: z.string().trim().min(1).max(12),
    serviceLevelId: z.string().min(1),
    distanceKm: km.default(0),
    /** Pickup and delivery waiting together; the rate's free minutes come off once. */
    waitMinutes: minutes.default(0),
    additionalServiceIds: z.array(z.string().min(1)).max(50).default([]),
    /** Which day to judge the card's window against. Defaults to today. */
    on: z.coerce.date().optional(),
    /**
     * Sales tax on the sub total, as a percentage. Passed in rather than read
     * from settings, because tax depends on the customer's exemption and on
     * the jurisdiction — neither of which is the rate card's business. Zero,
     * the default, leaves the quote untaxed.
     */
    taxPct: percent.default(0),
  })
  .strict();

export const serviceLevelParamSchema = z
  .object({ id: z.string().min(1), serviceLevelId: z.string().min(1) })
  .strict();

export const rateCardIdParamSchema = z.object({ id: z.string().min(1) }).strict();

/** Put one customer on a card. */
export const rateCardClientBodySchema = z.object({ clientId: id }).strict();

/** Take one customer off a card. */
export const rateCardClientParamSchema = z.object({ id: id, clientId: id }).strict();

export const rateParamSchema = z
  .object({ id: z.string().min(1), rateId: z.string().min(1) })
  .strict();

export const listRateCardsQuerySchema = z
  .object({
    clientId: z.string().min(1).optional(),
    includeInactive: z.enum(['true', 'false']).default('false'),
  })
  .strict();

/** The editor asks for one service level at a time. */
export const listRatesQuerySchema = z
  .object({
    serviceLevelId: z.string().min(1).optional(),
  })
  .strict();

export type CreateRateCardInput = z.infer<typeof createRateCardSchema>;
export type UpdateRateCardInput = z.infer<typeof updateRateCardSchema>;
export type RateCardClientBody = z.infer<typeof rateCardClientBodySchema>;
export type PutRouteRateInput = z.infer<typeof putRouteRateSchema>;
export type PutCardServicesInput = z.infer<typeof putCardServicesSchema>;
export type ListCardServicesQuery = z.infer<typeof listCardServicesQuerySchema>;
export type ListRateCardsQuery = z.infer<typeof listRateCardsQuerySchema>;
export type ListRatesQuery = z.infer<typeof listRatesQuerySchema>;
export type QuoteInput = z.infer<typeof quoteSchema>;
