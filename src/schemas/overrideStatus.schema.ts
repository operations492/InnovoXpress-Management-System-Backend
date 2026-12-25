import { z } from 'zod';
import { ConsignmentStatus } from '@prisma/client';

/** A correction is one transaction per order, so fewer at a time than a bulk assign. */
const MAX_BULK_OVERRIDE = 200;

/**
 * An operator setting a status by hand, for one order or many.
 *
 * Every status is allowed, forward or back, which is why the reason is not
 * optional: it is the only record of why the order left its normal path. The
 * driver's own endpoint (`changeStatusSchema`) stays limited to the four manual
 * steps.
 */
export const overrideStatusSchema = z
  .object({
    consignmentIds: z
      .array(z.string().min(1))
      .min(1, 'Select at least one order')
      .max(MAX_BULK_OVERRIDE, `At most ${MAX_BULK_OVERRIDE} orders at a time`),
    status: z.enum(ConsignmentStatus),
    reason: z.string().trim().min(3, 'Say why, in at least 3 characters').max(500),
    /** For the orders that have no driver, unless `driverForAll` is set. */
    driverId: z.string().min(1).optional(),
    driverForAll: z.boolean().optional(),
    useEarlierProofs: z.boolean().optional(),
  })
  .strict()
  .refine((v) => !v.driverForAll || v.driverId !== undefined, {
    message: 'Pick the driver who takes all of these orders',
    path: ['driverId'],
  });

export type OverrideStatusInput = z.infer<typeof overrideStatusSchema>;
