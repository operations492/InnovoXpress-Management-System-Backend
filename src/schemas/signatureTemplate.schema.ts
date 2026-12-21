import { z } from 'zod';
import { KIND_SLUGS } from './orderDoc.schema.js';

/**
 * Per-client signature templates: where on a client's release letter / bill of
 * lading the signature, printed name, date and time go, so a signed copy can be
 * stamped in place instead of on an appended page.
 *
 * Coordinates are FRACTIONS of the page measured from the TOP-LEFT, page is
 * 0-based — the same shape as `SignatureField` in `orderDocs.stamp.ts`, which is
 * the one definition of the type. A small tolerance on the right/bottom edge
 * absorbs float rounding from the console's drag handles.
 */

const EDGE_TOLERANCE = 1.001;

export const signatureFieldSchema = z
  .object({
    leg: z.enum(['PICKUP', 'DELIVERY']),
    field: z.enum(['SIGNATURE', 'NAME', 'DATE', 'TIME']),
    page: z.number().int().min(0).max(199),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    w: z.number().min(0.005).max(1),
    h: z.number().min(0.005).max(1),
  })
  .strict()
  .refine((f) => f.x + f.w <= EDGE_TOLERANCE, {
    message: 'The box runs off the right edge of the page',
    path: ['w'],
  })
  .refine((f) => f.y + f.h <= EDGE_TOLERANCE, {
    message: 'The box runs off the bottom edge of the page',
    path: ['h'],
  });

export const signatureFieldsSchema = z.array(signatureFieldSchema).max(24);

export const templateClientParamSchema = z.object({ clientId: z.string().min(1) }).strict();

export const templateKindParamSchema = z
  .object({
    clientId: z.string().min(1),
    kind: z.enum(Object.keys(KIND_SLUGS) as [string, ...string[]]),
  })
  .strict();

export const putTemplateSchema = z
  .object({
    fields: signatureFieldsSchema,
    sampleFromDocumentId: z.string().min(1).optional(),
  })
  .strict();

export type PutTemplateInput = z.infer<typeof putTemplateSchema>;
