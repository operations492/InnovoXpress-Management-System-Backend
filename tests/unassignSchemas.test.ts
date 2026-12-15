import { describe, it, expect } from 'vitest';
import { bulkUnassignSchema } from '../src/schemas/consignment.schema.js';
import { MAX_BULK_ASSIGN } from '../src/schemas/bulkAssign.schema.js';
import { recalculateSchema, reorderRouteSchema } from '../src/schemas/route.schema.js';

/* Request schemas for bulk unassign and route recalculation: no database, no network. */

describe('bulkUnassignSchema', () => {
  it('accepts a single id', () => {
    expect(bulkUnassignSchema.safeParse({ consignmentIds: ['c1'] }).success).toBe(true);
  });

  it('accepts exactly the maximum', () => {
    const ids = Array.from({ length: MAX_BULK_ASSIGN }, (_, i) => `c${i}`);
    expect(bulkUnassignSchema.safeParse({ consignmentIds: ids }).success).toBe(true);
  });

  it('rejects an empty list', () => {
    expect(bulkUnassignSchema.safeParse({ consignmentIds: [] }).success).toBe(false);
  });

  it('rejects unknown keys, including a driver id', () => {
    expect(bulkUnassignSchema.safeParse({ consignmentIds: ['c1'], driverId: 'd1' }).success).toBe(
      false,
    );
  });

  it('rejects more than the maximum', () => {
    const ids = Array.from({ length: MAX_BULK_ASSIGN + 1 }, (_, i) => `c${i}`);
    expect(bulkUnassignSchema.safeParse({ consignmentIds: ids }).success).toBe(false);
  });
});

describe('recalculateSchema', () => {
  it('accepts { version: 1 }', () => {
    expect(recalculateSchema.safeParse({ version: 1 }).success).toBe(true);
  });

  it('rejects version 0', () => {
    expect(recalculateSchema.safeParse({ version: 0 }).success).toBe(false);
  });

  it('rejects a string version', () => {
    expect(recalculateSchema.safeParse({ version: '1' }).success).toBe(false);
  });

  it('rejects unknown keys', () => {
    expect(recalculateSchema.safeParse({ version: 1, force: true }).success).toBe(false);
  });
});

describe('reorderRouteSchema', () => {
  it('accepts recalculate: true', () => {
    const r = reorderRouteSchema.safeParse({
      consignmentIds: ['a', 'b'],
      version: 1,
      recalculate: true,
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.recalculate).toBe(true);
  });

  it('still accepts a body without recalculate', () => {
    expect(reorderRouteSchema.safeParse({ consignmentIds: ['a', 'b'], version: 1 }).success).toBe(
      true,
    );
  });
});
