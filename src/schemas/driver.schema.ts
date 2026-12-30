import { z } from 'zod';

// driverSessionSchema is gone with the password-free sign-in it validated.
// Drivers now authenticate against Supabase like everyone else.

const pingSchema = z
  .object({
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
    /** Metres of uncertainty from the device, when it reports one. */
    accuracyM: z.coerce.number().min(0).max(100_000).optional(),
    speedMps: z.coerce.number().min(0).max(200).optional(),
    headingDeg: z.coerce.number().min(0).max(360).optional(),
    consignmentId: z.string().min(1).optional(),
    /** The device's own timestamp, so a buffered ping keeps its real time. */
    recordedAt: z.coerce.date().optional(),
  })
  .strict();

/** Where the phone was at one moment, for a step or a proof that it may send later. */
export const fixSchema = pingSchema
  .pick({ lat: true, lng: true, accuracyM: true, recordedAt: true })
  .required({ recordedAt: true });

/**
 * A batch, not a single point. A courier's phone loses signal constantly, so the
 * app buffers pings offline and flushes them when it reconnects in one request
 * rather than one per point. Every ping is still validated, but only the newest
 * becomes the driver's live position — no movement history is stored.
 */
export const recordLocationsSchema = z
  .object({ pings: z.array(pingSchema).min(1).max(200) })
  .strict();

/**
 * A driver's own work list.
 *
 * `scope` splits the list along the line that actually matters — whether the
 * slice is bounded. A driver's live run is a handful of jobs and is fetched
 * whole; their delivered history grows for as long as they work here, so it is
 * the only part that is ever paged.
 *
 * `includeDelivered` is kept for the older clients that still send it, and is
 * read only when `scope` is absent. The two never combine: `scope` is the newer,
 * more precise question, so it wins outright rather than being intersected with
 * a flag that means something slightly different.
 *
 * `page`/`pageSize` are optional everywhere. Omit them and the response is
 * exactly what it has always been — a bare `{ data }` with no envelope — so
 * adding paging here breaks nothing that already works.
 */
export const myConsignmentsQuerySchema = z
  .object({
    includeDelivered: z.enum(['true', 'false']).default('false'),
    scope: z.enum(['live', 'delivered']).optional(),
    page: z.coerce.number().int().positive().optional(),
    // Capped: this is a phone on a mobile uplink, and an unbounded pageSize
    // would hand back the very thing paging exists to avoid.
    pageSize: z.coerce.number().int().positive().max(100).optional(),
  })
  .strict();

/**
 * GET /api/drivers/locations/latest
 *
 * `withinMinutes` has NO default on purpose. The real default lives in
 * POSITION_LIVE_SECONDS and is measured in seconds, because the phone now reports
 * every few seconds whether it is moving or not — a minute-scale default here would
 * silently override it and put stale pins back on the map.
 */
export const latestLocationsQuerySchema = z
  .object({
    withinMinutes: z.coerce.number().int().min(1).max(1440).optional(),
    /** Set to 'false' to see everyone reporting, clocked on or not. */
    onShiftOnly: z.enum(['true', 'false']).default('true'),
  })
  .strict();

export type RecordLocationsInput = z.infer<typeof recordLocationsSchema>;
export type LatestLocationsQuery = z.infer<typeof latestLocationsQuerySchema>;

/* -------------------------------------------------------------- roster writes
 * The Drivers tab owns the roster row now. Account creation stays in
 * `user.schema.ts` — a login is a different thing from a courier.
 */
const driverName = z.string().trim().min(1, 'Name is required').max(120);
const driverCode = z.string().trim().min(1).max(20);

export const createDriverSchema = z
  .object({
    name: driverName,
    /** Unique across the roster; a duplicate is a 409 from the database. */
    code: driverCode.optional(),
    mobile: z.string().trim().max(40).optional(),
    email: z.string().trim().max(160).optional(),
  })
  .strict();

export const updateDriverSchema = z
  .object({
    name: driverName.optional(),
    /** Blank means "none": '' would be a value, and only one driver could have it. */
    code: z
      .string()
      .trim()
      .max(20)
      .transform((v) => v || null)
      .nullable()
      .optional(),
    mobile: z.string().trim().max(40).nullable().optional(),
    email: z.string().trim().max(160).nullable().optional(),
    /** Our own driver: their phone app shows the vehicle inspection form. */
    inHouse: z.boolean().optional(),
    /** Deactivating also clocks them off and stamps the shift's end. */
    active: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

export const driverIdParamSchema = z.object({ id: z.string().min(1) }).strict();

export const driverDocKindParamSchema = z
  .object({ id: z.string().min(1), kind: z.enum(['photo', 'id-card']) })
  .strict();

export type CreateDriverInput = z.infer<typeof createDriverSchema>;
export type UpdateDriverInput = z.infer<typeof updateDriverSchema>;
