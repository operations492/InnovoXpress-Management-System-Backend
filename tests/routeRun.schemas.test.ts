import { describe, it, expect } from 'vitest';
import { statusBulkSchema } from '../src/schemas/consignment.schema.js';
import { MAX_ROUTE_BATCH } from '../src/schemas/bulkAssign.schema.js';
import { podBodySchema, pickupBatchSchema } from '../src/schemas/pod.schema.js';
import { labelsQuerySchema, MAX_LABEL_ORDERS } from '../src/schemas/documents.schema.js';

/*
 * Route Run request schemas: no database, no network.
 *
 * status-bulk, pickup-batch, labels.pdf and the scan fields on a single proof.
 */

const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);

/* ============================================================ status-bulk */

describe('statusBulkSchema', () => {
  it('accepts ids and a manual status', () => {
    const r = statusBulkSchema.safeParse({ consignmentIds: ['c1', 'c2'], status: 'AT_PICKUP' });
    expect(r.success).toBe(true);
  });

  it('accepts every manual target', () => {
    for (const status of ['EN_ROUTE_TO_PICKUP', 'AT_PICKUP', 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY']) {
      expect(statusBulkSchema.safeParse({ consignmentIds: ['c1'], status }).success, status).toBe(true);
    }
  });

  it('accepts an optional note and trims it', () => {
    const r = statusBulkSchema.safeParse({
      consignmentIds: ['c1'],
      status: 'EN_ROUTE_TO_PICKUP',
      note: '  route started  ',
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.note).toBe('route started');
  });

  it('rejects a note over 500 characters, like a single status change', () => {
    const r = statusBulkSchema.safeParse({
      consignmentIds: ['c1'],
      status: 'AT_PICKUP',
      note: 'x'.repeat(501),
    });
    expect(r.success).toBe(false);
  });

  it('rejects an empty list', () => {
    expect(statusBulkSchema.safeParse({ consignmentIds: [], status: 'AT_PICKUP' }).success).toBe(false);
  });

  it('accepts exactly the maximum', () => {
    expect(
      statusBulkSchema.safeParse({ consignmentIds: ids(MAX_ROUTE_BATCH), status: 'AT_PICKUP' }).success,
    ).toBe(true);
  });

  it('rejects more than the maximum', () => {
    expect(MAX_ROUTE_BATCH).toBe(1_000);
    expect(
      statusBulkSchema.safeParse({ consignmentIds: ids(MAX_ROUTE_BATCH + 1), status: 'AT_PICKUP' })
        .success,
    ).toBe(false);
  });

  it('rejects PICKED_UP and DELIVERED — those only happen through proof', () => {
    expect(statusBulkSchema.safeParse({ consignmentIds: ['c1'], status: 'PICKED_UP' }).success).toBe(false);
    expect(statusBulkSchema.safeParse({ consignmentIds: ['c1'], status: 'DELIVERED' }).success).toBe(false);
  });

  it('rejects the assignment states', () => {
    expect(statusBulkSchema.safeParse({ consignmentIds: ['c1'], status: 'ASSIGNED' }).success).toBe(false);
    expect(statusBulkSchema.safeParse({ consignmentIds: ['c1'], status: 'UNASSIGNED' }).success).toBe(
      false,
    );
  });

  it('rejects a missing status', () => {
    expect(statusBulkSchema.safeParse({ consignmentIds: ['c1'] }).success).toBe(false);
  });

  it('rejects unknown keys', () => {
    expect(
      statusBulkSchema.safeParse({ consignmentIds: ['c1'], status: 'AT_PICKUP', driverId: 'd1' }).success,
    ).toBe(false);
  });
});

/* =========================================================== pickup-batch */

describe('pickupBatchSchema', () => {
  /** Multipart text fields: everything is a string, `orders` is JSON. */
  const body = (orders: unknown, extra: Record<string, unknown> = {}) => ({
    signedByName: 'Warehouse Lead',
    orders: typeof orders === 'string' ? orders : JSON.stringify(orders),
    ...extra,
  });

  const order = (consignmentId: string, extra: Record<string, unknown> = {}) => ({
    consignmentId,
    itemCount: 2,
    scanCode: 'TCA-20261215-0001-001',
    scanMethod: 'SCANNED',
    ...extra,
  });

  it('parses the orders JSON string into an array', () => {
    const r = pickupBatchSchema.safeParse(body([order('a'), order('b', { scanMethod: 'KEYED' })]));
    expect(r.success, JSON.stringify(r.success ? null : r.error.issues)).toBe(true);
    if (!r.success) return;
    expect(Array.isArray(r.data.orders)).toBe(true);
    expect(r.data.orders).toHaveLength(2);
    expect(r.data.orders[0].consignmentId).toBe('a');
    expect(r.data.orders[0].scanMethod).toBe('SCANNED');
    expect(r.data.orders[1].scanMethod).toBe('KEYED');
    expect(r.data.orders[0].itemCount).toBe(2);
    expect(r.data.signedByName).toBe('Warehouse Lead');
  });

  it('accepts a per-order note and a batch note', () => {
    const r = pickupBatchSchema.safeParse(
      body([order('a', { note: 'one carton dented' })], { note: 'loaded at dock 4' }),
    );
    expect(r.success).toBe(true);
  });

  it('rejects text that is not JSON', () => {
    expect(pickupBatchSchema.safeParse(body('not json')).success).toBe(false);
  });

  it('rejects an empty list of orders', () => {
    expect(pickupBatchSchema.safeParse(body([])).success).toBe(false);
  });

  it('rejects more orders than the maximum', () => {
    const many = Array.from({ length: MAX_ROUTE_BATCH + 1 }, (_, i) => order(`c${i}`));
    expect(pickupBatchSchema.safeParse(body(many)).success).toBe(false);
  });

  it('rejects the same consignment twice', () => {
    expect(pickupBatchSchema.safeParse(body([order('a'), order('a')])).success).toBe(false);
  });

  it('rejects a scan method it does not know', () => {
    expect(pickupBatchSchema.safeParse(body([order('a', { scanMethod: 'GUESSED' })])).success).toBe(
      false,
    );
  });

  it('rejects an order with no scan code', () => {
    const noCode = { consignmentId: 'a', itemCount: 2, scanMethod: 'SCANNED' };
    expect(pickupBatchSchema.safeParse(body([noCode])).success).toBe(false);
    expect(pickupBatchSchema.safeParse(body([order('a', { scanCode: '' })])).success).toBe(false);
  });

  it('rejects a scan code over 200 characters', () => {
    expect(
      pickupBatchSchema.safeParse(body([order('a', { scanCode: 'X'.repeat(201) })])).success,
    ).toBe(false);
  });

  it('rejects an item count of zero', () => {
    expect(pickupBatchSchema.safeParse(body([order('a', { itemCount: 0 })])).success).toBe(false);
  });

  it('rejects unknown keys at the top level', () => {
    expect(pickupBatchSchema.safeParse(body([order('a')], { driverId: 'd1' })).success).toBe(false);
  });

  it('rejects unknown keys inside an order', () => {
    expect(pickupBatchSchema.safeParse(body([order('a', { status: 'PICKED_UP' })])).success).toBe(
      false,
    );
  });
});

/* ============================================================= labels.pdf */

describe('labelsQuerySchema', () => {
  it('splits a comma-separated list, keeping the given order', () => {
    const r = labelsQuerySchema.safeParse({ ids: 'c3,c1,c2' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.ids).toEqual(['c3', 'c1', 'c2']);
  });

  it('drops blanks and repeats, keeping the first occurrence', () => {
    const r = labelsQuerySchema.safeParse({ ids: 'b, a ,b,,a, ,c,' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.ids).toEqual(['b', 'a', 'c']);
  });

  it('rejects no ids', () => {
    expect(labelsQuerySchema.safeParse({ ids: '' }).success).toBe(false);
    expect(labelsQuerySchema.safeParse({ ids: ' , ,' }).success).toBe(false);
    expect(labelsQuerySchema.safeParse({}).success).toBe(false);
  });

  it('takes a route id instead, which has no limit on its orders', () => {
    const r = labelsQuerySchema.safeParse({ routeId: ' cmroute1 ' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).toEqual({ routeId: 'cmroute1' });

    expect(labelsQuerySchema.safeParse({ routeId: ' ' }).success).toBe(false);
  });

  it('rejects ids and a route id together', () => {
    const r = labelsQuerySchema.safeParse({ ids: 'a', routeId: 'cmroute1' });
    expect(r.success).toBe(false);
    // Under a field, because the API's answer lists field errors only.
    if (!r.success) expect(r.error.flatten().fieldErrors.ids).toEqual(['Give either ids or routeId']);
  });

  it(`accepts ${MAX_LABEL_ORDERS} ids`, () => {
    expect(labelsQuerySchema.safeParse({ ids: ids(MAX_LABEL_ORDERS).join(',') }).success).toBe(true);
  });

  it(`rejects ${MAX_LABEL_ORDERS + 1} ids`, () => {
    expect(labelsQuerySchema.safeParse({ ids: ids(MAX_LABEL_ORDERS + 1).join(',') }).success).toBe(
      false,
    );
  });

  it('counts after removing repeats', () => {
    // One segment over the cap, but only MAX_LABEL_ORDERS distinct ids.
    const r = labelsQuerySchema.safeParse({ ids: [...ids(MAX_LABEL_ORDERS), 'c0'].join(',') });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.ids).toHaveLength(MAX_LABEL_ORDERS);
  });

  it('rejects unknown keys', () => {
    expect(labelsQuerySchema.safeParse({ ids: 'a', format: 'zpl' }).success).toBe(false);
  });
});

/* ======================================================== single proof scan */

describe('podBodySchema scan fields', () => {
  it('still accepts a body with no scan at all (older app builds)', () => {
    expect(podBodySchema.safeParse({}).success).toBe(true);
    expect(podBodySchema.safeParse({ signedByName: 'Sana', itemCount: '3' }).success).toBe(true);
  });

  it('accepts a scan code with a method', () => {
    const r = podBodySchema.safeParse({ scanCode: ' TCA-20261215-0001-002 ', scanMethod: 'SCANNED' });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.scanCode).toBe('TCA-20261215-0001-002');
      expect(r.data.scanMethod).toBe('SCANNED');
    }
  });

  it('accepts a typed-in code', () => {
    expect(podBodySchema.safeParse({ scanCode: 'TCA-20261215-0001', scanMethod: 'KEYED' }).success).toBe(
      true,
    );
  });

  it('rejects a scan method without a scan code', () => {
    expect(podBodySchema.safeParse({ scanMethod: 'SCANNED' }).success).toBe(false);
    expect(podBodySchema.safeParse({ scanMethod: 'KEYED' }).success).toBe(false);
  });

  it('rejects an unknown scan method', () => {
    expect(podBodySchema.safeParse({ scanCode: 'ABC', scanMethod: 'GUESSED' }).success).toBe(false);
  });

  it('rejects an empty or over-long scan code', () => {
    expect(podBodySchema.safeParse({ scanCode: '   ' }).success).toBe(false);
    expect(podBodySchema.safeParse({ scanCode: 'X'.repeat(201) }).success).toBe(false);
  });
});
