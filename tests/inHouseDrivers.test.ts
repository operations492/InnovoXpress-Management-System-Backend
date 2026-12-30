import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { env } from '../src/config/env.js';
import { DRIVER_DOCS_BUCKET, supabase } from '../src/config/supabase.js';
import { DEFAULT_DRIVER_PASSWORD } from '../src/constants/drivers.js';
import {
  api,
  authHeader,
  ensureConsoleUser,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  TEST_DOMAIN,
  type Reference,
} from './helpers/api.js';
import { PNG_1X1 } from './helpers/files.js';

/**
 * In-house drivers and the vehicle inspection form, the default-password flag, and
 * what an operator may do on the Drivers page. Everybody made here has an email that
 * starts with `ih-`.
 */

let ref: Reference;
let admin: string;
let operator: string;
let driver: string;

const PASSWORD = 'Typed-By-Ops-1';
const mail = (name: string) => `ih-${name}@${TEST_DOMAIN}`;

async function newDriver(name: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await api
    .post('/api/users/drivers')
    .set(authHeader(operator))
    .send({ name, mobile: '905 555 0100', email: mail(name), password: PASSWORD, ...over });
  expect(res.status).toBe(201);
  return res.body.driverId;
}
const patch = (id: string, body: object, token = operator) =>
  api.patch(`/api/drivers/${id}`).set(authHeader(token)).send(body);
const detail = async (id: string) =>
  (await api.get(`/api/drivers/${id}`).set(authHeader(operator))).body;
const listed = async (id: string) =>
  (await api.get('/api/drivers').set(authHeader(operator))).body.data.find(
    (d: { id: string }) => d.id === id,
  );

const authClient = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
async function signIn(name: string, password = PASSWORD): Promise<string> {
  const { data } = await authClient.auth.signInWithPassword({ email: mail(name), password });
  return data.session!.access_token;
}
const me = async (token: string) =>
  (await api.get('/api/auth/me').set(authHeader(token))).body.user;

async function wipe() {
  const mine = { startsWith: 'ih-' };
  await prisma.user.deleteMany({ where: { email: mine } });
  const { data } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
  for (const u of data.users) {
    if (u.email?.startsWith('ih-')) await supabase.auth.admin.deleteUser(u.id);
  }
  await prisma.driver.deleteMany({ where: { email: mine } });
}

beforeAll(async () => {
  ref = await seedReference();
  admin = await getToken();
  operator = (
    await ensureConsoleUser({ email: `ops-ih@${TEST_DOMAIN}`, name: 'Ops IH', role: 'operator' })
  ).token;
  driver = await getDriverToken(ref.driverId);
});

beforeEach(wipe);
afterEach(() => vi.restoreAllMocks());
afterAll(wipe);

describe('the vehicle inspection form on GET /api/auth/me', () => {
  it('is there for an in-house driver only, and goes when they are switched back', async () => {
    const id = await newDriver('own', { inHouse: true });
    await newDriver('normal');
    const [own, normal] = [await signIn('own'), await signIn('normal')];

    expect(env.INSPECTION_FORM_URL).toMatch(/^https:\/\/script\.google\.com\//);
    expect((await me(own)).driver.inspectionUrl).toBe(env.INSPECTION_FORM_URL);
    expect((await me(normal)).driver.inspectionUrl).toBeNull();

    expect((await patch(id, { inHouse: false })).status).toBe(200);
    expect((await me(own)).driver.inspectionUrl).toBeNull();
  });

  it('is hidden for everyone when no address is set', async () => {
    await newDriver('own', { inHouse: true });
    const own = await signIn('own');
    const before = env.INSPECTION_FORM_URL;
    env.INSPECTION_FORM_URL = '';
    try {
      expect((await me(own)).driver.inspectionUrl).toBeNull();
    } finally {
      env.INSPECTION_FORM_URL = before;
    }
  });

  it('is not for staff, also not for a driver who was promoted', async () => {
    for (const token of [operator, admin]) expect((await me(token)).driver).toBeNull();

    const id = await newDriver('own', { inHouse: true });
    const login = await prisma.user.findUniqueOrThrow({ where: { driverId: id } });
    const promoted = await api
      .patch(`/api/users/${login.id}`)
      .set(authHeader(admin))
      .send({ role: 'operator', password: 'Typed-By-Admin-1' });
    expect(promoted.status).toBe(200);
    expect(await me(await signIn('own', 'Typed-By-Admin-1'))).toMatchObject({
      role: 'operator',
      driver: { id, inspectionUrl: null },
    });
  });
});

describe('PATCH /api/drivers/:id', () => {
  it('lets an operator mark a driver in-house, and the roster shows it', async () => {
    const id = await newDriver('a');
    expect(await listed(id)).toMatchObject({ inHouse: false, email: mail('a') });

    const res = await patch(id, { inHouse: true });
    expect(res.status).toBe(200);
    expect(res.body.inHouse).toBe(true);
    expect((await listed(id)).inHouse).toBe(true);
    expect((await patch(id, { inHouse: 'yes' })).status).toBe(400);
  });

  it('refuses a driver, for themselves too', async () => {
    expect((await patch(ref.driverId, { inHouse: true }, driver)).status).toBe(403);
    expect((await detail(ref.driverId)).inHouse).toBe(false);
  });

  it('stores a blank External ID as none, for any number of drivers', async () => {
    const [a, b] = [await newDriver('a', { code: 'IH-A' }), await newDriver('b', { code: ' ' })];
    expect((await detail(a)).code).toBe('IH-A');
    expect((await detail(b)).code).toBeNull();

    expect((await patch(a, { code: '' })).body.code).toBeNull();
    expect((await patch(b, { code: '  ' })).body.code).toBeNull();
    expect((await patch(b, { code: ' IH-B ' })).body.code).toBe('IH-B');
    expect((await patch(a, { code: 'IH-B' })).status).toBe(409);
  });

  it('refuses an External ID another driver has, as adding a driver does, and says so', async () => {
    await newDriver('a', { code: 'IH-A' });
    const b = await newDriver('b', { code: 'IH-B' });

    for (const code of ['IH-A', 'ih-a']) {
      const added = await api
        .post('/api/users/drivers')
        .set(authHeader(operator))
        .send({ name: 'c', mobile: '1', email: mail('c'), password: PASSWORD, code });
      for (const res of [added, await patch(b, { code })]) {
        expect(res.status).toBe(409);
        expect(res.body.error.message).toBe('That External ID is already in use');
      }
    }
    expect((await patch(b, { code: 'ih-b' })).body.code).toBe('ih-b');
  });

  it('lets an operator deactivate and reactivate, which is how a driver leaves', async () => {
    const id = await newDriver('a');
    expect((await patch(id, { active: false })).body.active).toBe(false);
    expect((await patch(id, { active: true })).body.active).toBe(true);
  });
});

describe('deleting a driver', () => {
  it('is not possible, for anybody', async () => {
    const id = await newDriver('a');
    for (const path of [`/api/drivers/${id}`, `/api/users/drivers/${id}`]) {
      expect((await api.delete(path).set(authHeader(admin))).status).toBe(404);
      expect([403, 404]).toContain((await api.delete(path).set(authHeader(operator))).status);
    }
    expect(await detail(id)).toMatchObject({ id, active: true, login: { email: mail('a') } });
  });

  it('nor by deleting their login, which keeps the driver', async () => {
    const id = await newDriver('a', { password: DEFAULT_DRIVER_PASSWORD });
    const { login } = await detail(id);
    expect((await api.delete(`/api/users/${login.id}`).set(authHeader(admin))).status).toBe(200);
    expect(await detail(id)).toMatchObject({ id, login: null, defaultPassword: false });
    expect(await listed(id)).toMatchObject({ loginEmail: null, defaultPassword: false });
  });
});

describe('documents', () => {
  const doc = (id: string, kind: string) => `/api/drivers/${id}/documents/${kind}`;

  it('can be added and removed by an operator, not by a driver', async () => {
    const id = await newDriver('a');
    const attach = (token: string) =>
      api.post(doc(id, 'id-card')).set(authHeader(token)).attach('file', PNG_1X1, 'card.png');

    expect((await attach(driver)).status).toBe(403);
    expect((await attach(operator)).status).toBe(200);
    expect(await detail(id)).toMatchObject({ hasIdCard: true, idCardUrl: expect.any(String) });

    const remove = (token: string) => api.delete(doc(id, 'id-card')).set(authHeader(token));
    expect((await remove(driver)).status).toBe(403);
    expect((await remove(operator)).status).toBe(200);
    expect(await detail(id)).toMatchObject({ hasIdCard: false, idCardUrl: null });
  });

  it('are signed in one call for a whole roster', async () => {
    const ids = [await newDriver('a'), await newDriver('b'), await newDriver('c')];
    for (const id of ids.slice(0, 2)) {
      const res = await api
        .post(doc(id, 'photo'))
        .set(authHeader(operator))
        .attach('file', PNG_1X1, 'me.png');
      expect(res.status).toBe(200);
    }
    const bucket = Object.getPrototypeOf(supabase.storage.from(DRIVER_DOCS_BUCKET));
    const many = vi.spyOn(bucket, 'createSignedUrls');
    const one = vi.spyOn(bucket, 'createSignedUrl');

    for (const path of ['/api/drivers', '/api/map/drivers']) {
      many.mockClear();
      const { body } = await api.get(path).set(authHeader(operator));
      const urls = ids.map(
        (id) => body.data.find((d: { id: string }) => d.id === id).photoUrl as string | null,
      );
      expect(urls).toEqual([expect.any(String), expect.any(String), null]);
      expect(urls[0]).not.toBe(urls[1]);
      expect(many).toHaveBeenCalledTimes(1);
      expect(one).not.toHaveBeenCalled();
    }
  });
});

describe('the default-password flag', () => {
  it('follows every way a password is set', async () => {
    const id = await newDriver('a', { password: DEFAULT_DRIVER_PASSWORD });
    const expectFlag = async (flag: boolean) => {
      expect((await listed(id)).defaultPassword).toBe(flag);
      expect((await detail(id)).defaultPassword).toBe(flag);
    };
    await expectFlag(true);

    const setPassword = (password: string) =>
      api.post(`/api/users/drivers/${id}/password`).set(authHeader(operator)).send({ password });
    expect((await setPassword(PASSWORD)).status).toBe(200);
    await expectFlag(false);
    expect((await setPassword(DEFAULT_DRIVER_PASSWORD)).status).toBe(200);
    await expectFlag(true);

    // Another change of the login leaves it alone; the admin's own password edit does not.
    const { login } = await detail(id);
    const edit = (body: object) =>
      api.patch(`/api/users/${login.id}`).set(authHeader(admin)).send(body);
    expect((await edit({ name: 'Renamed' })).status).toBe(200);
    await expectFlag(true);
    expect((await edit({ password: 'Typed-By-Admin-1' })).status).toBe(200);
    await expectFlag(false);
  });

  it('is never true for staff: the default password cannot open a staff account', async () => {
    const id = await newDriver('a', { password: DEFAULT_DRIVER_PASSWORD });
    const { login } = await detail(id);
    const edit = (body: object) =>
      api.patch(`/api/users/${login.id}`).set(authHeader(admin)).send(body);

    // Neither with the promotion, nor later.
    expect((await edit({ role: 'admin', password: DEFAULT_DRIVER_PASSWORD })).status).toBe(400);
    expect((await me(await signIn('a', DEFAULT_DRIVER_PASSWORD))).role).toBe('driver');
    expect((await edit({ role: 'operator', password: 'Typed-By-Admin-1' })).status).toBe(200);
    expect((await edit({ password: DEFAULT_DRIVER_PASSWORD })).status).toBe(400);
    expect((await listed(id)).defaultPassword).toBe(false);
  });
});
