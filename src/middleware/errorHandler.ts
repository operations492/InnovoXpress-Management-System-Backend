import type { Request, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { MulterError } from 'multer';
import { z, ZodError } from 'zod';
import { AppError } from '../utils/httpError.js';

/** Postgres SQLSTATE for an EXCLUDE constraint violation. */
const EXCLUSION_VIOLATION = '23P01';

/*
 * The one exclusion constraint in the schema is rate_card_clients_no_overlap:
 * one active rate card per customer per day. The service pre-checks it and
 * answers with a friendlier 409 naming the card; this is the backstop for the
 * race the pre-check cannot close.
 *
 * Through @prisma/adapter-pg the violation arrives in one of two shapes. A model
 * query rethrows the adapter's own DriverAdapterError untouched, because Prisma
 * has no P-code for a bare `postgres` error kind. A raw query wraps the same
 * error in a P2010 under `meta.driverAdapterError`. Either way the SQLSTATE is
 * on `cause.originalCode`.
 */
function isExclusionViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;

  const adapterCode = (e: unknown): unknown =>
    typeof e === 'object' && e !== null
      ? (e as { cause?: { originalCode?: unknown } }).cause?.originalCode
      : undefined;

  if ((err as { name?: unknown }).name === 'DriverAdapterError') {
    return adapterCode(err) === EXCLUSION_VIOLATION;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2010') {
    const meta = err.meta as { driverAdapterError?: unknown } | undefined;
    return adapterCode(meta?.driverAdapterError) === EXCLUSION_VIOLATION;
  }
  return false;
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (err instanceof AppError) {
    return res
      .status(err.status)
      .json({ error: { code: err.code, message: err.message, details: err.details } });
  }

  // Multer throws its own error type, which would otherwise fall through to the
  // 500 branch and report an oversized upload as a server fault.
  if (err instanceof MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'That file is too large' },
      });
    }
    return res.status(400).json({
      error: {
        code: 'BAD_REQUEST',
        message: `Upload rejected: ${err.message}`,
        details: { field: err.field, code: err.code },
      },
    });
  }

  if (err instanceof ZodError) {
    return res.status(400).json({
      error: {
        code: 'BAD_REQUEST',
        message: 'Validation failed',
        details: z.flattenError(err).fieldErrors,
      },
    });
  }

  // Checked before the known-request branch because one of its shapes is a P2010.
  if (isExclusionViolation(err)) {
    return res.status(409).json({
      error: {
        code: 'CONFLICT',
        message: 'This customer already has an active rate card for these dates.',
      },
    });
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      // `target` is an array from most drivers and a string from some; never
      // let formatting the error throw inside the error handler.
      const raw = err.meta?.target;
      const target = Array.isArray(raw) ? raw.join(', ') : typeof raw === 'string' ? raw : 'field';
      return res
        .status(409)
        .json({ error: { code: 'CONFLICT', message: `Duplicate value for ${target}` } });
    }
    if (err.code === 'P2025') {
      return res
        .status(404)
        .json({ error: { code: 'NOT_FOUND', message: 'Record not found' } });
    }
    if (err.code === 'P2003') {
      return res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'Related record does not exist (foreign key)',
        },
      });
    }
    // Write conflict / deadlock — the caller can safely retry.
    if (err.code === 'P2034') {
      return res.status(409).json({
        error: {
          code: 'CONFLICT',
          message: 'Write conflict, please retry',
        },
      });
    }
    // Transaction timed out or was closed.
    if (err.code === 'P2028') {
      return res.status(503).json({
        error: {
          code: 'TRANSACTION_TIMEOUT',
          message: 'The operation took too long, please retry',
        },
      });
    }
  }

  console.error('Unhandled error:', err);
  return res
    .status(500)
    .json({ error: { code: 'INTERNAL', message: 'Internal server error' } });
}
