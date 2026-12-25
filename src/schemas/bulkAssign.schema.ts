import { z } from 'zod';

/**
 * Orders in one bulk assign or unassign. Bounded because an unbounded list is an
 * unbounded transaction; the number of statements is the same for 1 and for 500.
 */
export const MAX_BULK_ASSIGN = 500;

/**
 * What a driver does to a whole route with one tap: start it, arrive, sign for all
 * of it. A route has no stop limit, so this only keeps one request to a sane size.
 */
export const MAX_ROUTE_BATCH = 1_000;

export const bulkAssignSchema = z
  .object({
    consignmentIds: z
      .array(z.string().min(1))
      .min(1, 'Select at least one order')
      .max(MAX_BULK_ASSIGN, `At most ${MAX_BULK_ASSIGN} orders at a time`),
    driverId: z.string().min(1, 'Driver is required'),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export type BulkAssignInput = z.infer<typeof bulkAssignSchema>;
