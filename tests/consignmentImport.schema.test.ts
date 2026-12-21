import { describe, it, expect } from 'vitest';
import {
  MAX_IMPORT_ROWS,
  importConsignmentsSchema,
} from '../src/schemas/consignment.schema.js';

// Database-free: only the request envelope. Each row is validated by the
// service, one at a time, so a bad row fails alone instead of failing the batch.

function rows(n: number): unknown[] {
  return Array.from({ length: n }, () => ({}));
}

describe('importConsignmentsSchema', () => {
  it('accepts one row', () => {
    expect(importConsignmentsSchema.safeParse({ rows: [{}] }).success).toBe(true);
  });

  it('rejects an empty list', () => {
    expect(importConsignmentsSchema.safeParse({ rows: [] }).success).toBe(false);
  });

  it('accepts exactly MAX_IMPORT_ROWS rows', () => {
    expect(importConsignmentsSchema.safeParse({ rows: rows(MAX_IMPORT_ROWS) }).success).toBe(
      true,
    );
  });

  it('rejects MAX_IMPORT_ROWS + 1 rows', () => {
    expect(
      importConsignmentsSchema.safeParse({ rows: rows(MAX_IMPORT_ROWS + 1) }).success,
    ).toBe(false);
  });

  it('rejects an unknown top-level key', () => {
    expect(importConsignmentsSchema.safeParse({ rows: [{}], extra: 1 }).success).toBe(false);
  });

  it('rejects a missing rows', () => {
    expect(importConsignmentsSchema.safeParse({}).success).toBe(false);
  });
});
