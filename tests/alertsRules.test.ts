import { describe, it, expect } from 'vitest';
import {
  wantedAlerts,
  lateMinutesFor,
  type OrderSnap,
  type DriverSnap,
} from '../src/modules/alerts/alerts.rules.js';
import { planSweep, stableJson, type OpenAlertRow } from '../src/modules/alerts/alerts.evaluate.js';

// Pure rules: no database, a fixed "now".
const NOW = new Date('2026-12-12T15:00:00.000Z');
const at = (min: number) => new Date(NOW.getTime() + min * 60_000);

function order(p: Partial<OrderSnap> = {}): OrderSnap {
  return {
    id: 'c1',
    status: 'UNASSIGNED',
    driverId: null,
    pickupAfter: at(30),
    pickupBefore: at(60),
    deliverBefore: at(180),
    ...p,
  };
}

function driver(p: Partial<DriverSnap> = {}): DriverSnap {
  return { driverId: 'd1', orderIds: ['c1'], lastPositionAt: at(-1), lastTapAt: at(-30), ...p };
}

const rules = (orders: OrderSnap[], drivers: DriverSnap[] = []) =>
  wantedAlerts({ orders, drivers }, NOW).map((w) => `${w.rule}:${w.severity}`);

describe('Needs a driver', () => {
  it('warns inside the lead time and not before', () => {
    expect(rules([order({ pickupAfter: at(59) })])).toEqual(['NEEDS_DRIVER:WARNING']);
    expect(rules([order({ pickupAfter: at(61) })])).toEqual([]);
  });

  it('turns Critical once the pickup window is open', () => {
    expect(rules([order({ pickupAfter: at(0) })])).toEqual(['NEEDS_DRIVER:CRITICAL']);
  });

  it('stays the single alert for an unassigned order even when every window has passed', () => {
    expect(rules([order({ pickupAfter: at(-120), pickupBefore: at(-90), deliverBefore: at(-30) })])).toEqual([
      'NEEDS_DRIVER:CRITICAL',
    ]);
  });

  it('still alerts for an order stuck for days (no age cut-off)', () => {
    expect(rules([order({ pickupAfter: at(-5000), pickupBefore: at(-4990), deliverBefore: at(-4000) })])).toEqual([
      'NEEDS_DRIVER:CRITICAL',
    ]);
  });

  it('keys the situation on the order and its pickup time', () => {
    const [w] = wantedAlerts({ orders: [order()], drivers: [] }, NOW);
    expect(w.dedupKey).toBe(`NEEDS_DRIVER:c1:${at(30).toISOString()}`);
  });
});

describe("Driver hasn't started", () => {
  const assigned = (p: Partial<OrderSnap>) => order({ status: 'ASSIGNED', driverId: 'd1', ...p });

  it('fires after the grace and only while the pickup window is still open', () => {
    expect(rules([assigned({ pickupAfter: at(-9), pickupBefore: at(30) })])).toEqual([]);
    expect(rules([assigned({ pickupAfter: at(-10), pickupBefore: at(30) })])).toEqual(['NOT_STARTED:WARNING']);
  });

  it('hands over to Late for pickup once the window closes', () => {
    expect(rules([assigned({ pickupAfter: at(-40), pickupBefore: at(-1) })])).toEqual(['LATE_PICKUP:CRITICAL']);
  });

  it('does not fire once the driver has started', () => {
    expect(rules([assigned({ status: 'EN_ROUTE_TO_PICKUP', pickupAfter: at(-20), pickupBefore: at(30) })])).toEqual(
      [],
    );
  });
});

describe('Late for pickup / Late delivery', () => {
  it('late pickup holds until the goods are picked up', () => {
    const late = { driverId: 'd1', pickupAfter: at(-60), pickupBefore: at(-5) };
    expect(rules([order({ ...late, status: 'AT_PICKUP' })])).toEqual(['LATE_PICKUP:CRITICAL']);
    expect(rules([order({ ...late, status: 'PICKED_UP' })])).toEqual([]);
  });

  it('late delivery holds until delivered, and both can stand together', () => {
    const o = { driverId: 'd1', pickupAfter: at(-120), pickupBefore: at(-90), deliverBefore: at(-1) };
    expect(rules([order({ ...o, status: 'EN_ROUTE_TO_PICKUP' })])).toEqual([
      'LATE_PICKUP:CRITICAL',
      'LATE_DELIVERY:CRITICAL',
    ]);
    expect(rules([order({ ...o, status: 'EN_ROUTE_TO_DELIVERY' })])).toEqual(['LATE_DELIVERY:CRITICAL']);
    expect(rules([order({ ...o, status: 'DELIVERED' })])).toEqual([]);
  });

  it('a reassignment is a new situation', () => {
    const o = order({ status: 'ASSIGNED', driverId: 'd1', pickupAfter: at(-60), pickupBefore: at(-5) });
    const [a] = wantedAlerts({ orders: [o], drivers: [] }, NOW);
    const [b] = wantedAlerts({ orders: [{ ...o, driverId: 'd2' }], drivers: [] }, NOW);
    expect(a.dedupKey).not.toBe(b.dedupKey);
  });
});

describe('Driver location not received', () => {
  it('measures silence from the latest of the last position and the last tap (server times)', () => {
    expect(rules([], [driver({ lastPositionAt: at(-9), lastTapAt: at(-30) })])).toEqual([]);
    expect(rules([], [driver({ lastPositionAt: at(-12), lastTapAt: at(-30) })])).toEqual(['DRIVER_SILENT:WARNING']);
    expect(rules([], [driver({ lastPositionAt: at(-25), lastTapAt: at(-5) })])).toEqual([]);
  });

  it('alerts for a driver silent for days while holding a started job', () => {
    expect(rules([], [driver({ lastPositionAt: at(-3 * 24 * 60), lastTapAt: null })])).toEqual([
      'DRIVER_SILENT:CRITICAL',
    ]);
  });

  it('turns Critical at 20 minutes', () => {
    expect(rules([], [driver({ lastPositionAt: at(-20), lastTapAt: null })])).toEqual(['DRIVER_SILENT:CRITICAL']);
  });

  it('never fires for a driver with no job in progress', () => {
    expect(rules([], [driver({ orderIds: [], lastPositionAt: at(-90) })])).toEqual([]);
  });

  it('points at the most urgent order and lists them all', () => {
    const [w] = wantedAlerts({ orders: [], drivers: [driver({ orderIds: ['c9', 'c2'], lastPositionAt: at(-15) })] }, NOW);
    expect(w.consignmentId).toBe('c9');
    expect(w.facts.orderIds).toEqual(['c9', 'c2']);
    expect(w.dedupKey).toBe(`DRIVER_SILENT:d1:${at(-15).toISOString()}`);
  });
});

describe('lateMinutesFor', () => {
  const m = { pickupBefore: at(0), deliverBefore: at(60), pickedUpAt: at(9), deliveredAt: null };
  it('records how late the milestone came', () => {
    expect(lateMinutesFor('LATE_PICKUP', m)).toBe(9);
    expect(lateMinutesFor('LATE_DELIVERY', m)).toBeNull();
    expect(lateMinutesFor('LATE_PICKUP', undefined)).toBeNull();
  });
});

describe('planSweep', () => {
  const want = wantedAlerts({ orders: [order({ pickupAfter: at(0) })], drivers: [] }, NOW); // Critical
  const row = (p: Partial<OpenAlertRow>): OpenAlertRow => ({
    id: 'a1',
    rule: 'NEEDS_DRIVER',
    severity: 'CRITICAL',
    status: 'OPEN',
    dedupKey: want[0].dedupKey,
    consignmentId: 'c1',
    snoozedUntil: null,
    facts: {},
    ...p,
  });

  it('opens what is new and plans nothing the second time', () => {
    expect(planSweep(want, [], [], NOW).create).toHaveLength(1);
    const again = planSweep(want, [row({})], [], NOW);
    expect(again).toEqual({ create: [], escalate: [], wake: [], refresh: [], resolve: [] });
  });

  it('escalates a Warning that became Critical', () => {
    expect(planSweep(want, [row({ severity: 'WARNING' })], [], NOW).escalate).toEqual([
      { id: 'a1', severity: 'CRITICAL' },
    ]);
  });

  it('wakes a snooze that ran out while the problem holds, not one still running', () => {
    expect(planSweep(want, [row({ status: 'SNOOZED', snoozedUntil: at(-1) })], [], NOW).wake).toEqual(['a1']);
    expect(planSweep(want, [row({ status: 'SNOOZED', snoozedUntil: at(5) })], [], NOW).wake).toEqual([]);
  });

  it('resolves what is no longer wanted', () => {
    expect(planSweep([], [row({})], [], NOW).resolve).toEqual([{ id: 'a1', resolution: 'AUTO' }]);
  });

  it('marks Not started as superseded when Late for pickup takes over', () => {
    const late = wantedAlerts(
      { orders: [order({ status: 'ASSIGNED', driverId: 'd1', pickupAfter: at(-40), pickupBefore: at(-1) })], drivers: [] },
      NOW,
    );
    const ns = row({ rule: 'NOT_STARTED', severity: 'WARNING', dedupKey: 'NOT_STARTED:c1:d1:x' });
    expect(planSweep(late, [ns], [], NOW).resolve).toEqual([{ id: 'a1', resolution: 'SUPERSEDED' }]);
  });

  it('keeps a dismissed situation quiet unless it gets worse', () => {
    const key = want[0].dedupKey;
    expect(planSweep(want, [], [{ dedupKey: key, severity: 'CRITICAL' }], NOW).create).toEqual([]);
    expect(planSweep(want, [], [{ dedupKey: key, severity: 'WARNING' }], NOW).create).toHaveLength(1);
  });

  it('ignores jsonb key order when comparing facts', () => {
    expect(stableJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(stableJson({ a: [{ c: 3, d: 2 }], b: 1 }));
  });
});
