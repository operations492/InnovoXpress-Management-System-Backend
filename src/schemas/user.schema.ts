import { z } from 'zod';
import { UserRole } from '@prisma/client';

/**
 * Every object is `.strict()`, matching the rest of the API: an unknown key is
 * a 400 rather than a silent drop.
 */

const trimmed = (max: number) => z.string().trim().max(max);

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
    code: trimmed(20).min(1, 'Driver code is required'),
    mobile: trimmed(40).min(1, 'Mobile is required'),
    email: loginEmail,
    password,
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
export type SetDriverPasswordInput = z.infer<typeof setDriverPasswordSchema>;
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
export type UsersQuery = z.infer<typeof usersQuerySchema>;
