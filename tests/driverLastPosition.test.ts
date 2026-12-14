import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

/*
 * GET /api/drivers/:id/last-position — no database. The prisma stand-in answers
 * only `$queryRaw` (with rows set per test) and throws on anything else, so the
 * endpoint is proven to be one plain read with no routing engine behind it.
 */
const db = vi.hoisted(() => ({
  rows: [] as unknown[],
  calls: [] as unknown[][],
}));

vi.mock('../src/config/prisma.js', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === '$queryRaw') {
          return async (...args: unknown[]) => {
            db.calls.push(args);
            return db.rows;
          };
        }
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
        driverId: role === 'driver' ? 'd-self' : null,
      } as NonNullable<Request['user']>;
      next();
    },
  };
});

import supertest from 'supertest';
import app from '../src/app.js';

const api = supertest(app);
const PATH = '/api/drivers/d1/last-position';
const TWO_DAYS_AGO = new Date(Date.now() - 47 * 3_600_000);

beforeEach(() => {
  db.rows = [];
  db.calls = [];
});

describe('GET /api/drivers/:id/last-position', () => {
  it('needs a signed-in caller', async () => {
    expect((await api.get(PATH)).status).toBe(401);
  });

  it('is not for drivers', async () => {
    expect((await api.get(PATH).set('x-test-role', 'driver')).status).toBe(403);
    expect(db.calls).toHaveLength(0);
  });

  it('returns the last known position however old it is', async () => {
    db.rows = [
      {
        driverId: 'd1', name: 'DRV_PAPA', lat: 43.59, lng: -79.64,
        accuracyM: 12, speedMps: 0, headingDeg: 180, recordedAt: TWO_DAYS_AGO,
      },
    ];
    const res = await api.get(PATH).set('x-test-role', 'operator');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: {
        driverId: 'd1', name: 'DRV_PAPA', lat: 43.59, lng: -79.64,
        accuracyM: 12, speedMps: 0, headingDeg: 180, recordedAt: TWO_DAYS_AGO.toISOString(),
      },
    });
    // One query, bound to this driver.
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0]).toContain('d1');
  });

  it('answers data: null for a driver who never reported', async () => {
    db.rows = [
      {
        driverId: 'd1', name: 'DRV_PAPA', lat: null, lng: null,
        accuracyM: null, speedMps: null, headingDeg: null, recordedAt: null,
      },
    ];
    const res = await api.get(PATH).set('x-test-role', 'operator');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: null });
  });

  it('404s an unknown driver', async () => {
    db.rows = [];
    expect((await api.get(PATH).set('x-test-role', 'admin')).status).toBe(404);
  });
});
