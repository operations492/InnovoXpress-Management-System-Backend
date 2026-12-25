import { z } from 'zod';
import { PodLeg } from '@prisma/client';
import { SCAN_METHODS } from '../utils/scanMatch.js';
import { MAX_ROUTE_BATCH } from './bulkAssign.schema.js';
import { fixSchema } from './driver.schema.js';

/** `pickup` / `delivery` in the URL, uppercased to the enum. */
export const podLegParamSchema = z
  .object({
    id: z.string().min(1),
    leg: z
      .enum(['pickup', 'delivery'])
      .transform((v) => (v === 'pickup' ? PodLeg.PICKUP : PodLeg.DELIVERY)),
  })
  .strict();

/** A list or an object inside a multipart request, where every field is a string. */
const jsonField = <T extends z.ZodType>(schema: T) =>
  z.preprocess((raw) => {
    if (typeof raw !== 'string') return raw;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw; // fails the schema itself, with a field error
    }
  }, schema);

/**
 * Everything in a multipart request arrives as a string, so any non-string field
 * has to be coerced rather than declared.
 */
export const podBodySchema = z
  .object({
    capturedByDriverId: z.string().min(1).optional(),
    /// The person who signed. Trimmed and bounded like every other free text
    /// here; optional on the wire so an older client keeps working, and so a
    /// handover genuinely nobody named is still recordable.
    signedByName: z.string().trim().min(1).max(120).optional(),
    /// Pieces counted at this stop. Bounded but not checked against the order:
    /// see the schema comment on `ProofOfDelivery.itemCount` for why a mismatch
    /// is data worth keeping rather than a 400.
    itemCount: z.coerce.number().int().min(1, 'At least one item must be counted').max(9999).optional(),
    note: z.string().trim().max(500).optional(),
    /// The barcode the driver scanned (or typed) to prove this is the parcel.
    /// Optional, so every app build that predates scanning keeps working.
    scanCode: z.string().trim().min(1).max(200).optional(),
    /// How `scanCode` was read. Meaningless without the code itself.
    scanMethod: z.enum(SCAN_METHODS).optional(),
    /// When and where the parcel changed hands, for a proof the phone sends once it
    /// has signal. Absent on every app before 1.2.0: the proof is then from now.
    occurredAt: z.coerce.date().optional(),
    fix: jsonField(fixSchema).optional(),
  })
  .strict()
  .refine((v) => v.scanMethod === undefined || v.scanCode !== undefined, {
    message: 'A scan method needs the scanned code',
    path: ['scanMethod'],
  });

/** One order inside a batch pickup: its own count, its own scan, its own note. */
const batchOrderSchema = z
  .object({
    consignmentId: z.string().min(1),
    itemCount: podBodySchema.shape.itemCount,
    scanCode: z.string().trim().min(1).max(200),
    scanMethod: z.enum(SCAN_METHODS),
    note: podBodySchema.shape.note,
  })
  .strict();

/**
 * Multipart text fields for `POST /api/consignments/pickup-batch`: one shipper
 * name, note, moment and place for the whole handover, and `orders` as a JSON
 * string, parsed here into the per-order list.
 */
export const pickupBatchSchema = z
  .object({
    signedByName: podBodySchema.shape.signedByName,
    note: podBodySchema.shape.note,
    occurredAt: podBodySchema.shape.occurredAt,
    fix: podBodySchema.shape.fix,
    orders: jsonField(
      z
        .array(batchOrderSchema)
        .min(1, 'Add at least one order')
        .max(MAX_ROUTE_BATCH, `At most ${MAX_ROUTE_BATCH} orders at a time`)
        .refine((orders) => new Set(orders.map((o) => o.consignmentId)).size === orders.length, {
          message: 'Each order may appear only once',
        }),
    ),
  })
  .strict();

export type PodLegParams = z.infer<typeof podLegParamSchema>;
export type PodBody = z.infer<typeof podBodySchema>;
export type PickupBatchBody = z.infer<typeof pickupBatchSchema>;
export type PickupBatchOrder = PickupBatchBody['orders'][number];
