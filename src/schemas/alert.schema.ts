import { z } from 'zod';

export const alertIdParamSchema = z.object({ id: z.string().min(1) }).strict();

export const alertConsignmentParamSchema = z.object({ id: z.string().min(1) }).strict();

export const snoozeAlertSchema = z
  .object({ minutes: z.union([z.literal(15), z.literal(30), z.literal(60)]) })
  .strict();

/** Dismissing closes an alert without the problem being fixed, so a reason is required. */
export const dismissAlertSchema = z
  .object({ reason: z.string().trim().min(3, 'Give a short reason (at least 3 characters).').max(500) })
  .strict();

export type SnoozeAlertInput = z.infer<typeof snoozeAlertSchema>;
export type DismissAlertInput = z.infer<typeof dismissAlertSchema>;
