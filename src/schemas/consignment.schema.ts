import { z } from 'zod';
import { Priority, TaskType } from '@prisma/client';
import { MAX_BULK_ASSIGN, MAX_ROUTE_BATCH } from './bulkAssign.schema.js';
import { fixSchema } from './driver.schema.js';

/**
 * Every object here is `.strict()`: unknown keys are a 400, not a silent drop.
 * That is deliberate — `orderNo` and `status` are server-owned, and the previous
 * implementation accepted both and then ignored them, so a client could PUT a
 * status change, receive 200, and have nothing happen.
 */

/**
 * A NUL is the one character Postgres refuses, and an old system's export can hold one.
 * Refused here it is that row's fault only: an import looks all its rows up in one query.
 */
const trimmed = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((text) => !text.includes('\0'), {
      message: 'Has a hidden character that cannot be saved. Clear it and type it again',
    });

/**
 * Address text is deliberately unvalidated beyond a length bound.
 *
 * City, province and postal code are filled by the console's address picker from
 * the geocoder, and an operator who edits them afterwards is taken at their word
 * — they are standing in front of the customer and the geocoder is not. There is
 * no province enum and no Canada Post pattern here, and no CHECK behind it
 * either; the coordinate is the field the system actually routes on.
 */

/**
 * Coordinates captured when the operator picks an address suggestion or drags
 * the map pin. Optional here even though the console insists on them, because
 * Postman and the seed also write through this schema.
 */
const lat = z.coerce.number().min(-90).max(90).optional();
const lng = z.coerce.number().min(-180).max(180).optional();

const senderSchema = z
  .object({
    name: trimmed(120).min(1, 'Sender name is required'),
    phone: trimmed(40).optional(),
    email: z.email().max(160).optional(),
    line1: trimmed(200).min(1, 'Sender address is required'),
    city: trimmed(80).min(1, 'Sender city is required'),
    province: trimmed(80).optional(),
    postcode: trimmed(20).optional(),
    instructions: trimmed(500).optional(),
    lat,
    lng,
  })
  .strict();

const receiverSchema = z
  .object({
    name: trimmed(120).min(1, 'Receiver name is required'),
    phone: trimmed(40).optional(),
    email: z.email().max(160).optional(),
    line1: trimmed(200).min(1, 'Receiver address is required'),
    city: trimmed(80).min(1, 'Receiver city is required'),
    province: trimmed(80).optional(),
    postcode: trimmed(20).optional(),
    notes: trimmed(500).optional(),
    lat,
    lng,
  })
  .strict();

export const itemSchema = z
  .object({
    /** Present = update this existing row; absent = create a new one. */
    id: z.string().min(1).optional(),
    /** The client's line reference — the "Reference" column. */
    barcode: trimmed(80).optional(),
    description: trimmed(300).min(1, 'Item description is required'),
    qty: z.coerce.number().int().min(1, 'Quantity must be at least 1').default(1),
    /** Weight of the whole line in pounds, as typed. Not per unit. */
    weightLb: z.coerce.number().min(0).max(100_000).optional(),
    /** Outer dimensions in inches. Cubic is derived from these, never sent. */
    lengthIn: z.coerce.number().positive().max(10_000).optional(),
    widthIn: z.coerce.number().positive().max(10_000).optional(),
    heightIn: z.coerce.number().positive().max(10_000).optional(),
  })
  .strict();

export const createConsignmentSchema = z
  .object({
    /**
     * Required. Every order belongs to a real customer (a clients row) —
     * there is no walk-in and no free-text customer. A customer who is not on
     * file yet is added first with POST /api/clients/quick. Validated to exist
     * and be active.
     */
    clientId: z.string({ error: 'Pick a customer, or add a new one' }).min(1, 'Pick a customer, or add a new one'),
    clientReference: trimmed(64).optional(),
    /** A row in service_levels. Validated to exist and be active. */
    serviceLevelId: z.string().min(1).optional(),
    /**
     * What is being carried, for pricing. Optional because matching is loose
     * and plenty of orders are logged before anyone classifies the freight.
     */
    freightItemId: z.string().min(1).optional(),
    /**
     * Accessorials this job needed — ids only, never amounts. The price is
     * whatever the customer's rate card says when the job is invoiced, so a
     * renegotiated rate is picked up without rewriting any order.
     *
     * The whole set travels together: the form shows a tick-list and saves it
     * whole, so an absent array means "none", not "leave it alone".
     */
    additionalServiceIds: z.array(z.string().min(1)).max(50).optional(),

    taskType: z.enum(TaskType).default(TaskType.DELIVERY),
    priority: z.enum(Priority).default(Priority.NORMAL),

    sender: senderSchema,
    receiver: receiverSchema,

    /*
     * All four are REQUIRED. The columns are NOT NULL and the console's pickers
     * cannot be cleared, so a request arriving without them is a client that is
     * out of date — better a 400 naming the field than a Postgres 500.
     */
    pickupAfter: z.coerce.date(),
    pickupBefore: z.coerce.date(),
    deliverAfter: z.coerce.date(),
    deliverBefore: z.coerce.date(),

    generalNote: trimmed(2000).optional(),

    items: z.array(itemSchema).min(1, 'At least one item is required'),
  })
  .strict()
  /*
   * The same three rules the database enforces, checked here first so the caller
   * gets a 400 pointing at a field instead of a constraint-violation 500.
   */
  .refine((v) => v.pickupBefore >= v.pickupAfter, {
    message: 'Pickup window cannot close before it opens',
    path: ['pickupBefore'],
  })
  .refine((v) => v.deliverBefore >= v.deliverAfter, {
    message: 'Delivery window cannot close before it opens',
    path: ['deliverBefore'],
  })
  .refine((v) => v.deliverBefore >= v.pickupAfter, {
    message: 'Delivery deadline cannot fall before collection may start',
    path: ['deliverBefore'],
  });

export const updateConsignmentSchema = z
  .object({
    /**
     * Optional: absent leaves the customer as it is; present moves the order
     * to that customer, which must exist and be active. Never null — every
     * order belongs to a customer.
     */
    clientId: z.string().min(1, 'Pick a customer, or add a new one').optional(),
    clientReference: trimmed(64).nullable().optional(),
    /** Optional; null clears it. */
    serviceLevelId: z.string().min(1).nullable().optional(),
    /** Null clears it; absent leaves it alone. */
    freightItemId: z.string().min(1).nullable().optional(),
    /** Replaces the whole set. An empty array removes every charge. */
    additionalServiceIds: z.array(z.string().min(1)).max(50).optional(),
    taskType: z.enum(TaskType).optional(),
    priority: z.enum(Priority).optional(),
    sender: senderSchema.optional(),
    receiver: receiverSchema.optional(),
    /*
     * Optional but NOT nullable: a partial edit may leave a window alone, but it
     * can never blank one — the columns are NOT NULL.
     */
    pickupAfter: z.coerce.date().optional(),
    pickupBefore: z.coerce.date().optional(),
    deliverAfter: z.coerce.date().optional(),
    deliverBefore: z.coerce.date().optional(),
    generalNote: trimmed(2000).nullable().optional(),
    /** Omit to leave items untouched; supply to replace the set by id. */
    items: z.array(itemSchema).min(1).optional(),
    /**
     * Why an order that has already started is being changed. Optional here
     * because only the service knows the order's status: it demands one from
     * EN_ROUTE_TO_PICKUP on, and ignores it before that.
     */
    editReason: trimmed(500).min(3, 'Say why this order is being changed').optional(),
  })
  .strict();

export const consignmentIdParamSchema = z
  .object({ id: z.string().min(1) })
  .strict();

/**
 * The only statuses a plain status change may target.
 *
 * PICKED_UP and DELIVERED are absent on purpose — they are reachable only by
 * uploading proof of delivery. ASSIGNED and UNASSIGNED are absent too, since
 * those belong to the assignment endpoints. Enforcing it here means a request
 * for DELIVERED is rejected by the validator and never reaches a service, so
 * the rule cannot be lost in a later refactor of the service layer.
 */
export const changeStatusSchema = z
  .object({
    status: z.enum([
      'EN_ROUTE_TO_PICKUP',
      'AT_PICKUP',
      'EN_ROUTE_TO_DELIVERY',
      'AT_DELIVERY',
    ]),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export type ChangeStatusInput = z.infer<typeof changeStatusSchema>;

export type CreateConsignmentInput = z.infer<typeof createConsignmentSchema>;
export type UpdateConsignmentInput = z.infer<typeof updateConsignmentSchema>;
export type ItemInput = z.infer<typeof itemSchema>;

/**
 * Two pins for the order form's billable-distance preview. The same ranges as
 * an address's coordinates, but required and NOT coerced: a coerced null or ''
 * would become 0 and spend a paid lookup on (0, 0). The form only asks once
 * both ends are pinned, so anything else is refused.
 */
const pin = z
  .object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  })
  .strict()
  .refine((p) => p.lat !== 0 || p.lng !== 0, { message: 'Pin is not set' });

export const distancePreviewSchema = z.object({ from: pin, to: pin }).strict();

export type DistancePreviewInput = z.infer<typeof distancePreviewSchema>;

/**
 * Bulk unassign: the same bound as bulk assign, for the same reason, and no
 * driver id, because each order already says whose it was.
 */
export const bulkUnassignSchema = z
  .object({
    consignmentIds: z
      .array(z.string().min(1))
      .min(1, 'Select at least one order')
      .max(MAX_BULK_ASSIGN, `At most ${MAX_BULK_ASSIGN} orders at a time`),
  })
  .strict();

export type BulkUnassignInput = z.infer<typeof bulkUnassignSchema>;

/**
 * Bulk status change — one manual step for many orders at once (a route run:
 * "Start route", "Arrived at pickup", "Start deliveries"). The SAME status enum
 * and note rule as `changeStatusSchema`, taken from its shape so the two can never
 * drift: PICKED_UP and DELIVERED stay unreachable here too.
 *
 * `occurredAt` and `fix` say when and where the driver tapped, for a step the phone
 * sends once it has signal. Absent on every app before 1.2.0: the step is then taken now.
 */
export const statusBulkSchema = z
  .object({
    consignmentIds: z
      .array(z.string().min(1))
      .min(1, 'Select at least one order')
      .max(MAX_ROUTE_BATCH, `At most ${MAX_ROUTE_BATCH} orders at a time`),
    status: changeStatusSchema.shape.status,
    note: changeStatusSchema.shape.note,
    occurredAt: z.coerce.date().optional(),
    fix: fixSchema.optional(),
  })
  .strict();

export type StatusBulkInput = z.infer<typeof statusBulkSchema>;

/**
 * Bulk import — many new orders in one request (a spreadsheet pasted or
 * uploaded in the console). Each row is deliberately `unknown` here: the
 * service validates rows one by one against `createConsignmentSchema`, so one
 * bad row is reported against its index instead of 400-ing the whole batch.
 * 200 rows keeps the request well inside the 1 MB JSON body limit; it bounds one
 * request, not one file, which the console sends in parts.
 */
export const MAX_IMPORT_ROWS = 200;

export const importConsignmentsSchema = z
  .object({
    rows: z
      .array(z.unknown())
      .min(1, 'Add at least one row')
      .max(MAX_IMPORT_ROWS, `At most ${MAX_IMPORT_ROWS} rows at a time`),
    /**
     * One random id per row, in the order of `rows`, kept by the console for every
     * retry: a row whose key already made an order is answered with that order.
     * Optional, because a console opened before this existed sends none.
     */
    keys: z.array(z.string().trim().min(8).max(100)).optional(),
  })
  .strict()
  .refine((v) => !v.keys || (v.keys.length === v.rows.length && new Set(v.keys).size === v.keys.length), {
    message: 'Send one different key per row',
    path: ['keys'],
  });

export type ImportConsignmentsInput = z.infer<typeof importConsignmentsSchema>;

/**
 * Delivery pins the console found after the orders were created. Province and
 * postcode come from the same lookup and fill only what the sheet left empty: the
 * postcode decides the price zone.
 */
export const pinsBulkSchema = z
  .object({
    pins: z
      .array(
        z
          .object({
            id: z.string().min(1),
            pin,
            province: trimmed(80).optional(),
            postcode: trimmed(20).optional(),
          })
          .strict(),
      )
      .min(1, 'Send at least one pin')
      .max(MAX_IMPORT_ROWS, `At most ${MAX_IMPORT_ROWS} pins at a time`),
  })
  .strict();

export type PinsBulkInput = z.infer<typeof pinsBulkSchema>;
