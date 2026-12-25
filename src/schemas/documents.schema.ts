import { z } from 'zod';

/**
 * Most orders one `ids=` list may print. It keeps the web address to a few KB, which
 * browsers and proxies cut off when it grows. A whole route is asked for by its own id
 * instead, and has no limit.
 */
export const MAX_LABEL_ORDERS = 95;

/**
 * `GET /api/consignments/labels.pdf`, with one of two:
 *
 * - `routeId=r` — every order of a planned route, in its visiting order.
 * - `ids=a,b,c` — one comma-separated list, because the console opens the PDF in a tab
 *   and a repeated `ids=` param would arrive as an array on some paths and a string on
 *   others. Blank segments (a trailing comma) are dropped and repeats collapse to their
 *   first occurrence, so the order given is the order printed. Zero ids, or more than the
 *   cap, is a 400.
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
      )
      .optional(),
    routeId: z.string().trim().min(1, 'Give a route id').max(64).optional(),
  })
  .strict()
  // Reported under a field, because `validate` answers with the field errors only.
  .refine((q) => (q.ids === undefined) !== (q.routeId === undefined), {
    message: 'Give either ids or routeId',
    path: ['ids'],
  });

export type LabelsQuery = z.infer<typeof labelsQuerySchema>;
