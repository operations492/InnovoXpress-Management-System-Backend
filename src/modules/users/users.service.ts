import type { UserRole } from '@prisma/client';
import { supabase } from '../../config/supabase.js';
import { AppError } from '../../utils/httpError.js';
import { forgetProfile } from '../../middleware/auth.js';
import * as repo from './users.repository.js';
import { nextColorIndex } from '../map/map.service.js';
import type {
  CreateDriverAccountInput,
  CreateUserInput,
  SetDriverPasswordInput,
  UpdateUserInput,
  UsersQuery,
} from '../../schemas/user.schema.js';

const EMAIL_TAKEN = 'That email already has an account';

/**
 * User administration.
 *
 * Credentials live in Supabase Auth (`auth.users`, owned by GoTrue); role,
 * active flag and the driver link live in our `users` profile. Every write here
 * touches both, in that order, because the profile's primary key IS the auth
 * user's id.
 *
 * The role is also mirrored into the auth user's `app_metadata` — that is what
 * travels inside the JWT, and what RLS policies will read once Realtime is
 * enabled. `public.users.role` stays the source of truth; this function is the
 * only place that writes both, so they cannot drift.
 */

function toDto(u: Awaited<ReturnType<typeof repo.findById>>) {
  if (!u) return null;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    active: u.active,
    createdAt: u.createdAt,
    driver: u.driver
      ? {
          id: u.driver.id,
          name: u.driver.name,
          code: u.driver.code,
          active: u.driver.active,
          onShift: u.driver.onShift,
        }
      : null,
  };
}

async function syncClaims(userId: string, role: UserRole, driverId: string | null) {
  const { error } = await supabase.auth.admin.updateUserById(userId, {
    app_metadata: { role, driver_id: driverId },
  });
  if (error) throw AppError.badRequest(`Could not update the login: ${error.message}`);
}

/* ------------------------------------------------------------------ */
/* read                                                                */
/* ------------------------------------------------------------------ */

export async function list(query: UsersQuery) {
  const rows = await repo.listUsers({
    role: query.role,
    q: query.q,
    includeInactive: query.includeInactive === 'true',
  });
  return { data: rows.map(toDto) };
}

export async function get(id: string) {
  const user = toDto(await repo.findById(id));
  if (!user) throw AppError.notFound('User not found');
  return user;
}

export async function unlinkedDrivers() {
  return { data: await repo.findUnlinkedDrivers() };
}

/* ------------------------------------------------------------------ */
/* create                                                              */
/* ------------------------------------------------------------------ */

/** A staff account. Drivers are created by createDriverAccount, login included. */
export async function create(input: CreateUserInput) {
  if (await repo.findByEmail(input.email)) throw AppError.conflict(EMAIL_TAKEN);
  const profile = await createLogin({
    email: input.email,
    password: input.password,
    name: input.name,
    role: input.role,
    driverId: null,
  });
  return toDto(profile);
}

/**
 * The Supabase account plus our profile row, or neither. Without the rollback
 * the account would exist in Supabase, sign in, and resolve to no profile — a
 * ghost that fails every request with a confusing 403.
 */
async function createLogin(input: {
  email: string;
  password: string;
  name: string;
  role: UserRole;
  driverId: string | null;
}) {
  const { data, error } = await supabase.auth.admin.createUser({
    email: input.email,
    password: input.password,
    // Nobody ever receives a confirmation mail: these addresses are handed out
    // by the office, and a courier should not need an inbox to start work.
    email_confirm: true,
    app_metadata: { role: input.role, driver_id: input.driverId },
    user_metadata: { name: input.name },
  });
  // Supabase ignores capitals and also knows accounts that have no profile, so
  // it catches what our own lookup by email misses.
  if (error?.code === 'email_exists') throw AppError.conflict(EMAIL_TAKEN);
  if (error || !data.user) {
    throw AppError.badRequest(`Could not create the login: ${error?.message ?? 'unknown error'}`);
  }
  try {
    return await repo.createProfile({
      id: data.user.id,
      email: input.email,
      name: input.name,
      role: input.role,
      driverId: input.driverId,
    });
  } catch (e) {
    await supabase.auth.admin.deleteUser(data.user.id).catch(() => {});
    throw e;
  }
}

/**
 * Add a driver: the roster row and their app login together, with the email and
 * password the operator typed — so a driver who cannot sign in (and so can never
 * clock on or be given work) can no longer be created. The password goes to
 * Supabase only: it is never answered, and no copy is kept here.
 */
export async function createDriverAccount(input: CreateDriverAccountInput) {
  if (await repo.findByEmail(input.email)) throw AppError.conflict(EMAIL_TAKEN);
  // Looked up only for the message: the unique index still settles two at once.
  if (await repo.findDriverByCode(input.code)) {
    throw AppError.conflict('That driver code is already in use');
  }

  // Claim a map colour up front so the read path never has to fall back to
  // hashing the id. The palette is deliberately NOT unique: once all eight slots
  // are taken the least-used one is reused, so a ninth driver is still created.
  const mapColorIndex = await nextColorIndex();
  const driver = await repo.createDriver({
    name: input.name,
    code: input.code,
    mobile: input.mobile,
    email: input.email,
    mapColorIndex,
  });

  try {
    await createLogin({
      email: input.email,
      password: input.password,
      name: input.name,
      role: 'driver',
      driverId: driver.id,
    });
  } catch (e) {
    await repo.deleteDriver(driver.id).catch(() => {});
    throw e;
  }
  return { driverId: driver.id, email: input.email };
}

/**
 * Set a driver's app password. A driver left without a login gets one here, from
 * the email sent along, so this is also the way to repair such a row. Supabase
 * ends the driver's sessions, so once the access token on the phone runs out the
 * app asks them to sign in again.
 */
export async function setDriverPassword(driverId: string, input: SetDriverPasswordInput) {
  const d = await repo.findDriverLogin(driverId);
  if (!d) throw AppError.notFound('Driver not found');

  if (!d.user) {
    if (!input.email) {
      throw AppError.badRequest('This driver has no login yet. Enter an email to create one', {
        email: ['Email is required'],
      });
    }
    if (await repo.findByEmail(input.email)) throw AppError.conflict(EMAIL_TAKEN);
    await createLogin({
      email: input.email,
      password: input.password,
      name: d.name,
      role: 'driver',
      driverId: d.id,
    });
    return { driverId: d.id, email: input.email };
  }

  // A driver promoted to staff keeps the link to their roster row, and operators
  // can reach this: without the check they could take over an admin's account.
  if (d.user.role !== 'driver') {
    throw AppError.forbidden(
      'This is a staff account now. An admin sets its password on the Users page',
    );
  }
  // Someone else may have created the login since this window was opened. Do not
  // set a password on an address the operator is not looking at.
  if (input.email && input.email !== d.user.email.toLowerCase()) {
    throw AppError.conflict(`This driver already signs in with ${d.user.email}`);
  }

  const { error } = await supabase.auth.admin.updateUserById(d.user.id, {
    password: input.password,
  });
  if (error) throw AppError.badRequest(`Could not set the password: ${error.message}`);
  return { driverId: d.id, email: d.user.email };
}

/* ------------------------------------------------------------------ */
/* update                                                              */
/* ------------------------------------------------------------------ */

export async function update(id: string, input: UpdateUserInput, actorId: string) {
  const existing = await repo.findById(id);
  if (!existing) throw AppError.notFound('User not found');

  const demoting = input.role !== undefined && input.role !== existing.role;
  const deactivating = input.active === false && existing.active;

  // Guard 1 — you cannot strip your own powers. An admin who demotes themselves
  // by accident cannot undo it, because undoing it needs admin.
  if (id === actorId && (demoting || deactivating)) {
    throw AppError.badRequest('You cannot change your own role or deactivate yourself');
  }

  // Guard 2 — never leave the system with no way in.
  if (existing.role === 'admin' && (demoting || deactivating)) {
    if ((await repo.countActiveAdmins()) <= 1) {
      throw AppError.badRequest('This is the last active admin — promote someone else first');
    }
  }

  // Guard 3 — any operator may know a driver's password, so it must not go on to
  // open a staff account. Changing it also ends the sessions it started.
  if (existing.role === 'driver' && input.role && input.role !== 'driver' && !input.password) {
    throw AppError.badRequest('Set a new password together with the new role', {
      password: ['Password is required'],
    });
  }

  if (input.email && input.email !== existing.email) {
    if (await repo.findByEmail(input.email)) throw AppError.conflict(EMAIL_TAKEN);
  }

  // Credentials first: if Supabase refuses, the profile is left untouched.
  if (input.email || input.password) {
    const { error } = await supabase.auth.admin.updateUserById(id, {
      ...(input.email ? { email: input.email, email_confirm: true } : {}),
      ...(input.password ? { password: input.password } : {}),
    });
    if (error) throw AppError.badRequest(`Could not update the login: ${error.message}`);
  }

  const profile = await repo.updateProfile(id, {
    ...(input.email ? { email: input.email } : {}),
    ...(input.name ? { name: input.name } : {}),
    ...(input.role ? { role: input.role } : {}),
    ...(input.active !== undefined ? { active: input.active } : {}),
  });

  if (input.role) await syncClaims(id, input.role, profile.driverId);

  // A deactivated driver is also off the roster and off shift.
  if (input.active !== undefined && existing.driverId) {
    await repo.setDriverActive(existing.driverId, input.active);
  }

  // Make the change bite now rather than when the cached profile expires.
  forgetProfile(id);
  return toDto(profile);
}

/* ------------------------------------------------------------------ */
/* delete                                                              */
/* ------------------------------------------------------------------ */

export async function remove(id: string, actorId: string) {
  const existing = await repo.findById(id);
  if (!existing) throw AppError.notFound('User not found');

  if (id === actorId) throw AppError.badRequest('You cannot delete your own account');

  if (existing.role === 'admin' && (await repo.countActiveAdmins()) <= 1) {
    throw AppError.badRequest('This is the last active admin — promote someone else first');
  }

  // Deleting the LOGIN is always allowed; deleting the DRIVER is not, if they
  // have worked. The two are separate on purpose.
  await supabase.auth.admin.deleteUser(id).catch((e: unknown) => {
    console.error('Could not delete the Supabase user', e);
  });
  await repo.deleteProfile(id);
  forgetProfile(id);

  return { deleted: true, driverKept: existing.driverId !== null };
}

/**
 * Remove a driver from the roster entirely.
 *
 * Only possible while they have no history. `consignments.driverId` is
 * `onDelete: Restrict`, so Postgres would refuse anyway — this turns a raw
 * foreign-key error into an answer the operator can act on.
 */
export async function removeDriver(driverId: string) {
  const driver = await repo.findDriverById(driverId);
  if (!driver) throw AppError.notFound('Driver not found');

  const { consignments, proofs } = await repo.driverFootprint(driverId);
  if (consignments > 0 || proofs > 0) {
    throw AppError.conflict(
      `${driver.name} has ${consignments} consignment(s) and ${proofs} proof(s) on record. ` +
        'Deactivate them instead — deleting would erase who delivered what.',
    );
  }

  if (driver.user) {
    await supabase.auth.admin.deleteUser(driver.user.id).catch(() => {});
    await repo.deleteProfile(driver.user.id);
    forgetProfile(driver.user.id);
  }
  await repo.deleteDriver(driverId);
  return { deleted: true };
}

/* ------------------------------------------------------------------ */
/* the driver's own shift switch                                       */
/* ------------------------------------------------------------------ */

export async function setShift(driverId: string, onShift: boolean) {
  const row = await repo.setShift(driverId, onShift);
  // The id comes from the caller's own token, so this only fires if the driver
  // record was deleted while they held a session.
  if (!row) throw AppError.notFound('Driver not found');
  return row;
}
