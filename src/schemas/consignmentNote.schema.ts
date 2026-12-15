import { z } from 'zod';

/*
 * Ops Log — internal notes on a consignment. Operators and admins only; a
 * driver never reaches these routes. Every body is .strict(): an unknown key is
 * a 400. The note itself is append-only — there is no edit body on purpose.
 */

export const NOTE_KINDS = ['NOTE', 'CUSTOMER', 'EXCEPTION', 'CANCELLATION'] as const;
export const CONTACT_CHANNELS = ['PHONE', 'EMAIL', 'PORTAL', 'IN_PERSON', 'OTHER'] as const;
export const NOTE_FILTERS = ['all', 'open', 'cancellation', 'exception'] as const;

export type NoteKind = (typeof NOTE_KINDS)[number];
export type ContactChannel = (typeof CONTACT_CHANNELS)[number];
export type NotesFilter = (typeof NOTE_FILTERS)[number];

export const NOTE_BODY_MAX = 2000;
export const CONTACT_NAME_MAX = 120;
export const REASON_MIN = 3;
export const REASON_MAX = 500;

const id = z.string().min(1);

/** A close-out reason: trimmed, 3–500 characters. */
const reason = z
  .string()
  .trim()
  .min(REASON_MIN, `Give at least ${REASON_MIN} characters`)
  .max(REASON_MAX);

/* ----------------------------------------------------------------- params */

export const noteOrderParamSchema = z.object({ id }).strict();
export const noteParamSchema = z.object({ id, noteId: id }).strict();

/* ------------------------------------------------------------------ query */

export const listNotesQuerySchema = z
  .object({ filter: z.enum(NOTE_FILTERS).default('all') })
  .strict();

/* ----------------------------------------------------------------- bodies */

export const createNoteSchema = z
  .object({
    kind: z.enum(NOTE_KINDS).default('NOTE'),
    body: z.string().trim().min(1, 'Write something first').max(NOTE_BODY_MAX),
    contactName: z.string().trim().min(1).max(CONTACT_NAME_MAX).nullish(),
    contactChannel: z.enum(CONTACT_CHANNELS).nullish(),
    needsAction: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    // A cancellation is only worth recording if we know who asked and how.
    if (v.kind !== 'CANCELLATION') return;
    if (!v.contactName) {
      ctx.addIssue({
        code: 'custom',
        path: ['contactName'],
        message: 'Who asked to cancel is required',
      });
    }
    if (!v.contactChannel) {
      ctx.addIssue({
        code: 'custom',
        path: ['contactChannel'],
        message: 'How the cancellation came in is required',
      });
    }
  });

export const resolveNoteSchema = z.object({ resolution: reason }).strict();
export const withdrawNoteSchema = z.object({ reason }).strict();
export const retractNoteSchema = z.object({ reason }).strict();

export type CreateNoteInput = z.infer<typeof createNoteSchema>;
export type ResolveNoteInput = z.infer<typeof resolveNoteSchema>;
export type WithdrawNoteInput = z.infer<typeof withdrawNoteSchema>;
export type RetractNoteInput = z.infer<typeof retractNoteSchema>;
export type ListNotesQuery = z.infer<typeof listNotesQuerySchema>;
