import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { supabase } from '../src/config/supabase.js';
import { DEFAULT_DRIVER_PASSWORD, MAX_DRIVER_IMPORT_ROWS } from '../src/constants/drivers.js';
import type { ImportDriversResult } from '../src/modules/users/users.service.js';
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
 * POST /api/users/drivers/import: many drivers from a spreadsheet.
 *
 * Everybody made here has an email that starts with `di-`, on the roster row too, so
 * the clean-up also finds drivers without an External ID and never anybody else's.
 */

let ref: Reference;
let admin: string;
let operator: string;
let driver: string;

const PASSWORD = 'Typed-In-Sheet-1';
const mail = (name: string) => `di-${name}@${TEST_DOMAIN}`;
const row = (name: string, over: Record<string, unknown> = {}) => ({
  name: `Driver ${name}`,
  email: mail(name),
  ...over,
});

const post = (rows: unknown[], token = operator) =>
  api.post('/api/users/drivers/import').set(authHeader(token)).send({ rows });
async function send(rows: unknown[], token = operator): Promise<ImportDriversResult> {
  const res = await post(rows, token);
  expect(res.status).toBe(200);
  return res.body;
}

const authClient = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
/** What the phone does. Null when Supabase refuses the pair. */
async function signIn(email: string, password: string): Promise<string | null> {
  const { data } = await authClient.auth.signInWithPassword({ email, password });
  return data.session?.access_token ?? null;
}

/** The emails of this suite in each of the three places a driver lives in, sorted. */
async function everybody() {
  const mine = { startsWith: 'di-', mode: 'insensitive' as const };
  const [drivers, profiles, accounts] = await Promise.all([
    prisma.driver.findMany({ where: { email: mine } }),
    prisma.user.findMany({ where: { email: mine } }),
    supabase.auth.admin.listUsers({ page: 1, perPage: 1000 }),
  ]);
  if (accounts.error) throw accounts.error;
  return {
    drivers: drivers.map((d) => d.email).sort(),
    profiles: profiles.map((u) => u.email).sort(),
    accounts: accounts.data.users
      .map((u) => u.email ?? '')
      .filter((email) => email.startsWith('di-'))
      .sort(),
  };
}
/** Each of them has a roster row, a profile and a Supabase account, and nobody else has any. */
async function expectOnly(names: string[]) {
  const emails = names.map(mail).sort();
  expect(await everybody()).toEqual({ drivers: emails, profiles: emails, accounts: emails });
}

const driverOf = (name: string) =>
  prisma.driver.findFirstOrThrow({ where: { email: mail(name) }, include: { user: true } });

async function wipe() {
  const mine = { startsWith: 'di-', mode: 'insensitive' as const };
  await prisma.user.deleteMany({ where: { email: mine } });
  const { data } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
  for (const u of data.users) {
    if (u.email?.startsWith('di-')) await supabase.auth.admin.deleteUser(u.id);
  }
  await prisma.driver.deleteMany({ where: { email: mine } });
}

/** Stands between the backend and Postgres. `before` may throw to refuse a statement. */
function tap(before: (text: string) => void) {
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  return vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: unknown,
    ...args: unknown[]
  ) {
    const first = args[0] as string | { text?: string };
    try {
      before(typeof first === 'string' ? first : (first?.text ?? ''));
    } catch (err) {
      const last = args.at(-1);
      if (typeof last !== 'function') return Promise.reject(err);
      last(err);
      return undefined;
    }
    return query.apply(this, args);
  } as never);
}

/** Every line written to the log, as text. */
function captureLog() {
  const lines: string[] = [];
  for (const level of ['error', 'warn'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => (a instanceof Error ? `${a.stack}` : JSON.stringify(a))).join(' '));
    });
  }
  return lines;
}

beforeAll(async () => {
  ref = await seedReference();
  admin = await getToken();
  operator = (
    await ensureConsoleUser({ email: `ops-di@${TEST_DOMAIN}`, name: 'Ops DI', role: 'operator' })
  ).token;
  driver = await getDriverToken(ref.driverId);
});

beforeEach(wipe);
afterEach(() => vi.restoreAllMocks());
afterAll(wipe);

describe('new drivers', () => {
  it('get a roster row and a login they can sign in with', async () => {
    const res = await send([
      row('a', { mobile: ' 905 555 0101 ', code: ' DI-A ', password: PASSWORD, inHouse: true }),
      row('b', { email: ` DI-B@${TEST_DOMAIN.toUpperCase()} `, mobile: '', code: '' }),
    ]);

    const [a, b] = [await driverOf('a'), await driverOf('b')];
    expect(res).toEqual({
      created: [
        { index: 0, id: a.id },
        { index: 1, id: b.id },
      ],
      updated: [],
      failed: [],
      counts: { requested: 2, created: 2, updated: 0, failed: 0 },
    });
    expect(a).toMatchObject({
      name: 'Driver a',
      mobile: '905 555 0101',
      code: 'DI-A',
      inHouse: true,
      active: true,
      onShift: false,
    });
    expect(b).toMatchObject({ name: 'Driver b', mobile: null, code: null, inHouse: false });
    expect(a.user).toMatchObject({ email: mail('a'), name: 'Driver a', role: 'driver', active: true });
    await expectOnly(['a', 'b']);

    const token = await signIn(mail('a'), PASSWORD);
    const me = await api.get('/api/auth/me').set(authHeader(token!));
    expect(me.body.user).toMatchObject({ role: 'driver', driver: { id: a.id } });
  });

  it('get the default password when none is given, and the roster says so', async () => {
    await send([row('none'), row('own', { password: PASSWORD })]);

    expect(await signIn(mail('none'), DEFAULT_DRIVER_PASSWORD)).not.toBeNull();
    expect(await signIn(mail('own'), PASSWORD)).not.toBeNull();
    expect(await signIn(mail('own'), DEFAULT_DRIVER_PASSWORD)).toBeNull();

    const list = await api.get('/api/drivers').set(authHeader(operator));
    const flags = Object.fromEntries(
      list.body.data.map((d: { loginEmail: string; defaultPassword: boolean }) => [
        d.loginEmail,
        d.defaultPassword,
      ]),
    );
    expect(flags[mail('none')]).toBe(true);
    expect(flags[mail('own')]).toBe(false);
  });

  it('are spread over the map colours', async () => {
    await send(Array.from({ length: 16 }, (_, i) => row(`c${i}`)));

    const used = Array<number>(8).fill(0);
    for (const { mapColorIndex } of await prisma.driver.findMany()) {
      if (mapColorIndex !== null) used[mapColorIndex] += 1;
    }
    expect(Math.max(...used) - Math.min(...used)).toBeLessThanOrEqual(1);
  });
});

describe('drivers who are there already', () => {
  it('change only in what is sent, and never in how they sign in', async () => {
    await send([row('a', { mobile: '905 555 0101', code: 'DI-A', password: PASSWORD, inHouse: true })]);
    const before = await driverOf('a');

    const res = await send([{ updateId: before.id, name: ' New Name ', mobile: '', code: '  ' }]);
    expect(res).toMatchObject({ updated: [{ index: 0, id: before.id }], created: [], failed: [] });

    const { updatedAt, ...after } = await driverOf('a');
    expect({ ...after, updatedAt: before.updatedAt }).toEqual({ ...before, name: 'New Name' });
    expect(updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(await signIn(mail('a'), PASSWORD)).not.toBeNull();

    await send([{ updateId: before.id, code: 'DI-A2', mobile: '416 555 0102', inHouse: false }]);
    expect(await driverOf('a')).toMatchObject({
      name: 'New Name',
      code: 'DI-A2',
      mobile: '416 555 0102',
      inHouse: false,
    });
  });

  it.each([
    ['email', mail('other')],
    ['password', 'Another-Pass-1'],
  ])('are refused a new %s', async (field, value) => {
    await send([row('a', { password: PASSWORD })]);
    const { id } = await driverOf('a');

    const { failed } = await send([{ updateId: id, name: 'Not Applied', [field]: value }]);

    expect(failed).toEqual([
      { index: 0, code: 'BAD_REQUEST', message: expect.stringContaining(field) },
    ]);
    expect((await driverOf('a')).name).toBe('Driver a');
    expect(await signIn(mail('a'), PASSWORD)).not.toBeNull();
  });

  it('must exist, and are changed by one row only', async () => {
    await send([row('a')]);
    const { id } = await driverOf('a');

    const { updated, failed } = await send([
      { updateId: 'no-such-driver', name: 'Nobody' },
      { updateId: id, name: 'First' },
      { updateId: id, name: 'Second' },
    ]);

    expect(updated).toEqual([{ index: 1, id }]);
    expect(failed.map((f) => [f.index, f.code])).toEqual([
      [0, 'NOT_FOUND'],
      [2, 'CONFLICT'],
    ]);
    expect((await driverOf('a')).name).toBe('First');
  });

  it('may give up an External ID that a later row takes', async () => {
    captureLog();
    await send([row('a', { code: 'DI-A' }), row('b', { code: 'DI-B' })]);
    const [a, b] = [await driverOf('a'), await driverOf('b')];

    const { failed } = await send([
      { updateId: a.id, code: 'DI-A2' },
      { updateId: b.id, code: 'DI-A' },
      row('c', { code: 'DI-B' }),
    ]);

    expect(failed).toEqual([]);
    expect((await driverOf('a')).code).toBe('DI-A2');
    expect((await driverOf('b')).code).toBe('DI-A');
    expect((await driverOf('c')).code).toBe('DI-B');
  });
});

describe('a row that is refused', () => {
  it('does not stop the others', async () => {
    const { created, failed, counts } = await send([
      row('a'),
      row('b', { name: ' ' }),
      null,
      row('c', { email: 'not an email' }),
      row('d', { password: 'seven77' }),
      row('e', { colour: 'red' }),
      row('f'),
    ]);

    expect(created.map((c) => c.index)).toEqual([0, 6]);
    expect(failed.map((f) => f.index)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(failed.map((f) => f.code))).toEqual(new Set(['BAD_REQUEST']));
    expect(failed[0].message).toBe('name: Name is required');
    expect(counts).toEqual({ requested: 7, created: 2, updated: 0, failed: 5 });
    await expectOnly(['a', 'f']);
  });

  it('has an email in use: by a driver, by staff, by an account nobody uses, by an earlier row', async () => {
    await send([row('taken', { password: PASSWORD })]);
    await supabase.auth.admin.createUser({
      email: mail('ghost'),
      password: 'Ghost-Pass-1',
      email_confirm: true,
    });

    const { created, failed } = await send([
      row('x1', { email: mail('taken').toUpperCase() }),
      row('x2', { email: TEST_ADMIN_EMAIL }),
      row('x3', { email: mail('ghost') }),
      row('new'),
      row('x5', { email: mail('new') }),
    ]);

    expect(created.map((c) => c.index)).toEqual([3]);
    expect(failed).toEqual(
      [
        [0, mail('taken')],
        [1, TEST_ADMIN_EMAIL],
        [2, mail('ghost')],
        [4, mail('new')],
      ].map(([index, email]) => ({
        index,
        code: 'CONFLICT',
        message: `The email ${email} is already in use`,
      })),
    );
    // The accounts that were there keep their password, and nobody is left without a login.
    expect(await signIn(mail('taken'), PASSWORD)).not.toBeNull();
    expect(await signIn(TEST_ADMIN_EMAIL, DEFAULT_DRIVER_PASSWORD)).toBeNull();
    const { drivers, profiles } = await everybody();
    expect(drivers).toEqual([mail('new'), mail('taken')]);
    expect(profiles).toEqual(drivers);
  });

  it('has an External ID in use: by another driver, or by an earlier row', async () => {
    await send([row('a', { code: 'DI-A' }), row('b', { code: 'DI-B' })]);
    const { id } = await driverOf('b');

    const { created, failed } = await send([
      row('x', { code: 'DI-A' }),
      { updateId: id, name: 'Not Applied', code: 'DI-A' },
      row('c', { code: 'DI-C' }),
      row('y', { code: 'DI-C' }),
    ]);

    expect(created.map((c) => c.index)).toEqual([2]);
    expect(failed).toEqual(
      [
        [0, 'DI-A'],
        [1, 'DI-A'],
        [3, 'DI-C'],
      ].map(([index, code]) => ({
        index,
        code: 'CONFLICT',
        message: `External ID ${code} is already in use`,
      })),
    );
    expect((await driverOf('b')).name).toBe('Driver b');
    await expectOnly(['a', 'b', 'c']);
  });

  it('has an External ID in use, written with other capitals', async () => {
    await send([row('a', { code: 'DI-A_1' })]);
    const { id } = await driverOf('a');

    const { created, updated, failed } = await send([
      row('x', { code: 'di-a_1' }),
      row('b', { code: 'DI-B' }),
      row('y', { code: 'di-b' }),
      // Another ID: `_` stands for itself only.
      row('c', { code: 'DI-A-1' }),
      // Their own.
      { updateId: id, code: 'Di-A_1' },
    ]);

    expect(failed.map((f) => [f.index, f.code])).toEqual([
      [0, 'CONFLICT'],
      [2, 'CONFLICT'],
    ]);
    expect(created.map((c) => c.index)).toEqual([1, 3]);
    expect(updated.map((u) => u.index)).toEqual([4]);
    expect((await driverOf('a')).code).toBe('Di-A_1');
  });

  it('swaps its External ID with another driver', async () => {
    await send([row('a', { code: 'DI-A' }), row('b', { code: 'DI-B' })]);
    const [a, b] = [await driverOf('a'), await driverOf('b')];

    const { updated, failed } = await send([
      { updateId: a.id, code: 'DI-B' },
      { updateId: b.id, code: 'DI-A' },
    ]);

    expect(updated).toEqual([]);
    expect(failed.map((f) => f.code)).toEqual(['CONFLICT', 'CONFLICT']);
    expect((await driverOf('a')).code).toBe('DI-A');
    expect((await driverOf('b')).code).toBe('DI-B');
  });
});

describe('nobody is left half made', () => {
  it('when Supabase refuses a login', async () => {
    const log = captureLog();
    const createUser = supabase.auth.admin.createUser.bind(supabase.auth.admin);
    vi.spyOn(supabase.auth.admin, 'createUser').mockImplementation((attributes) =>
      createUser(attributes.email === mail('b') ? { ...attributes, id: 'not-a-uuid' } : attributes),
    );

    const { created, failed } = await send([
      row('a', { password: PASSWORD }),
      row('b', { password: PASSWORD }),
      row('c', { password: PASSWORD }),
    ]);

    expect(created.map((c) => c.index)).toEqual([0, 2]);
    expect(failed.map((f) => f.index)).toEqual([1]);
    await expectOnly(['a', 'c']);
    expect(JSON.stringify(failed) + log.join()).not.toContain(PASSWORD);
  });

  it('when a profile cannot be written', async () => {
    const log = captureLog();
    tap((text) => {
      if (/^INSERT INTO "public"\."users"/i.test(text)) throw new Error('refused by the test');
    });

    const { created, failed } = await send([
      row('a', { password: PASSWORD }),
      row('b', { password: PASSWORD }),
    ]);

    expect(created).toEqual([]);
    expect(failed).toEqual(
      [0, 1].map((index) => ({ index, code: 'INTERNAL', message: 'Could not save this driver' })),
    );
    await expectOnly([]);
    expect(log.join()).not.toContain(PASSWORD);
  });

  it('when the statement for all is refused because of one of them', async () => {
    captureLog();
    // Postgres has no NUL in a text; the schema lets it through.
    const { created, failed } = await send([row('a'), row('b', { name: 'bad\u0000name' }), row('c')]);

    expect(created.map((c) => c.index)).toEqual([0, 2]);
    expect(failed).toEqual([{ index: 1, code: 'INTERNAL', message: 'Could not save this driver' }]);
    await expectOnly(['a', 'c']);
  });
});

describe('the same rows twice', () => {
  const rows = ['a', 'b', 'c'].map((name) => row(name, { code: `DI-${name}` }));

  it('make nobody twice', async () => {
    await send(rows);
    const { created, failed } = await send(rows);
    expect(created).toEqual([]);
    expect(failed.map((f) => f.code)).toEqual(['CONFLICT', 'CONFLICT', 'CONFLICT']);
    await expectOnly(['a', 'b', 'c']);
  });

  it('nor when two operators send them at the same moment', async () => {
    captureLog();
    const answers = await Promise.all([send(rows), send(rows)]);
    expect(answers.flatMap((a) => a.created.map((c) => c.index)).sort()).toEqual([0, 1, 2]);
    await expectOnly(['a', 'b', 'c']);
  });
});

describe('who may, and how many', () => {
  it('lets operators and admins, and nobody else', async () => {
    expect((await send([row('a')], operator)).counts.created).toBe(1);
    expect((await send([row('b')], admin)).counts.created).toBe(1);
    expect((await post([row('c')], driver)).status).toBe(403);
    expect((await api.post('/api/users/drivers/import').send({ rows: [row('c')] })).status).toBe(401);
    await expectOnly(['a', 'b']);
  });

  it('takes 1 to 100 rows and no other keys', async () => {
    const tooMany = Array.from({ length: MAX_DRIVER_IMPORT_ROWS + 1 }, (_, i) => row(`m${i}`));
    expect((await post([])).status).toBe(400);
    expect((await post(tooMany)).status).toBe(400);
    const extra = await api
      .post('/api/users/drivers/import')
      .set(authHeader(operator))
      .send({ rows: [row('a')], role: 'admin' });
    expect(extra.status).toBe(400);
    await expectOnly([]);
  });

  it('sends as many statements for 100 rows as for 4, and at most 10 logins at once', async () => {
    // 2 changes and 2 new drivers, or 50 of each.
    const statementsOf = async (half: number) => {
      const tag = randomUUID().slice(0, 4);
      const old = await send(Array.from({ length: half }, (_, i) => row(`${tag}-old${i}`)));
      const rows = [
        ...old.created.map(({ id }, i) => ({ updateId: id, name: `Renamed ${i}`, code: `${tag}${i}` })),
        ...Array.from({ length: half }, (_, i) => row(`${tag}-new${i}`, { code: `${tag}n${i}` })),
      ];
      const sent: string[] = [];
      const spy = tap((text) => {
        if (!text.startsWith('SET extra_float_digits')) sent.push(text);
      });
      const { counts } = await send(rows);
      spy.mockRestore();
      expect(counts).toEqual({ requested: 2 * half, created: half, updated: half, failed: 0 });
      return sent.length;
    };

    const few = await statementsOf(2);

    const createUser = supabase.auth.admin.createUser.bind(supabase.auth.admin);
    let now = 0;
    let most = 0;
    vi.spyOn(supabase.auth.admin, 'createUser').mockImplementation(async (attributes) => {
      most = Math.max(most, (now += 1));
      try {
        return await createUser(attributes);
      } finally {
        now -= 1;
      }
    });
    expect(await statementsOf(MAX_DRIVER_IMPORT_ROWS / 2)).toBe(few);
    expect(most).toBe(10);
  });
});
