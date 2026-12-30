import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { MAX_DRIVER_IMPORT_ROWS } from '../constants/drivers.js';

/**
 * Every object is `.strict()`, matching the rest of the API: an unknown key is
 * a 400 rather than a silent drop.
 */

const trimmed = (max: number) => z.string().trim().max(max);

/** Text that may be left out: blank and null mean "none". */
const optionalText = (max: number) =>
  trimmed(max)
    .nullish()
    .transform((v) => v || undefined);

/**
 * Supabase enforces a minimum of 6, but these accounts are handed out by the
 * office and typed once into a phone, so 8 is a cheap improvement. Never trimmed:
 * the app sends what the driver types, spaces included.
 */
const password = z
  .string({ error: 'Password is required' })
  .min(8, 'Password must be at least 8 characters')
  .max(72, 'Password must be at most 72 characters');

/**
 * A driver's sign-in email, typed by an operator. Cleaned up before the format
 * check, and lowercased because Supabase stores it that way.
 */
const loginEmail = z
  .string({ error: 'Email is required' })
  .trim()
  .toLowerCase()
  .pipe(z.email('Enter a valid email').max(160));

/**
 * A staff account (admin or operator). Drivers are not created here: a driver
 * and their app login are made together on the Drivers page
 * (POST /api/users/drivers), so there is no way left to end up with a courier
 * who cannot sign in.
 */
export const createUserSchema = z
  .object({
    email: z.email().max(160),
    password,
    name: trimmed(120).min(1, 'Name is required'),
    role: z.enum(UserRole),
  })
  .strict()
  .refine((v) => v.role !== 'driver', {
    path: ['role'],
    message: 'Drivers are added on the Drivers page, which creates their login too',
  });

/** A driver and their app login in one step, with the email and password typed by an operator. */
export const createDriverAccountSchema = z
  .object({
    name: trimmed(120).min(1, 'Name is required'),
    /** The External ID. */
    code: optionalText(20),
    mobile: trimmed(40).min(1, 'Mobile is required'),
    email: loginEmail,
    password,
    inHouse: z.boolean().optional(),
  })
  .strict();

/**
 * Drivers from a spreadsheet. The rows are `unknown` on purpose: each is checked on
 * its own with one of the two schemas below, so a bad one never refuses the others.
 */
export const importDriversSchema = z
  .object({
    rows: z
      .array(z.unknown())
      .min(1, 'Add at least one row')
      .max(MAX_DRIVER_IMPORT_ROWS, `At most ${MAX_DRIVER_IMPORT_ROWS} rows at a time`),
  })
  .strict();

/** A new driver. Without a password the login gets DEFAULT_DRIVER_PASSWORD. */
export const importNewDriverSchema = z
  .object({
    name: trimmed(120).min(1, 'Name is required'),
    email: loginEmail,
    mobile: optionalText(40),
    code: optionalText(20),
    password: password.optional(),
    inHouse: z.boolean().optional(),
  })
  .strict();

/**
 * A driver who is there already: what is blank or absent stays as it is. No email and
 * no password, so a spreadsheet can never change how somebody signs in.
 */
export const importDriverUpdateSchema = z
  .object({
    updateId: z.string().min(1),
    name: optionalText(120),
    mobile: optionalText(40),
    code: optionalText(20),
    inHouse: z.boolean().optional(),
  })
  .strict();

/** `email` only creates a missing login; it never changes the address of an existing one. */
export const setDriverPasswordSchema = z
  .object({ password, email: loginEmail.optional() })
  .strict();

export const updateUserSchema = z
  .object({
    email: z.email().max(160).optional(),
    password: password.optional(),
    name: trimmed(120).min(1).optional(),
    role: z.enum(UserRole).optional(),
    active: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

export const usersQuerySchema = z
  .object({
    role: z.enum(UserRole).optional(),
    q: trimmed(120).optional(),
    includeInactive: z.enum(['true', 'false']).default('false'),
  })
  .strict();

export const userIdParamSchema = z.object({ id: z.string().min(1) }).strict();

/** The driver's own clock-in switch. */
export const shiftSchema = z.object({ onShift: z.boolean() }).strict();

export type CreateUserInput = z.infer<typeof createUserSchema>;
export type CreateDriverAccountInput = z.infer<typeof createDriverAccountSchema>;
export type ImportDriversInput = z.infer<typeof importDriversSchema>;
export type ImportNewDriverInput = z.infer<typeof importNewDriverSchema>;
export type ImportDriverUpdateInput = z.infer<typeof importDriverUpdateSchema>;
export type SetDriverPasswordInput = z.infer<typeof setDriverPasswordSchema>;
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
export type UsersQuery = z.infer<typeof usersQuerySchema>;
