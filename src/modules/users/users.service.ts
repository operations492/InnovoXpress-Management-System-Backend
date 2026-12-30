import { randomUUID } from 'node:crypto';
import type { UserRole } from '@prisma/client';
import { supabase } from '../../config/supabase.js';
import { DEFAULT_DRIVER_PASSWORD } from '../../constants/drivers.js';
import { AppError } from '../../utils/httpError.js';
import { forgetProfile } from '../../middleware/auth.js';
import * as repo from './users.repository.js';
import { nextColorIndex, nextColorIndexes } from '../map/map.service.js';
import {
  importDriverUpdateSchema,
  importNewDriverSchema,
  type CreateDriverAccountInput,
  type CreateUserInput,
  type ImportDriverUpdateInput,
  type ImportNewDriverInput,
  type SetDriverPasswordInput,
  type UpdateUserInput,
  type UsersQuery,
} from '../../schemas/user.schema.js';

const EMAIL_TAKEN = 'That email already has an account';

/** Kept on the profile, so that the console can show who still has it. */
const isDefaultPassword = (password: string) => password === DEFAULT_DRIVER_PASSWORD;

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

interface LoginInput {
  email: string;
  password: string;
  name: string;
  role: UserRole;
  driverId: string | null;
}

/** The Supabase account on its own. The caller must add the profile, or take it back. */
async function createAuthUser(input: LoginInput): Promise<string> {
  const id = randomUUID();
  const { data, error } = await supabase.auth.admin.createUser({
    id,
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
    // It may exist all the same, with only the answer lost on the way.
    await supabase.auth.admin.deleteUser(id).catch(() => {});
    throw AppError.badRequest(`Could not create the login: ${error?.message ?? 'unknown error'}`);
  }
  return data.user.id;
}

/**
 * The Supabase account plus our profile row, or neither. Without the rollback
 * the account would exist in Supabase, sign in, and resolve to no profile — a
 * ghost that fails every request with a confusing 403.
 */
async function createLogin(input: LoginInput) {
  const id = await createAuthUser(input);
  try {
    return await repo.createProfile({
      id,
      email: input.email,
      name: input.name,
      role: input.role,
      driverId: input.driverId,
      defaultPassword: isDefaultPassword(input.password),
    });
  } catch (e) {
    await supabase.auth.admin.deleteUser(id).catch(() => {});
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
  if (input.code && (await repo.findDriversByIdOrCode([], [input.code.toLowerCase()])).length > 0) {
    throw AppError.conflict('That External ID is already in use');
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
    inHouse: input.inHouse,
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

/* ------------------------------------------------------------------ */
/* import                                                              */
/* ------------------------------------------------------------------ */

/** What became of each row of an import, by its 0-based index in the request. */
export interface ImportDriversResult {
  created: { index: number; id: string }[];
  updated: { index: number; id: string }[];
  failed: { index: number; code: string; message: string }[];
  counts: { requested: number; created: number; updated: number; failed: number };
}

type RefuseRow = (index: number, err: unknown) => void;

interface NewDriverRow {
  index: number;
  password: string;
  driver: repo.NewDriver;
}

interface ChangedDriverRow {
  index: number;
  change: repo.DriverChange;
}

/** Logins made at the same time. Each is a call to Supabase Auth, which has no call for many. */
const LOGIN_CONCURRENCY = 10;

// An import has many rows, so its answers name the value.
const emailInUse = (email: string) => AppError.conflict(`The email ${email} is already in use`);
const codeInUse = (code: string) => AppError.conflict(`External ID ${code} is already in use`);

/** A unique index refused the write. */
const isDuplicate = (err: unknown) => (err as { code?: string } | null)?.code === 'P2002';

/**
 * Add and change drivers from a spreadsheet. A row that is refused never stops the
 * others, and nobody is left half made: a driver whose login fails is taken back.
 *
 * Everything that is the same for all rows is read and written in one statement, so
 * a longer file does not mean more round trips; only the logins go one at a time.
 */
export async function importDrivers(rows: unknown[]): Promise<ImportDriversResult> {
  const failed: ImportDriversResult['failed'] = [];
  const refuse: RefuseRow = (index, err) => {
    if (err instanceof AppError) {
      failed.push({ index, code: err.code, message: err.message });
    } else {
      console.error('[import] driver row', index, 'not saved', err);
      failed.push({ index, code: 'INTERNAL', message: 'Could not save this driver' });
    }
  };

  const parsed: { index: number; input: ImportNewDriverInput | ImportDriverUpdateInput }[] = [];
  for (const [index, row] of rows.entries()) {
    const isUpdate = typeof row === 'object' && row !== null && 'updateId' in row;
    const result = isUpdate
      ? importDriverUpdateSchema.safeParse(row)
      : importNewDriverSchema.safeParse(row);
    if (result.success) {
      parsed.push({ index, input: result.data });
      continue;
    }
    // The same code the error handler gives a Zod failure on a single create.
    const message = result.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    refuse(index, AppError.badRequest(message));
  }

  const emails: string[] = [];
  const codes: string[] = [];
  const updateIds: string[] = [];
  for (const { input } of parsed) {
    if ('updateId' in input) updateIds.push(input.updateId);
    else emails.push(input.email);
    if (input.code) codes.push(input.code.toLowerCase());
  }
  const [usedEmails, known, colors] = await Promise.all([
    repo.findUsedEmails(emails),
    repo.findDriversByIdOrCode(updateIds, codes),
    nextColorIndexes(emails.length),
  ]);

  const emailsInUse = new Set(usedEmails);
  const codeOf = new Map(known.map((d) => [d.id, d.code]));
  const holderOf = new Map(known.map((d) => [d.code?.toLowerCase(), d.id]));
  const adding: NewDriverRow[] = [];
  const changing: ChangedDriverRow[] = [];
  for (const { index, input } of parsed) {
    const id = 'updateId' in input ? input.updateId : randomUUID();
    if ('updateId' in input) {
      if (!codeOf.has(id)) {
        refuse(index, AppError.notFound('Driver not found'));
        continue;
      }
      if (changing.some((row) => row.change.id === id)) {
        refuse(index, AppError.conflict('An earlier row already changes this driver'));
        continue;
      }
    } else if (emailsInUse.has(input.email)) {
      refuse(index, emailInUse(input.email));
      continue;
    }
    // From here on the rows below find this email and External ID used, as if they
    // were saved, and the External ID this driver had before free.
    if (input.code) {
      const key = input.code.toLowerCase();
      if ((holderOf.get(key) ?? id) !== id) {
        refuse(index, codeInUse(input.code));
        continue;
      }
      holderOf.delete(codeOf.get(id)?.toLowerCase());
      holderOf.set(key, id);
    }

    const { name, code, mobile, inHouse } = input;
    if ('updateId' in input) {
      changing.push({ index, change: { id, name, code, mobile, inHouse } });
      continue;
    }
    emailsInUse.add(input.email);
    adding.push({
      index,
      password: input.password ?? DEFAULT_DRIVER_PASSWORD,
      driver: {
        id,
        name: input.name,
        code: code ?? null,
        mobile: mobile ?? null,
        email: input.email,
        mapColorIndex: colors[adding.length],
        inHouse: inHouse ?? false,
      },
    });
  }

  // Changes first: a new driver may get the External ID that one of them gives up.
  const updated = await saveTogether(
    changing,
    (all) => repo.updateDrivers(all.map((row) => row.change)),
    (row) => repo.updateDriver(row.change),
    ({ index, change }, err) =>
      refuse(index, isDuplicate(err) && change.code ? codeInUse(change.code) : err),
  );
  const created = await addDrivers(adding, refuse);

  // Rows are settled at several points; the answer follows the sheet.
  created.sort((a, b) => a.index - b.index);
  failed.sort((a, b) => a.index - b.index);
  return {
    created,
    updated: updated.map(({ index, change }) => ({ index, id: change.id })),
    failed,
    counts: {
      requested: rows.length,
      created: created.length,
      updated: updated.length,
      failed: failed.length,
    },
  };
}

/**
 * All rows in one statement. If that one is refused, one by one, so that only the
 * rows at fault are. Answers the rows that were saved.
 */
async function saveTogether<T>(
  rows: T[],
  saveAll: (rows: T[]) => Promise<unknown>,
  saveOne: (row: T) => Promise<unknown>,
  onRefused: (row: T, err: unknown) => unknown,
): Promise<T[]> {
  if (rows.length === 0) return [];
  try {
    await saveAll(rows);
    return rows;
  } catch (err) {
    console.warn('[import] drivers not saved together, trying them one by one', err);
  }
  const saved: T[] = [];
  for (const row of rows) {
    try {
      await saveOne(row);
      saved.push(row);
    } catch (err) {
      await onRefused(row, err);
    }
  }
  return saved;
}

/** Roster rows, then their logins, then their profiles. Whoever misses one of the three is taken back. */
async function addDrivers(
  rows: NewDriverRow[],
  refuse: RefuseRow,
): Promise<ImportDriversResult['created']> {
  if (rows.length === 0) return [];
  const inserted = await saveTogether(
    rows,
    (all) => repo.createDrivers(all.map((row) => row.driver)),
    (row) => repo.ensureDriver(row.driver),
    ({ index, driver }, err) =>
      refuse(index, isDuplicate(err) && driver.code ? codeInUse(driver.code) : err),
  );

  const logins: { index: number; driverId: string; profile: repo.NewProfile }[] = [];
  let next = 0;
  const worker = async () => {
    while (next < inserted.length) {
      const { index, password, driver } = inserted[next++];
      const login = {
        email: driver.email,
        name: driver.name,
        role: 'driver' as const,
        driverId: driver.id,
      };
      try {
        const id = await createAuthUser({ ...login, password });
        logins.push({
          index,
          driverId: driver.id,
          profile: { id, ...login, defaultPassword: isDefaultPassword(password) },
        });
      } catch (err) {
        const taken = err instanceof AppError && err.code === 'CONFLICT';
        refuse(index, taken ? emailInUse(driver.email) : err);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(LOGIN_CONCURRENCY, inserted.length) }, worker),
  );

  const saved = await saveTogether(
    logins,
    (all) => repo.createProfiles(all.map((row) => row.profile)),
    (row) => repo.ensureProfile(row.profile),
    async ({ index, profile }, err) => {
      await supabase.auth.admin.deleteUser(profile.id).catch(() => {});
      refuse(index, isDuplicate(err) ? emailInUse(profile.email) : err);
    },
  );

  const complete = new Set(saved.map((row) => row.driverId));
  const unfinished = rows.map((row) => row.driver.id).filter((id) => !complete.has(id));
  if (unfinished.length > 0) {
    await repo.deleteDrivers(unfinished).catch((err: unknown) => {
      console.error('[import] drivers without a login not taken back', unfinished, err);
    });
  }
  return saved.map(({ index, driverId }) => ({ index, id: driverId }));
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
  await repo.updateProfile(d.user.id, { defaultPassword: isDefaultPassword(input.password) });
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

  // Guard 4 — every operator knows the default password, and the Drivers page shows
  // them which logins have it, also the login of a driver who was promoted.
  const role = input.role ?? existing.role;
  if (role !== 'driver' && input.password && isDefaultPassword(input.password)) {
    throw AppError.badRequest('New drivers start with this password. Choose another one', {
      password: ['Choose another password'],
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
    ...(input.password ? { defaultPassword: isDefaultPassword(input.password) } : {}),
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

  // Only the LOGIN goes. The driver stays on the roster: nobody can delete one,
  // because it would erase who delivered what.
  await supabase.auth.admin.deleteUser(id).catch((e: unknown) => {
    console.error('Could not delete the Supabase user', e);
  });
  await repo.deleteProfile(id);
  forgetProfile(id);

  return { deleted: true, driverKept: existing.driverId !== null };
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
