import { describe, it, expect, vi, afterAll } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

/*
 * /api/alerts gates — no database. Every request here is stopped by the role
 * gate or by Zod before any query, and the prisma stand-in throws on any use,
 * so a request that slipped through would fail loudly (and afterAll checks it).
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

afterAll(() => {
  expect(db.touched).toBe(0);
});

describe('/api/alerts access', () => {
  it('needs a signed-in caller', async () => {
    expect((await api.get('/api/alerts')).status).toBe(401);
    expect((await api.get('/api/alerts/updates')).status).toBe(401);
  });

  it.each([
    ['get', '/api/alerts'],
    ['get', '/api/alerts/updates'],
    ['post', '/api/alerts/check'],
    ['post', '/api/alerts/a1/claim'],
    ['get', '/api/alerts/consignment/c1/events'],
  ] as const)('refuses a driver: %s %s', async (method, path) => {
    expect((await api[method](path).set('x-test-role', 'driver')).status).toBe(403);
  });
});

describe('/api/alerts bodies', () => {
  const post = (path: string, body: unknown) =>
    api.post(path).set('x-test-role', 'operator').send(body as object);

  it('snooze takes 15, 30 or 60 minutes only', async () => {
    expect((await post('/api/alerts/a1/snooze', { minutes: 10 })).status).toBe(400);
    expect((await post('/api/alerts/a1/snooze', {})).status).toBe(400);
  });

  it('dismiss needs a real reason', async () => {
    expect((await post('/api/alerts/a1/dismiss', { reason: ' x ' })).status).toBe(400);
    expect((await post('/api/alerts/a1/dismiss', {})).status).toBe(400);
  });

  it('rejects unknown keys', async () => {
    expect((await post('/api/alerts/a1/snooze', { minutes: 15, until: 'never' })).status).toBe(400);
    expect((await post('/api/alerts/a1/dismiss', { reason: 'fine', status: 'RESOLVED' })).status).toBe(400);
  });
});
