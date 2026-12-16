import { z } from 'zod';
import { MAX_ROUTE_STOPS } from './route.schema.js';

/**
 * Most orders one labels request may print: as many as a planned route may hold
 * (`MAX_ROUTE_STOPS`), because the console prints a whole route in one request.
 * Only the merged waypoints are capped at 25 — several orders at one building
 * merge into one — so a route can carry far more than 25 orders, and a lower
 * cap here would leave such a route with no way to print its labels at all.
 * Bounded all the same, since every id is a database read and a page of
 * barcodes; 95 ids is a few KB of query string.
 */
export const MAX_LABEL_ORDERS = MAX_ROUTE_STOPS;

/**
 * `GET /api/consignments/labels.pdf?ids=a,b,c` — one comma-separated list,
 * because the console opens the PDF in a tab and a repeated `ids=` param would
 * arrive as an array on some paths and a string on others.
 *
 * Blank segments (a trailing comma) are dropped and repeats collapse to their
 * first occurrence, so the order given — a route's sequence — is the order
 * printed. Zero ids, or more than the cap, is a 400.
 */
export const labelsQuerySchema = z
  .object({
    ids: z
      .string()
      .transform((s) => [
        ...new Set(
          s
            .split(',')
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        ),
      ])
      .pipe(
        z
          .array(z.string().min(1))
          .min(1, 'Give at least one consignment id')
          .max(MAX_LABEL_ORDERS, `At most ${MAX_LABEL_ORDERS} orders at a time`),
      ),
  })
  .strict();

export type LabelsQuery = z.infer<typeof labelsQuerySchema>;
