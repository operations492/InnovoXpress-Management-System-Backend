import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { env } from '../src/config/env.js';
import { supabase } from '../src/config/supabase.js';
import {
  api,
  authHeader,
  ensureConsoleUser,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  TEST_ADMIN_EMAIL,
  TEST_DOMAIN,
  type Reference,
} from './helpers/api.js';

/**
 * Driver logins: an operator types the email and password.
 *
 * Everything made here carries the `dl-` / `DL-` prefix, so the clean-up can
 * never reach an account another suite (or a colleague) owns.
 */

let ref: Reference;
let admin: string;
let operator: string;
let driver: string;

const EMAIL_TAKEN = 'That email already has an account';
const PASSWORD = 'Typed-By-Ops-1';
const NEXT_PASSWORD = 'Typed-By-Ops-2';
const STAFF_PASSWORD = 'Typed-By-Admin-1';

const mail = (name: string) => `dl-${name}@${TEST_DOMAIN}`;
const body = (over: Record<string, unknown> = {}) => ({
  name: 'New Driver',
  code: 'DL-1',
  mobile: '+1 905 555 0100',
  email: mail('new'),
  password: PASSWORD,
  ...over,
});

const createDriver = (token: string, payload: object) =>
  api.post('/api/users/drivers').set(authHeader(token)).send(payload);
const setPassword = (token: string, driverId: string, payload: object) =>
  api.post(`/api/users/drivers/${driverId}/password`).set(authHeader(token)).send(payload);

/** Its own client: signing in on the shared one would replace its credentials. */
const authClient = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
/** What the phone does. Null when Supabase refuses the pair. */
async function signIn(email: string, password: string): Promise<string | null> {
  const { data } = await authClient.auth.signInWithPassword({ email, password });
  return data.session?.access_token ?? null;
}

/** Is the text in any column of any row? Covers a copy saved anywhere, not just today's column. */
async function isStored(text: string): Promise<boolean> {
  const tables = await prisma.$queryRaw<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
  for (const { name } of tables) {
    const hits = await prisma.$queryRawUnsafe<unknown[]>(
      `SELECT 1 FROM public."${name}" t WHERE position($1 in to_jsonb(t)::text) > 0 LIMIT 1`,
      text,
    );
    if (hits.length > 0) return true;
  }
  return false;
}

/** The sealed column, which nothing may fill any more. */
const sealedCopies = () => prisma.user.count({
  where: { email: { startsWith: 'dl-', mode: 'insensitive' }, appPasswordEnc: { not: null } },
});

/** Supabase accounts of this suite, profile or not. */
async function authAccounts(): Promise<{ id: string; email: string }[]> {
  const { data, error } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) throw error;
  return data.users
    .filter((u) => u.email?.startsWith('dl-') && u.email.endsWith(`@${TEST_DOMAIN}`))
    .map((u) => ({ id: u.id, email: u.email! }));
}

async function wipe() {
  await prisma.user.deleteMany({
    where: { email: { startsWith: 'dl-', mode: 'insensitive', endsWith: `@${TEST_DOMAIN}` } },
  });
  for (const u of await authAccounts()) await supabase.auth.admin.deleteUser(u.id);
  await prisma.driver.deleteMany({ where: { code: { startsWith: 'DL-' } } });
}

/** A driver as an operator would make one. */
async function newDriver(over: Record<string, unknown> = {}) {
  const res = await createDriver(operator, body(over));
  expect(res.status).toBe(201);
  return res.body as { driverId: string; email: string };
}

const loginOf = (driverId: string) => prisma.user.findUniqueOrThrow({ where: { driverId } });

beforeAll(async () => {
  ref = await seedReference();
  admin = await getToken();
  operator = (
    await ensureConsoleUser({ email: `ops-dl@${TEST_DOMAIN}`, name: 'Ops DL', role: 'operator' })
  ).token;
  driver = await getDriverToken(ref.driverId);
});

beforeEach(wipe);
afterAll(wipe);

describe('POST /api/users/drivers', () => {
  it('lets an operator create a driver who signs in with what was typed', async () => {
    const res = await createDriver(operator, body({ email: `  DL-New@${TEST_DOMAIN.toUpperCase()} ` }));

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ driverId: expect.any(String), email: mail('new') });

    const row = await prisma.driver.findUniqueOrThrow({
      where: { id: res.body.driverId },
      include: { user: true },
    });
    expect(row).toMatchObject({ name: 'New Driver', code: 'DL-1', email: mail('new'), active: true });
    expect(row.user).toMatchObject({ email: mail('new'), role: 'driver', active: true });

    const token = await signIn(mail('new'), PASSWORD);
    expect(token).not.toBeNull();
    const me = await api.get('/api/auth/me').set(authHeader(token!));
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ role: 'driver', driver: { id: res.body.driverId } });
  });

  it('works for an admin too', async () => {
    const res = await createDriver(admin, body());
    expect(res.status).toBe(201);
    expect(await signIn(mail('new'), PASSWORD)).not.toBeNull();
  });

  it('shows the login on the roster, where the console reads it', async () => {
    const { driverId } = await newDriver();
    const list = await api.get('/api/drivers').set(authHeader(operator));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain(mail('new'));
    const one = await api.get(`/api/drivers/${driverId}`).set(authHeader(operator));
    expect(JSON.stringify(one.body)).toContain(mail('new'));
    expect(one.text).not.toContain(PASSWORD);
  });

  it('keeps a space at either end of the password', async () => {
    await newDriver({ password: ' spaced out ' });
    expect(await signIn(mail('new'), ' spaced out ')).not.toBeNull();
    expect(await signIn(mail('new'), 'spaced out')).toBeNull();
  });

  describe('an email that is in use', () => {
    async function expectRefused(email: string) {
      const before = await authAccounts();
      const res = await createDriver(operator, body({ code: 'DL-2', email }));
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe(EMAIL_TAKEN);
      // Neither half is left behind.
      expect(await prisma.driver.count({ where: { code: 'DL-2' } })).toBe(0);
      expect(await authAccounts()).toEqual(before);
    }

    it('by another driver, however it is typed', async () => {
      await newDriver();
      await expectRefused(mail('new'));
      await expectRefused(` ${mail('new').toUpperCase()} `);
      expect(await signIn(mail('new'), PASSWORD)).not.toBeNull();
    });

    it('by staff, whose password is untouched', async () => {
      const staff = await api
        .post('/api/users')
        .set(authHeader(admin))
        .send({ email: mail('staff'), password: 'Staff-Pass-1', name: 'Staff', role: 'operator' });
      expect(staff.status).toBe(201);

      await expectRefused(mail('staff'));
      expect(await signIn(mail('staff'), 'Staff-Pass-1')).not.toBeNull();
      expect(await signIn(mail('staff'), PASSWORD)).toBeNull();
    });

    it('by a profile stored with capitals, which our own lookup misses', async () => {
      const staff = await api
        .post('/api/users')
        .set(authHeader(admin))
        .send({ email: `dl-Caps@${TEST_DOMAIN}`, password: 'Staff-Pass-1', name: 'Caps', role: 'operator' });
      expect(staff.status).toBe(201);
      expect(await prisma.user.count({ where: { email: `dl-Caps@${TEST_DOMAIN}` } })).toBe(1);

      await expectRefused(mail('caps'));
    });

    it('by a leftover Supabase account with no profile', async () => {
      const ghost = await supabase.auth.admin.createUser({
        email: mail('ghost'),
        password: 'Ghost-Pass-1',
        email_confirm: true,
      });
      expect(ghost.error).toBeNull();

      await expectRefused(mail('ghost'));
      expect(await signIn(mail('ghost'), PASSWORD)).toBeNull();
    });

    it('by an operator pressing Add at the same moment', async () => {
      const results = await Promise.all([
        createDriver(operator, body({ code: 'DL-1' })),
        createDriver(operator, body({ code: 'DL-2' })),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(results.find((r) => r.status === 409)!.body.error.message).toBe(EMAIL_TAKEN);
      expect(await prisma.driver.count({ where: { code: { startsWith: 'DL-' } } })).toBe(1);
      expect(await authAccounts()).toHaveLength(1);
    });
  });

  it('refuses a driver code in use before any login exists', async () => {
    await newDriver();
    const res = await createDriver(operator, body({ email: mail('second') }));
    expect(res.status).toBe(409);
    // The form has two unique fields, so the answer names the one to change.
    expect(res.body.error.message).toBe('That driver code is already in use');
    expect((await authAccounts()).map((u) => u.email)).toEqual([mail('new')]);
  });

  it.each([
    ['a short password', { password: 'seven77' }, 'password'],
    ['a password over 72 characters', { password: 'x'.repeat(73) }, 'password'],
    ['no password', { password: undefined }, 'password'],
    ['no email', { email: undefined }, 'email'],
    ['an email that is not one', { email: 'ali at home' }, 'email'],
    ['an email over 160 characters', { email: `${'a'.repeat(160)}@x.com` }, 'email'],
    ['no name', { name: ' ' }, 'name'],
  ])('refuses %s', async (_what, over, field) => {
    const res = await createDriver(operator, body(over));
    expect(res.status).toBe(400);
    expect(res.body.error.details).toHaveProperty(field);
    expect(await prisma.driver.count({ where: { code: 'DL-1' } })).toBe(0);
    expect(await authAccounts()).toEqual([]);
  });

  it('refuses a role, so nobody can make staff this way', async () => {
    const res = await createDriver(operator, body({ role: 'admin' }));
    expect(res.status).toBe(400);
    expect(await authAccounts()).toEqual([]);
  });
});

describe('POST /api/users/drivers/:id/password', () => {
  it('lets an operator replace the password', async () => {
    const { driverId } = await newDriver();

    const res = await setPassword(operator, driverId, { password: NEXT_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ driverId, email: mail('new') });

    expect(await signIn(mail('new'), NEXT_PASSWORD)).not.toBeNull();
    expect(await signIn(mail('new'), PASSWORD)).toBeNull();
  });

  it('accepts the email the login already has, and refuses another', async () => {
    const { driverId } = await newDriver();

    const same = await setPassword(operator, driverId, {
      password: NEXT_PASSWORD,
      email: mail('new').toUpperCase(),
    });
    expect(same.status).toBe(200);
    expect(await signIn(mail('new'), NEXT_PASSWORD)).not.toBeNull();

    const other = await setPassword(operator, driverId, {
      password: 'Never-Applied-1',
      email: mail('other'),
    });
    expect(other.status).toBe(409);
    expect(other.body.error.message).toContain(mail('new'));
    expect(await signIn(mail('new'), NEXT_PASSWORD)).not.toBeNull();
    expect((await authAccounts()).map((u) => u.email)).toEqual([mail('new')]);
  });

  it('matches a stored email that has capitals', async () => {
    const { driverId } = await newDriver();
    const login = await loginOf(driverId);
    await prisma.user.update({
      where: { id: login.id },
      data: { email: `dl-New@${TEST_DOMAIN}` },
    });
    const res = await setPassword(operator, driverId, { password: NEXT_PASSWORD, email: mail('new') });
    expect(res.status).toBe(200);
  });

  describe('a driver with no login', () => {
    let driverId: string;
    beforeEach(async () => {
      ({ driverId } = await newDriver());
      // An admin deleting the login keeps the roster row: how such a driver comes about.
      const login = await loginOf(driverId);
      const gone = await api.delete(`/api/users/${login.id}`).set(authHeader(admin));
      expect(gone.status).toBe(200);
      expect(await authAccounts()).toEqual([]);
    });

    it('asks for the email', async () => {
      const res = await setPassword(operator, driverId, { password: PASSWORD });
      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual({ email: [expect.any(String)] });
      expect(await authAccounts()).toEqual([]);
    });

    it('creates one from the email, and a retry is harmless', async () => {
      const payload = { password: PASSWORD, email: ` DL-First@${TEST_DOMAIN} ` };
      const res = await setPassword(operator, driverId, payload);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ driverId, email: mail('first') });
      expect(await loginOf(driverId)).toMatchObject({ role: 'driver', name: 'New Driver' });

      const token = await signIn(mail('first'), PASSWORD);
      const me = await api.get('/api/auth/me').set(authHeader(token!));
      expect(me.body.user).toMatchObject({ role: 'driver', driver: { id: driverId } });

      const again = await setPassword(operator, driverId, payload);
      expect(again.status).toBe(200);
      expect(await authAccounts()).toHaveLength(1);
    });

    it('refuses an email in use, and never touches that account', async () => {
      const res = await setPassword(operator, driverId, {
        password: PASSWORD,
        email: TEST_ADMIN_EMAIL.toUpperCase(),
      });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe(EMAIL_TAKEN);
      expect(await prisma.user.count({ where: { driverId } })).toBe(0);
      expect(await signIn(TEST_ADMIN_EMAIL, PASSWORD)).toBeNull();
    });

    it('refuses the email of a leftover Supabase account', async () => {
      await supabase.auth.admin.createUser({
        email: mail('ghost'),
        password: 'Ghost-Pass-1',
        email_confirm: true,
      });
      const res = await setPassword(operator, driverId, { password: PASSWORD, email: mail('ghost') });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe(EMAIL_TAKEN);
    });

    it('gets one login when two operators create it at once', async () => {
      const results = await Promise.all([
        setPassword(operator, driverId, { password: PASSWORD, email: mail('one') }),
        setPassword(operator, driverId, { password: PASSWORD, email: mail('two') }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const accounts = await authAccounts();
      expect(accounts).toHaveLength(1);
      expect(accounts[0].email).toBe((await loginOf(driverId)).email);
    });
  });

  // A promoted driver keeps the link to the roster row, so without the role
  // check an operator could take over a staff account.
  it.each(['operator', 'admin'] as const)(
    'refuses a driver promoted to %s, for operators and admins alike',
    async (role) => {
      const { driverId } = await newDriver();
      const login = await loginOf(driverId);
      const promoted = await api
        .patch(`/api/users/${login.id}`)
        .set(authHeader(admin))
        .send({ role, password: STAFF_PASSWORD });
      expect(promoted.status).toBe(200);
      expect((await loginOf(driverId)).role).toBe(role);

      for (const token of [operator, admin]) {
        for (const payload of [
          { password: NEXT_PASSWORD },
          { password: NEXT_PASSWORD, email: mail('new') },
          { password: NEXT_PASSWORD, email: mail('takeover') },
        ]) {
          const res = await setPassword(token, driverId, payload);
          expect(res.status).toBe(403);
        }
      }
      // Nor does the password an operator typed before the promotion still work.
      expect(await signIn(mail('new'), PASSWORD)).toBeNull();
      expect(await signIn(mail('new'), NEXT_PASSWORD)).toBeNull();
      expect(await signIn(mail('new'), STAFF_PASSWORD)).not.toBeNull();
      expect((await authAccounts()).map((u) => u.email)).toEqual([mail('new')]);
    },
  );

  // Any operator may know a driver's password, so it must not open a staff account.
  it.each(['operator', 'admin'] as const)(
    'makes no driver %s while they keep the password an operator typed',
    async (role) => {
      const { driverId } = await newDriver();
      const login = await loginOf(driverId);
      const res = await api
        .patch(`/api/users/${login.id}`)
        .set(authHeader(admin))
        .send({ role, name: 'Renamed' });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('Set a new password together with the new role');
      expect(await loginOf(driverId)).toMatchObject({ role: 'driver', name: 'New Driver' });
      expect(await signIn(mail('new'), PASSWORD)).not.toBeNull();
    },
  );

  it('answers 404 for a driver who does not exist', async () => {
    for (const token of [operator, admin]) {
      const res = await setPassword(token, 'no-such-driver', { password: PASSWORD, email: mail('x') });
      expect(res.status).toBe(404);
    }
    expect(await authAccounts()).toEqual([]);
  });

  it('refuses a short password, an empty body and unknown keys', async () => {
    const { driverId } = await newDriver();
    for (const payload of [
      { password: 'seven77' },
      {},
      { password: NEXT_PASSWORD, role: 'admin' },
      { password: NEXT_PASSWORD, email: 'nope' },
    ]) {
      const res = await setPassword(operator, driverId, payload);
      expect(res.status).toBe(400);
    }
    expect(await signIn(mail('new'), PASSWORD)).not.toBeNull();
  });
});

describe('who may do what under /api/users', () => {
  it('refuses a driver, for their own login too, and a caller with no token', async () => {
    const own = { password: NEXT_PASSWORD };
    expect((await createDriver(driver, body())).status).toBe(403);
    expect((await setPassword(driver, ref.driverId, own)).status).toBe(403);
    expect((await setPassword(driver, 'no-such-driver', own)).status).toBe(403);
    expect((await api.post('/api/users/drivers').send(body())).status).toBe(401);
    expect((await api.post(`/api/users/drivers/${ref.driverId}/password`).send(own)).status).toBe(401);
    expect(await authAccounts()).toEqual([]);
  });

  it('keeps every other route admin-only', async () => {
    const { driverId } = await newDriver();
    const { id } = await loginOf(driverId);
    const routes = [
      ['get', '/api/users'],
      ['get', '/api/users/unlinked-drivers'],
      ['get', `/api/users/${id}`],
      ['post', '/api/users'],
      ['patch', `/api/users/${id}`],
      ['delete', `/api/users/${id}`],
      ['delete', `/api/users/drivers/${driverId}`],
      ['get', `/api/users/drivers/${driverId}/credentials`],
    ] as const;
    for (const [method, path] of routes) {
      for (const token of [operator, driver]) {
        const res = await api[method](path).set(authHeader(token)).send({ active: false });
        expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
      }
    }
    // Nothing went through on the way to the refusal.
    expect(await loginOf(driverId)).toMatchObject({ id, active: true });
  });

  it('has no way left to read a password', async () => {
    const { driverId } = await newDriver();
    const res = await api.get(`/api/users/drivers/${driverId}/credentials`).set(authHeader(admin));
    expect(res.status).toBe(404);
  });
});

describe('the password itself', () => {
  it('is never answered and never saved, whoever sets it', async () => {
    const typed = ['Secret-Create-1', 'Secret-Reset-1', 'Secret-Repair-1', 'Secret-Admin-Edit-1'];
    const answers: string[] = [];
    const keep = <T extends { text: string; status: number }>(res: T, status: number) => {
      expect(res.status).toBe(status);
      answers.push(res.text);
      return res;
    };

    const made = keep(await createDriver(operator, body({ password: typed[0] })), 201);
    const { driverId } = made.body;
    keep(await setPassword(operator, driverId, { password: typed[1] }), 200);

    // The admin's own user edit used to save a copy as well.
    let login = await loginOf(driverId);
    keep(
      await api.patch(`/api/users/${login.id}`).set(authHeader(admin)).send({ password: typed[3] }),
      200,
    );
    expect(await signIn(mail('new'), typed[3])).not.toBeNull();

    keep(await api.delete(`/api/users/${login.id}`).set(authHeader(admin)), 200);
    keep(await setPassword(operator, driverId, { password: typed[2], email: mail('new') }), 200);
    login = await loginOf(driverId);
    keep(await api.get('/api/users').set(authHeader(admin)), 200);
    keep(await api.get(`/api/users/${login.id}`).set(authHeader(admin)), 200);
    keep(await api.get('/api/drivers').set(authHeader(operator)), 200);
    // Refusals must not echo it either.
    keep(await createDriver(operator, body({ code: 'DL-2', password: typed[0] })), 409);
    keep(await createDriver(operator, body({ password: typed[0], email: 'nope' })), 400);

    for (const password of typed) {
      for (const text of answers) expect(text).not.toContain(password);
      expect(await isStored(password)).toBe(false);
    }
    expect(answers.join()).not.toContain('appPasswordEnc');
    expect(await sealedCopies()).toBe(0);
  });
});
