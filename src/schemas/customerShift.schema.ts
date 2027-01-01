import { z } from 'zod';
import { fixSchema } from './driver.schema.js';

const id = z.string().min(1);
const reason = z.string().trim().min(3, 'Say why, in a few words').max(500);
const words = z.string().trim().max(500).optional();
const breakSeconds = z.number().int().min(0).max(24 * 60 * 60).optional();
/** The state the operator was looking at. A change typed about an older one is refused. */
const version = z.number().int().min(0).optional();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-10-19');

export const shiftParamSchema = z.object({ id }).strict();

// ------------------------------------------------------------- by operators

export const askShiftSchema = z
  .object({
    clientId: id,
    driverId: id,
    plannedStartAt: z.coerce.date().optional(),
    note: words,
  })
  .strict();
export type AskShiftInput = z.infer<typeof askShiftSchema>;

/** A shift that never went through the phone. Without an end it is running now. */
export const addShiftSchema = z
  .object({
    clientId: id,
    driverId: id,
    startedAt: z.coerce.date(),
    endedAt: z.coerce.date().optional(),
    breakSeconds,
    reason,
  })
  .strict();
export type AddShiftInput = z.infer<typeof addShiftSchema>;

export const withReasonSchema = z.object({ reason }).strict();
export const maybeReasonSchema = z.object({ reason: words }).strict();

/** `at` left out means now. */
export const startShiftSchema = z.object({ at: z.coerce.date().optional(), reason }).strict();
export const endShiftSchema = z
  .object({ at: z.coerce.date().optional(), breakSeconds, reason, version })
  .strict();
export type EndShiftInput = z.infer<typeof endShiftSchema>;

export const correctShiftSchema = z
  .object({
    startedAt: z.coerce.date().optional(),
    endedAt: z.coerce.date().optional(),
    breakSeconds,
    reason,
    version,
  })
  .strict();
export type CorrectShiftInput = z.infer<typeof correctShiftSchema>;

export const resolveIssueSchema = z.object({ resolution: words, version }).strict();
export type ResolveIssueInput = z.infer<typeof resolveIssueSchema>;

export const shiftHistoryQuerySchema = z
  .object({
    state: z.enum(['ended', 'closed']).optional(),
    billed: z.enum(['yes', 'no']).optional(),
    clientId: id.optional(),
    driverId: id.optional(),
    from: day.optional(),
    to: day.optional(),
    q: z.string().trim().max(100).optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type ShiftHistoryQuery = z.infer<typeof shiftHistoryQuerySchema>;

// --------------------------------------------------------- by the driver app

export const requestShiftSchema = z.object({ clientId: id, note: words }).strict();

/** When it was tapped and where, so a tap made without signal still counts from then. */
export const shiftTapSchema = z
  .object({ occurredAt: z.coerce.date().optional(), fix: fixSchema.optional() })
  .strict();
export type ShiftTapInput = z.infer<typeof shiftTapSchema>;

export const reportShiftSchema = z
  .object({ text: z.string().trim().min(3, 'Write what is wrong').max(1000) })
  .strict();
