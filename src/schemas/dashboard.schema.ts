import { z } from 'zod';

/** The grid the console draws. A card outside it could never be reached again. */
const COLUMNS = 12;

const widgetSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/, 'Unknown card'),
    x: z.number().int().min(0).max(COLUMNS - 1),
    y: z.number().int().min(0).max(500),
    w: z.number().int().min(1).max(COLUMNS),
    h: z.number().int().min(1).max(20),
  })
  .strict()
  .refine((c) => c.x + c.w <= COLUMNS, { message: 'A card must fit in the grid', path: ['w'] });

/** PUT /api/dashboard/layout — `null` goes back to the default layout. */
export const saveLayoutSchema = z
  .object({
    widgets: z
      .array(widgetSchema)
      .max(30)
      .refine((cards) => new Set(cards.map((c) => c.id)).size === cards.length, 'A card can be added once')
      .nullable(),
  })
  .strict();

export type SaveLayoutInput = z.infer<typeof saveLayoutSchema>;
export type LayoutWidget = z.infer<typeof widgetSchema>;
