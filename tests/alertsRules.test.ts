import { describe, it, expect } from 'vitest';
import {
  wantedAlerts,
  lateMinutesFor,
  pickupPin,
  placeKey,
  waitKey,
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
  return {
    driverId: 'd1',
    onShift: true,
    shiftStartedAt: null,
    shiftEndedAt: null,
    orderIds: ['c1'],
    lastPositionAt: at(-1),
    lastTapAt: at(-30),
    ...p,
  };
}

/** Signed out 20 minutes ago. */
const signedOut = (p: Partial<DriverSnap> = {}) =>
  driver({ onShift: false, shiftStartedAt: at(-300), shiftEndedAt: at(-20), ...p });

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

  it('counts from the start of the shift, so signing back in is not an alarm', () => {
    const old = { lastPositionAt: at(-900), lastTapAt: at(-901) };
    expect(rules([], [driver({ ...old, shiftStartedAt: at(-9) })])).toEqual([]);
    expect(rules([], [driver({ ...old, shiftStartedAt: at(-10) })])).toEqual(['DRIVER_SILENT:WARNING']);
    // A phone that never sent anything at all is measured from there too.
    const nothing = { lastPositionAt: null, lastTapAt: null };
    expect(rules([], [driver({ ...nothing, shiftStartedAt: at(-20) })])).toEqual(['DRIVER_SILENT:CRITICAL']);
    expect(rules([], [driver(nothing)])).toEqual([]);
  });

  it('is skipped while the driver is off shift', () => {
    expect(rules([], [signedOut({ lastPositionAt: at(-900), lastTapAt: null })])).toEqual([]);
  });
});

describe('Driver signed out', () => {
  const job = (p: Partial<OrderSnap>) => order({ status: 'ASSIGNED', driverId: 'd1', ...p });
  const alertsFor = (orders: OrderSnap[], drivers = [signedOut({ orderIds: [] })]) =>
    wantedAlerts({ orders, drivers }, NOW).filter((w) => w.rule === 'DRIVER_SIGNED_OUT');
  const severities = (orders: OrderSnap[]) => alertsFor(orders).map((w) => w.severity);

  it('warns from an hour before the pickup, for a driver with only assigned jobs', () => {
    expect(severities([job({ pickupAfter: at(61) })])).toEqual([]);
    expect(severities([job({ pickupAfter: at(60) })])).toEqual(['WARNING']);
  });

  it('is Critical once a pickup window is open, or a job is started whatever its times', () => {
    expect(severities([job({ pickupAfter: at(0) })])).toEqual(['CRITICAL']);
    const later = { pickupAfter: at(500), pickupBefore: at(600), deliverBefore: at(700) };
    expect(severities([job(later)])).toEqual([]);
    expect(severities([job({ ...later, status: 'EN_ROUTE_TO_PICKUP' })])).toEqual(['CRITICAL']);
  });

  it('is silent for a driver on shift, and for work that has ended or is not theirs', () => {
    expect(alertsFor([job({ pickupAfter: at(20) })], [driver({ orderIds: [] })])).toEqual([]);
    expect(severities([job({ status: 'DELIVERED' }), job({ status: 'FAILED' }), job({ status: 'CANCELLED' })])).toEqual(
      [],
    );
    expect(severities([order(), job({ driverId: 'd2' })])).toEqual([]);
  });

  it('is one alert per driver: started jobs first, the same list whatever order they are read in', () => {
    const jobs = [
      job({ id: 'b', pickupAfter: at(10) }),
      job({ id: 'a', pickupAfter: at(10) }),
      job({ id: 'z', status: 'PICKED_UP', deliverBefore: at(100) }),
      job({ id: 'y', status: 'AT_PICKUP', deliverBefore: at(50) }),
    ];
    const found = alertsFor(jobs);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      consignmentId: 'y',
      driverId: 'd1',
      dedupKey: `DRIVER_SIGNED_OUT:d1:${at(-20).toISOString()}`,
      facts: { signedOutAt: at(-20).toISOString(), orderIds: ['y', 'z', 'a', 'b'] },
    });
    expect(alertsFor([...jobs].reverse())).toEqual(found);
  });

  it('dismissing one never silences the next sign-out, and a dismissed Warning still turns Critical', () => {
    const [first] = alertsFor([job({ pickupAfter: at(20) })]);
    const dismissed = [{ dedupKey: first.dedupKey, severity: first.severity, dismissedAt: at(-2) }];
    expect(planSweep([first], [], dismissed, NOW).create).toEqual([]);

    const again = alertsFor([job({ pickupAfter: at(20) })], [signedOut({ shiftEndedAt: at(-1) })]);
    expect(planSweep(again, [], dismissed, NOW).create).toHaveLength(1);

    const worse = alertsFor([job({ pickupAfter: at(0) })]);
    expect(planSweep(worse, [], dismissed, NOW).create).toHaveLength(1);
  });

  it('still speaks for a driver off shift with no sign-out time on record', () => {
    const [w] = alertsFor([job({ pickupAfter: at(20) })], [signedOut({ shiftEndedAt: null })]);
    expect(w).toMatchObject({ dedupKey: 'DRIVER_SIGNED_OUT:d1:never', facts: { signedOutAt: null } });
  });
});

describe('Long wait at a stop', () => {
  const DOCK = '43.6532,-79.3832';
  const waiting = (id: string, arrived: number, p: Partial<OrderSnap> = {}) =>
    order({
      id,
      status: 'AT_PICKUP',
      driverId: 'd1',
      pickupAfter: at(-120),
      pickupBefore: at(200),
      deliverBefore: at(300),
      arrivedAt: at(arrived),
      place: DOCK,
      ...p,
    });
  const waits = (orders: OrderSnap[], now = NOW, dismissedAt?: Date) =>
    wantedAlerts(
      { orders, drivers: [], waitsDismissedAt: new Map(dismissedAt && [[waitKey(orders[0])!, dismissedAt]]) },
      now,
    ).filter((w) => w.rule === 'LONG_WAIT');

  it('warns once, 30 minutes after the first arrival, for 25 orders at one stop', () => {
    const load = Array.from({ length: 25 }, (_, i) => waiting(`c${String(i).padStart(2, '0')}`, i === 7 ? -30 : -29));
    const [w, ...rest] = waits(load);
    expect(rest).toEqual([]);
    expect(w).toMatchObject({
      severity: 'WARNING',
      driverId: 'd1',
      consignmentId: 'c07',
      dedupKey: `LONG_WAIT:d1:PICKUP:${DOCK}`,
      facts: { stop: 'PICKUP', waitingSince: at(-30).toISOString() },
    });
    expect(w.facts.orderIds).toHaveLength(25);
    expect(waits([...load].reverse())).toEqual([w]);
    expect(waits(load, at(-1))).toEqual([]);
  });

  it('needs an arrival, and ends with the proof', () => {
    expect(waits([waiting('a', -40, { arrivedAt: null })])).toEqual([]);
    expect(waits([waiting('a', -40, { status: 'PICKED_UP' })])).toEqual([]);
  });

  it('is separate per driver, per stop and per leg', () => {
    const found = waits([
      waiting('a', -40),
      waiting('b', -40, { place: '43.7000,-79.4000' }),
      waiting('c', -40, { status: 'AT_DELIVERY' }),
      waiting('d', -40, { driverId: 'd2' }),
    ]);
    expect(found).toHaveLength(4);
    expect(found.map((w) => w.facts.stop)).toEqual(['PICKUP', 'PICKUP', 'DELIVERY', 'PICKUP']);
  });

  it('a place is a pin to about 10 m; an order without a pin is its own place', () => {
    expect(placeKey('x', 43.65321, -79.38319)).toBe(DOCK);
    expect(placeKey('x', null, -79.4)).toBe('x');
  });

  it('signing some of the orders keeps the same alert, quietly', () => {
    const [w] = waits([waiting('a', -40), waiting('b', -39)]);
    const open: OpenAlertRow[] = [
      {
        id: 'A',
        rule: w.rule,
        severity: w.severity,
        status: 'OPEN',
        dedupKey: w.dedupKey,
        consignmentId: 'a',
        notifiedAt: at(-10),
        claimedAt: null,
        snoozedUntil: null,
        facts: w.facts,
      },
    ];
    const plan = planSweep(waits([waiting('b', -39)]), open, [], NOW);
    expect(plan).toMatchObject({ create: [], resolve: [], escalate: [], wake: [] });
    expect(plan.refresh).toEqual([
      { id: 'A', facts: { stop: 'PICKUP', waitingSince: at(-39).toISOString(), orderIds: ['b'] } },
    ]);
    expect(planSweep([], open, [], NOW).resolve).toEqual([{ id: 'A', resolution: 'AUTO' }]);
  });

  it('a dismissal holds for this load, not for the next one at the same dock', () => {
    const load = [waiting('a', -40), waiting('b', -39)];
    expect(waits(load, NOW, at(-5))).toEqual([]);
    expect(waits(load, at(500), at(-5))).toEqual([]);

    const [next] = waits([waiting('q', 200)], at(240), at(-5));
    expect(next.dedupKey).toBe(waits(load)[0].dedupKey);
  });

  it('an order left behind and dismissed is out of the next alert at that dock, and does not keep it open', () => {
    const behind = waiting('old', -900);
    // The new load has not waited long enough to speak for itself yet.
    expect(waits([behind, waiting('new', -29)], NOW, at(-600))).toEqual([]);
    const [w] = waits([behind, waiting('new', -30)], NOW, at(-600));
    expect(w).toMatchObject({
      consignmentId: 'new',
      facts: { waitingSince: at(-30).toISOString(), orderIds: ['new'] },
    });
    // The new load is signed.
    expect(waits([behind], NOW, at(-600))).toEqual([]);
  });

  describe('another load while the alert of an earlier one is still open', () => {
    const behind = waiting('old', -900);
    const openRow = (p: Partial<OpenAlertRow> = {}): OpenAlertRow => {
      const [w] = waits([behind]);
      return {
        id: 'A',
        rule: w.rule,
        severity: w.severity,
        status: 'OPEN',
        dedupKey: w.dedupKey,
        consignmentId: 'old',
        notifiedAt: at(-870),
        claimedAt: null,
        snoozedUntil: null,
        facts: w.facts,
        ...p,
      };
    };
    const wakes = (row: OpenAlertRow, arrived: number) =>
      planSweep(waits([behind, waiting('new', arrived)]), [row], [], NOW).wake;

    it('is announced again once that load has waited 30 minutes too, claimed or not', () => {
      const claimed = openRow({ status: 'CLAIMED', claimedAt: at(-860) });
      for (const row of [openRow(), claimed]) {
        expect(wakes(row, -29)).toEqual([]);
        expect(wakes(row, -30)).toEqual(['A']);
      }
    });

    it('is not when it was announced or taken on after that load arrived, or is snoozed', () => {
      expect(wakes(openRow({ notifiedAt: at(-20) }), -30)).toEqual([]);
      expect(wakes(openRow({ status: 'CLAIMED', claimedAt: at(-20) }), -30)).toEqual([]);
      expect(wakes(openRow({ status: 'SNOOZED', snoozedUntil: at(5) }), -30)).toEqual([]);
    });
  });

  it('a route collects around its start in one stop, wherever the pins were placed', () => {
    const start = { lat: 43.6532, lng: -79.3832 };
    const near = { lat: 43.6541, lng: -79.3832 }; // 100 m
    const far = { lat: 43.6632, lng: -79.3832 }; // 1.1 km
    const none = { lat: null, lng: null };
    expect(pickupPin(near, start)).toEqual(start);
    expect(pickupPin(none, start)).toEqual(start);
    expect(pickupPin(far, start)).toEqual(far);
    expect(pickupPin(near, undefined)).toEqual(near);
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
    notifiedAt: at(-1),
    claimedAt: null,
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

  it('lowers a Critical that is only a Warning now, quietly', () => {
    const warning = wantedAlerts({ orders: [order({ pickupAfter: at(20) })], drivers: [] }, NOW);
    const open = row({ dedupKey: warning[0].dedupKey });
    expect(planSweep(warning, [open], [], NOW)).toEqual({
      create: [],
      escalate: [],
      wake: [],
      refresh: [{ id: 'a1', facts: {}, severity: 'WARNING' }],
      resolve: [],
    });
    // Unless that Warning was dismissed before it got worse: then it is quiet again.
    const dismissed = [{ dedupKey: open.dedupKey, severity: 'WARNING' as const }];
    expect(planSweep(warning, [open], dismissed, NOW)).toMatchObject({
      refresh: [],
      resolve: [{ id: 'a1', resolution: 'AUTO' }],
    });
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
