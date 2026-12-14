import { describe, it, expect, vi, afterAll } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

/*
 * Who may reach finance. No database and no Supabase: the token check is
 * replaced by a header naming the caller's role, and Prisma is a Proxy that
 * throws (and counts) on any access. Every request below is decided by a role
 * gate or a Zod validator before a controller runs, so a DB touch shows up as a
 * 500 here and as a non-zero count at the end.
 */
const db = vi.hoisted(() => ({ touched: 0 }));

vi.mock('../src/config/prisma.js', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        db.touched += 1;
        throw new Error(`DB touched: prisma.${String(prop)}`);
      },
    },
  ),
}));

vi.mock('../src/middleware/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/middleware/auth.js')>();
  return {
    ...actual,
    authenticate: (req: Request, res: Response, next: NextFunction): void => {
      const role = req.header('x-test-role');
      if (role !== 'admin' && role !== 'operator' && role !== 'driver') {
        res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'test: no role' } });
        return;
      }
      req.user = {
        id: `test-${role}`,
        email: `${role}@test.innovoxpress.local`,
        role,
        active: true,
        driverId: null,
      } as NonNullable<Request['user']>;
      next();
    },
  };
});

import supertest from 'supertest';
import app from '../src/app.js';

const api = supertest(app);

type Method = 'get' | 'post' | 'patch';
type Role = 'admin' | 'operator' | 'driver';

function send(method: Method, path: string, role: Role, body?: object) {
  const req = api[method](path).set('x-test-role', role);
  return body === undefined ? req : req.send(body);
}

afterAll(() => {
  expect(db.touched).toBe(0);
});

const ADMIN_ONLY: Array<[Method, string]> = [
  ['get', '/api/rate-cards'],
  ['get', '/api/rate-cards/x'],
  ['post', '/api/rate-cards/x/quote'],
  ['get', '/api/rate-cards/x/rates'],
  ['get', '/api/rate-cards/x/services'],
  ['get', '/api/zone-lists'],
  ['get', '/api/zone-lists/x/zones/y'],
  ['get', '/api/invoices'],
  ['get', '/api/invoices/settings'],
  ['post', '/api/invoices/preview'],
  ['post', '/api/invoices'],
  ['get', '/api/invoices/x'],
  ['patch', '/api/invoices/x/lines/y'],
  ['get', '/api/quote-reports/saved'],
  ['get', '/api/clients'],
  ['get', '/api/clients/x'],
];

describe('finance is admin-only', () => {
  it.each(ADMIN_ONLY)('%s %s → 403 for an operator', async (method, path) => {
    const res = await send(method, path, 'operator', method === 'get' ? undefined : {});
    expect(res.status).toBe(403);
  });

  it.each(ADMIN_ONLY)('%s %s → 403 for a driver', async (method, path) => {
    const res = await send(method, path, 'driver', method === 'get' ? undefined : {});
    expect(res.status).toBe(403);
  });

  // An admin passes the gate and is stopped by the validator, never the DB.
  it.each<[Method, string, object]>([
    ['post', '/api/rate-cards/x/quote', {}],
    ['post', '/api/invoices/preview', {}],
    ['patch', '/api/invoices/x/lines/y', { bogus: 1 }],
  ])('%s %s → an admin passes the gate (400 from validation)', async (method, path, body) => {
    const res = await send(method, path, 'admin', body);
    expect(res.status).toBe(400);
  });
});

describe('operators keep quoting', () => {
  it.each<[Method, string, object | undefined]>([
    ['post', '/api/quotes/calculate', {}],
    ['post', '/api/consignments/x/quotes', {}],
    ['post', '/api/clients/quick', {}],
    ['get', '/api/clients/search', undefined],
    ['get', '/api/clients/search?q=a', undefined],
  ])('%s %s → 400 for an operator, not 403', async (method, path, body) => {
    const res = await send(method, path, 'operator', body);
    expect(res.status).toBe(400);
  });
});
