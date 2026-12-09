/*
 * Pure unit test of the error handler's mapping of a Postgres exclusion
 * violation (23P01, the one-active-card-per-customer-per-day backstop). No
 * database, no app: the handler is called directly with a stub response.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { errorHandler } from '../src/middleware/errorHandler.js';

type Captured = { status?: number; body?: unknown };

function run(err: unknown): Captured {
  const captured: Captured = {};
  const res = {
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(body: unknown) {
      captured.body = body;
      return this;
    },
  } as unknown as Response;
  errorHandler(err, {} as Request, res, (() => undefined) as NextFunction);
  return captured;
}

function adapterError(originalCode: string): Error {
  const e = new Error('db error') as Error & { cause: unknown };
  e.name = 'DriverAdapterError';
  e.cause = { kind: 'postgres', code: originalCode, originalCode, originalMessage: 'conflict' };
  return e;
}

function knownError(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: 'test', meta });
}

const CONFLICT = {
  error: {
    code: 'CONFLICT',
    message: 'This customer already has an active rate card for these dates.',
  },
};

describe('errorHandler: exclusion violation (23P01)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('maps a DriverAdapterError carrying 23P01 to 409', () => {
    expect(run(adapterError('23P01'))).toEqual({ status: 409, body: CONFLICT });
  });

  it('maps a P2010 whose driverAdapterError carries 23P01 to 409', () => {
    const err = knownError('P2010', { driverAdapterError: adapterError('23P01') });
    expect(run(err)).toEqual({ status: 409, body: CONFLICT });
  });

  it('leaves a DriverAdapterError with another code as a 500', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(run(adapterError('23505')).status).toBe(500);
  });

  it('leaves a P2010 with another code, or no adapter error, as a 500', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(run(knownError('P2010', { driverAdapterError: adapterError('42P01') })).status).toBe(500);
    expect(run(knownError('P2010')).status).toBe(500);
  });

  it('keeps the existing Prisma mappings', () => {
    expect(run(knownError('P2002', { target: ['code'] }))).toEqual({
      status: 409,
      body: { error: { code: 'CONFLICT', message: 'Duplicate value for code' } },
    });
    expect(run(knownError('P2025')).status).toBe(404);
    expect(run(knownError('P2003')).status).toBe(400);
  });
});
