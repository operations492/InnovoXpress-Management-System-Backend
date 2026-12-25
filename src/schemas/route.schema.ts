import { z } from 'zod';

/**
 * A pinned place. Both halves are required together — a label with no coordinates
 * is an address someone typed but never placed on the map, and a route cannot be
 * planned around it.
 */
const place = z
  .object({
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
    label: z.string().trim().max(200).optional(),
  })
  .strict();

/** A double click must not create two routes: both send the same key. */
const clientKey = z.string().trim().min(1).max(100);

const TOO_FEW = 'A route needs at least two stops';

/**
 * POST /api/routes/plan — assign and route in one step. With `routeId` the orders are
 * added to that route, without it they become a new one. There is no limit on stops: the
 * planner counts them against a daily budget (`ROUTE_OPTIMIZATION_DAILY_STOPS`).
 */
export const planRouteSchema = z
  .object({
    driverId: z.string().min(1, 'A driver is required'),
    consignmentIds: z.array(z.string().min(1)).min(1, 'Select at least one order'),
    /** Add to this route. Absent = a new route. */
    routeId: z.string().min(1).optional(),
    /** The version of that route the client was looking at; a mismatch is a 409. */
    version: z.coerce.number().int().min(1).optional(),
    /** Orders the operator agreed to take from another driver or another route. */
    moveIds: z.array(z.string().min(1)).default([]),
    /** Where the driver collects everything. An existing route keeps its own. */
    start: place.optional(),
    /** Optional finish. Absent means "end at the last drop". */
    end: place.optional(),
    /** Absent: true for a new route, its own choice for an existing one. */
    meetDeadlines: z.boolean().optional(),
    clientKey,
  })
  .strict()
  .superRefine((v, ctx) => {
    const refuse = (path: keyof typeof v, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });

    if (v.routeId !== undefined) {
      if (v.version === undefined) refuse('version', 'The version of the route is required');
      if (v.start) refuse('start', 'A route keeps the start it was made with');
      if (v.end) refuse('end', 'A route keeps the end it was made with');
      return;
    }
    if (v.version !== undefined) refuse('version', 'A version belongs to an existing route');
    if (!v.start) refuse('start', 'A start location is required');
    if (new Set(v.consignmentIds).size < 2) refuse('consignmentIds', TOO_FEW);
  });

/** DELETE /api/routes/:id — the route goes, and its orders that were not collected with it. */
export const cancelRouteSchema = z
  .object({
    /** A colleague may have added stops: those must not be cancelled unseen. */
    version: z.coerce.number().int().min(1),
    /** `unassign`: back to the queue. `cancel`: the orders are called off as well. */
    orders: z.enum(['unassign', 'cancel']),
    reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500).optional(),
  })
  .strict()
  .refine((v) => v.orders === 'unassign' || v.reason !== undefined, {
    path: ['reason'],
    message: 'Say why these orders are cancelled',
  });

/** POST /api/routes/:id/optimise. No body at all means the route's own choice. */
export const optimiseSchema = z
  .object({ meetDeadlines: z.boolean().optional() })
  .strict()
  .default({});

/** POST /api/routes, from a console tab that was open when routes got numbers. */
export const createRouteSchema = z
  .object({
    driverId: z.string().min(1, 'A driver is required'),
    consignmentIds: z.array(z.string().min(1)).min(2, TOO_FEW),
    /** Where the driver collects everything. Mandatory: a run starts somewhere. */
    start: place,
    /** Optional finish. Absent means "end at the last drop". */
    end: place.optional(),
    clientKey: clientKey.optional(),
  })
  .strict();

/**
 * A reorder is a PERMUTATION, never an edit of membership.
 *
 * Adding or dropping stops here would quietly change what the driver is carrying
 * under the guise of moving a row, so the service rejects any list that is not
 * exactly the current stops rearranged.
 */
export const reorderRouteSchema = z
  .object({
    /** One is enough: a route can be down to its last stop when a proposal is accepted. */
    consignmentIds: z.array(z.string().min(1)).min(1),
    /** The version the client was looking at. Mismatch is a 409, not a silent win. */
    version: z.coerce.number().int().min(1),
    /** Also re-ask Google for the line and timings of the new order. Absent = keep the stored ones. */
    recalculate: z.boolean().optional(),
    /**
     * Sent only when this order is a proposal of the optimiser that was accepted: how it
     * was chosen, kept as the route's choice.
     */
    meetDeadlines: z.boolean().optional(),
  })
  .strict();

/**
 * POST /api/routes/:id/recalculate — the one explicit, billed call to Google for a
 * saved route. Reads never call the engine; this does, on the operator's say-so.
 */
export const recalculateSchema = z
  .object({
    /** The version the client was looking at; a mismatch is a 409, as for a reorder. */
    version: z.number().int().min(1),
  })
  .strict();

export const routeIdParamSchema = z.object({ id: z.string().min(1) }).strict();
export const driverIdParamSchema = z.object({ driverId: z.string().min(1) }).strict();

/** DELETE /api/routes/:id/stops/:consignmentId — one stop off a live plan. */
export const routeStopParamsSchema = z
  .object({ id: z.string().min(1), consignmentId: z.string().min(1) })
  .strict();

/** The version the client was looking at; a mismatch is a 409, as for a reorder. */
export const removeStopQuerySchema = z
  .object({ version: z.coerce.number().int().min(1) })
  .strict();

export type PlanRouteInput = z.infer<typeof planRouteSchema>;
export type CancelRouteInput = z.infer<typeof cancelRouteSchema>;
export type OptimiseInput = z.infer<typeof optimiseSchema>;
export type CreateRouteInput = z.infer<typeof createRouteSchema>;
export type ReorderRouteInput = z.infer<typeof reorderRouteSchema>;
export type RecalculateInput = z.infer<typeof recalculateSchema>;
