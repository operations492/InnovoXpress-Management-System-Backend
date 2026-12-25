import { describe, it, expect } from 'vitest';
import {
  STOP_MERGE_M,
  groupByPin,
  chooseOpenEnd,
  collapseConsecutive,
  routeProgress,
  belongsOnRoute,
  straightLine,
  isAccurate,
  SAME_PICKUP_M,
  pickupModeFor,
  COLLECTED,
  groupConsecutive,
  departureFor,
  earliest,
  lateStops,
  workAhead,
  readSentStops,
  hiddenOrderIds,
  isOnPhone,
  routeForOldApp,
  routeName,
  sortPlanOrders,
  changedOrders,
  type LatLng,
  type PlanOrder,
  type RouteShare,
} from '../src/modules/routes/routes.plan.js';

/*
 * Pure planning helpers: no database, no network. Distances are built from a
 * base point by moving north or east by a known number of metres, so each test
 * states its geometry in metres rather than in opaque decimal degrees.
 */

const M_PER_DEG = (6_371_008.8 * Math.PI) / 180; // ≈ 111,195 m per degree of latitude

const BASE: LatLng = { lat: 43.65, lng: -79.38 };

const north = (p: LatLng, m: number): LatLng => ({ lat: p.lat + m / M_PER_DEG, lng: p.lng });
const east = (p: LatLng, m: number): LatLng => ({
  lat: p.lat,
  lng: p.lng + m / (M_PER_DEG * Math.cos((p.lat * Math.PI) / 180)),
});

describe('STOP_MERGE_M', () => {
  it('is 15 metres', () => {
    expect(STOP_MERGE_M).toBe(15);
  });
});

describe('groupByPin', () => {
  it('merges two pins 5 m apart', () => {
    expect(groupByPin([BASE, north(BASE, 5)])).toEqual([[0, 1]]);
  });

  it('keeps two pins 30 m apart separate', () => {
    expect(groupByPin([BASE, north(BASE, 30)])).toEqual([[0], [1]]);
  });

  it('honours a custom tolerance', () => {
    expect(groupByPin([BASE, north(BASE, 30)], 50)).toEqual([[0, 1]]);
  });

  it('orders groups by first appearance and keeps input order inside a group', () => {
    const far = east(BASE, 2000);
    const points = [far, BASE, north(far, 5), north(BASE, 4), east(far, 3)];
    expect(groupByPin(points)).toEqual([
      [0, 2, 4],
      [1, 3],
    ]);
  });

  it("anchors on the group's FIRST point, so near neighbours cannot chain", () => {
    // 0 → 10 m → 20 m: the third is 10 m from the second but 20 m from the first.
    const points = [BASE, north(BASE, 10), north(BASE, 20)];
    expect(groupByPin(points)).toEqual([[0, 1], [2]]);
  });

  it('returns no groups for no points', () => {
    expect(groupByPin([])).toEqual([]);
  });
});

describe('chooseOpenEnd', () => {
  it('ends at the farthest of points on a line east of the start', () => {
    const pts = [
      east(BASE, 1000),
      east(BASE, 3000),
      east(BASE, 2000),
      east(BASE, 5000), // farthest, index 3
      east(BASE, 4000),
    ];
    expect(chooseOpenEnd(BASE, pts)).toBe(3);
  });

  it('visits the near side first and finishes on the far side', () => {
    const pts = [east(BASE, 3000), east(BASE, -1000)];
    // West 1 km then east 4 km (5 km) beats east 3 km then west 4 km (7 km).
    expect(chooseOpenEnd(BASE, pts)).toBe(0);
  });

  it('returns 0 for a single point', () => {
    expect(chooseOpenEnd(BASE, [east(BASE, 1234)])).toBe(0);
  });
});

describe('collapseConsecutive', () => {
  it('drops a point within the tolerance of the one before it', () => {
    const a = { ...BASE, id: 'a' };
    const b = { ...north(BASE, 5), id: 'b' };
    const c = { ...north(BASE, 30), id: 'c' };
    expect(collapseConsecutive([a, b, c]).map((p) => p.id)).toEqual(['a', 'c']);
  });

  it('compares with the previously KEPT point, not the previous input', () => {
    // 10 m is dropped (near 0 m); 20 m is kept, being 20 m from the kept 0 m.
    const pts = [BASE, north(BASE, 10), north(BASE, 20)];
    expect(collapseConsecutive(pts)).toEqual([BASE, north(BASE, 20)]);
  });

  it('keeps a repeat that is not consecutive', () => {
    const away = north(BASE, 500);
    expect(collapseConsecutive([BASE, away, BASE])).toEqual([BASE, away, BASE]);
  });

  it('honours a custom tolerance', () => {
    expect(collapseConsecutive([BASE, north(BASE, 30)], 50)).toEqual([BASE]);
  });

  it('returns an empty list for no points', () => {
    expect(collapseConsecutive([])).toEqual([]);
  });
});

describe('routeProgress', () => {
  const stop = (seq: number, status: string, mine = true) => ({ seq, status, mine });

  it('reports nothing delivered and the first stop next', () => {
    const p = routeProgress([stop(1, 'ASSIGNED'), stop(2, 'ASSIGNED'), stop(3, 'ASSIGNED')]);
    expect(p.delivered).toBe(0);
    expect(p.total).toBe(3);
    expect(p.nextSeq).toBe(1);
    expect([...p.outOfOrder]).toEqual([]);
  });

  it('counts stops delivered in order and points at the next one', () => {
    const p = routeProgress([
      stop(1, 'DELIVERED'),
      stop(2, 'DELIVERED'),
      stop(3, 'EN_ROUTE_TO_DELIVERY'),
      stop(4, 'ASSIGNED'),
    ]);
    expect(p.delivered).toBe(2);
    expect(p.total).toBe(4);
    expect(p.nextSeq).toBe(3);
    expect([...p.outOfOrder]).toEqual([]);
  });

  it('flags stop 3 delivered while stop 2 is not', () => {
    const p = routeProgress([stop(1, 'DELIVERED'), stop(2, 'ASSIGNED'), stop(3, 'DELIVERED')]);
    expect(p.delivered).toBe(2);
    expect(p.nextSeq).toBe(2);
    expect(p.outOfOrder).toEqual(new Set([3]));
  });

  it('does not let a reassigned earlier stop make later ones out of order', () => {
    const p = routeProgress([
      stop(1, 'ASSIGNED', false), // given to another driver
      stop(2, 'DELIVERED'),
      stop(3, 'ASSIGNED'),
    ]);
    expect(p.delivered).toBe(1);
    expect(p.nextSeq).toBe(3);
    expect([...p.outOfOrder]).toEqual([]);
  });

  // Plan, Problem 1: a Failed or Cancelled order is no longer open work.
  it.each(['FAILED', 'CANCELLED'])('never makes a %s stop next, nor blames later ones on it', (s) => {
    const p = routeProgress([stop(1, s), stop(2, 'DELIVERED'), stop(3, 'EN_ROUTE_TO_DELIVERY')]);
    expect(p.nextSeq).toBe(3);
    expect([...p.outOfOrder]).toEqual([]);
    expect(p.delivered).toBe(1);
    expect(p.pickedUp).toBe(2);
  });

  it('has no next stop when only delivered and closed-off stops are left', () => {
    const p = routeProgress([stop(1, 'DELIVERED'), stop(2, 'FAILED'), stop(3, 'CANCELLED')]);
    expect(p.nextSeq).toBeNull();
    expect(p.delivered).toBe(1);
  });

  it('has no next stop once everything is delivered', () => {
    const p = routeProgress([stop(1, 'DELIVERED'), stop(2, 'DELIVERED')]);
    expect(p.delivered).toBe(2);
    expect(p.total).toBe(2);
    expect(p.nextSeq).toBeNull();
    expect([...p.outOfOrder]).toEqual([]);
  });

  it('handles an empty route', () => {
    const p = routeProgress([]);
    expect(p).toEqual({
      delivered: 0,
      pickedUp: 0,
      total: 0,
      nextSeq: null,
      outOfOrder: new Set(),
    });
  });

  it('counts everything from picked up onwards as picked up', () => {
    const p = routeProgress([
      stop(1, 'DELIVERED'),
      stop(2, 'AT_DELIVERY'),
      stop(3, 'EN_ROUTE_TO_DELIVERY'),
      stop(4, 'PICKED_UP'),
      stop(5, 'AT_PICKUP'),
      stop(6, 'EN_ROUTE_TO_PICKUP'),
      stop(7, 'ASSIGNED'),
    ]);
    expect(p.pickedUp).toBe(4);
    expect(p.delivered).toBe(1);
    expect(p.total).toBe(7);
  });

  it('reports nothing picked up before the pickup proof', () => {
    const p = routeProgress([stop(1, 'AT_PICKUP'), stop(2, 'EN_ROUTE_TO_PICKUP'), stop(3, 'ASSIGNED')]);
    expect(p.pickedUp).toBe(0);
  });

  it('counts every stop once the run is delivered', () => {
    const p = routeProgress([stop(1, 'DELIVERED'), stop(2, 'DELIVERED')]);
    expect(p.pickedUp).toBe(2);
    expect(p.delivered).toBe(2);
  });
});

describe('belongsOnRoute', () => {
  const OPEN = [
    'ASSIGNED',
    'EN_ROUTE_TO_PICKUP',
    'AT_PICKUP',
    'PICKED_UP',
    'EN_ROUTE_TO_DELIVERY',
    'AT_DELIVERY',
  ];

  it.each([...OPEN, 'DELIVERED'])('keeps the driver’s own %s order', (status) => {
    expect(belongsOnRoute({ driverId: 'd1', status }, 'd1')).toBe(true);
  });

  it.each([...OPEN, 'DELIVERED'])('lets go of a %s order another driver has', (status) => {
    expect(belongsOnRoute({ driverId: 'd2', status }, 'd1')).toBe(false);
  });

  it.each(['FAILED', 'CANCELLED'])('lets go of a %s order even though it keeps its driver', (status) => {
    expect(belongsOnRoute({ driverId: 'd1', status }, 'd1')).toBe(false);
    expect(belongsOnRoute({ driverId: null, status }, 'd1')).toBe(false);
  });

  it('lets go of an unassigned order and of one that is gone', () => {
    expect(belongsOnRoute({ driverId: null, status: 'UNASSIGNED' }, 'd1')).toBe(false);
    expect(belongsOnRoute(null, 'd1')).toBe(false);
    expect(belongsOnRoute(undefined, 'd1')).toBe(false);
  });
});

describe('pickupModeFor', () => {
  it('is 200 metres', () => {
    expect(SAME_PICKUP_M).toBe(200);
  });

  it('is UNKNOWN when the sender has no pin', () => {
    expect(pickupModeFor({ lat: null, lng: null }, BASE)).toBe('UNKNOWN');
    expect(pickupModeFor({ lat: undefined, lng: undefined }, BASE)).toBe('UNKNOWN');
    expect(pickupModeFor({ lat: BASE.lat, lng: null }, BASE)).toBe('UNKNOWN');
  });

  it('is UNKNOWN for a pin that cannot be plotted (0,0)', () => {
    expect(pickupModeFor({ lat: 0, lng: 0 }, BASE)).toBe('UNKNOWN');
  });

  it('is START when the sender is on the route start', () => {
    expect(pickupModeFor({ ...BASE }, BASE)).toBe('START');
  });

  it('is START 199 m from the route start', () => {
    expect(pickupModeFor(north(BASE, 199), BASE)).toBe('START');
    expect(pickupModeFor(east(BASE, 199), BASE)).toBe('START');
  });

  it('is ELSEWHERE 250 m from the route start', () => {
    expect(pickupModeFor(north(BASE, 250), BASE)).toBe('ELSEWHERE');
    expect(pickupModeFor(east(BASE, 250), BASE)).toBe('ELSEWHERE');
  });

  it('is ELSEWHERE for a sender across town', () => {
    expect(pickupModeFor(east(BASE, 12_000), BASE)).toBe('ELSEWHERE');
  });
});

describe('straightLine', () => {
  it('draws start, then the stops, then the end, as [lat, lng] pairs', () => {
    const a = east(BASE, 1_000);
    const b = north(BASE, 2_000);
    const end = east(BASE, 5_000);
    expect(straightLine(BASE, [a, b], end)).toEqual([
      [BASE.lat, BASE.lng],
      [a.lat, a.lng],
      [b.lat, b.lng],
      [end.lat, end.lng],
    ]);
  });

  it('collapses consecutive stops at the same doorstep into one point', () => {
    const a = east(BASE, 1_000);
    const aAgain = north(a, 5); // within STOP_MERGE_M of a
    const b = north(BASE, 2_000);
    expect(straightLine(BASE, [a, aAgain, b])).toEqual([
      [BASE.lat, BASE.lng],
      [a.lat, a.lng],
      [b.lat, b.lng],
    ]);
  });

  it('ends on the last stop when there is no end', () => {
    const a = east(BASE, 1_000);
    expect(straightLine(BASE, [a])).toEqual([
      [BASE.lat, BASE.lng],
      [a.lat, a.lng],
    ]);
    expect(straightLine(BASE, [a], null)).toEqual([
      [BASE.lat, BASE.lng],
      [a.lat, a.lng],
    ]);
  });
});

describe('isAccurate', () => {
  const line = [
    [43.65, -79.38],
    [43.66, -79.37],
  ];

  it('is true when the calculation matches the version and there is a line', () => {
    expect(isAccurate({ version: 3, calculatedVersion: 3, plannedLine: line })).toBe(true);
  });

  it('is false when the calculation is for another version', () => {
    expect(isAccurate({ version: 4, calculatedVersion: 3, plannedLine: line })).toBe(false);
    expect(isAccurate({ version: 1, calculatedVersion: null, plannedLine: line })).toBe(false);
  });

  it('is false with no line or an empty line', () => {
    expect(isAccurate({ version: 2, calculatedVersion: 2, plannedLine: null })).toBe(false);
    expect(isAccurate({ version: 2, calculatedVersion: 2, plannedLine: [] })).toBe(false);
  });
});

describe('COLLECTED', () => {
  it('is every status from picked up onwards', () => {
    expect([...COLLECTED].sort()).toEqual(
      ['AT_DELIVERY', 'DELIVERED', 'EN_ROUTE_TO_DELIVERY', 'PICKED_UP'].sort(),
    );
  });
});

describe('groupConsecutive', () => {
  it('keeps which points made each stop, in input order', () => {
    const away = north(BASE, 500);
    expect(groupConsecutive([BASE, north(BASE, 5), away, BASE])).toEqual([[0, 1], [2], [3]]);
  });

  it('anchors on the first point of a group, as collapseConsecutive does', () => {
    const pts = [BASE, north(BASE, 10), north(BASE, 20)];
    expect(groupConsecutive(pts)).toEqual([[0, 1], [2]]);
    expect(collapseConsecutive(pts)).toEqual([pts[0], pts[2]]);
  });

  it('honours a custom tolerance and an empty list', () => {
    expect(groupConsecutive([BASE, north(BASE, 30)], 50)).toEqual([[0, 1]]);
    expect(groupConsecutive([])).toEqual([]);
  });
});

/* ------------------------------------------------------------ delivery times */

const at = (time: string) => new Date(`2026-12-24T${time}:00.000Z`);

describe('departureFor', () => {
  const order = (status: string, pickupAfter: Date) => ({ status, pickupAfter });
  const now = at('09:00');

  it('is null (leave now) when every pickup is already open', () => {
    expect(departureFor([order('ASSIGNED', at('08:00')), order('ASSIGNED', at('09:00'))], now)).toBeNull();
  });

  it('is the LATEST opening among the orders still to be collected', () => {
    const orders = [order('ASSIGNED', at('10:00')), order('AT_PICKUP', at('11:30')), order('ASSIGNED', at('08:00'))];
    expect(departureFor(orders, now)).toEqual(at('11:30'));
  });

  it('is not held up by orders that are on board, delivered or closed off', () => {
    const orders = [
      order('PICKED_UP', at('15:00')),
      order('DELIVERED', at('15:00')),
      order('CANCELLED', at('15:00')),
      order('ASSIGNED', at('08:00')),
    ];
    expect(departureFor(orders, now)).toBeNull();
  });

  it('is null for no orders', () => {
    expect(departureFor([], now)).toBeNull();
  });
});

describe('earliest', () => {
  it('is the first of the deadlines at one address', () => {
    expect(earliest([at('21:00'), at('12:00'), at('18:00')])).toEqual(at('12:00'));
  });

  it('is null when there is none', () => {
    expect(earliest([])).toBeNull();
  });
});

describe('lateStops', () => {
  const stop = (id: string, due: string, arrives: Date | null) => ({
    consignmentId: id,
    orderNo: `NO-${id}`,
    clientReference: `PO-${id}`,
    deliverBefore: at(due),
    arrivesAt: arrives,
  });

  it('names the order reached after its own deadline, with both times', () => {
    expect(lateStops([stop('a', '12:00', at('12:20')), stop('b', '21:00', at('12:30'))])).toEqual([
      {
        consignmentId: 'a',
        orderNo: 'NO-a',
        clientReference: 'PO-a',
        arrivesAt: at('12:20'),
        dueAt: at('12:00'),
      },
    ]);
  });

  it('judges two orders at one address each by its own deadline', () => {
    const late = lateStops([stop('a', '12:00', at('12:20')), stop('b', '21:00', at('12:20'))]);
    expect(late.map((l) => l.consignmentId)).toEqual(['a']);
  });

  it('compares whole minutes, which is what the operator reads', () => {
    expect(lateStops([stop('a', '12:00', new Date('2026-12-24T12:00:59.000Z'))])).toEqual([]);
    expect(lateStops([stop('a', '12:00', at('12:01'))])).toHaveLength(1);
  });

  it('says nothing about a stop nobody has an arrival time for', () => {
    expect(lateStops([stop('a', '12:00', null)])).toEqual([]);
  });
});

describe('workAhead', () => {
  const stop = (id: string, status: string, m: number, deliveredAt: Date | null = null) => ({
    id,
    status,
    ...east(BASE, m),
    deliveredAt,
  });
  const ids = (list: { id: string }[]) => list.map((s) => s.id);

  it('is the whole route from its start when nothing was delivered', () => {
    const work = workAhead(BASE, [stop('a', 'ASSIGNED', 1000), stop('b', 'PICKED_UP', 2000)]);
    expect(work.finished).toEqual([]);
    expect(ids(work.open)).toEqual(['a', 'b']);
    expect(work.origin).toEqual(BASE);
  });

  it('goes on from the last delivered stop when everything left is on board', () => {
    const work = workAhead(BASE, [
      stop('a', 'DELIVERED', 1000, at('10:00')),
      stop('b', 'DELIVERED', 2000, at('10:30')),
      stop('c', 'EN_ROUTE_TO_DELIVERY', 3000),
    ]);
    expect(ids(work.finished)).toEqual(['a', 'b']);
    expect(ids(work.open)).toEqual(['c']);
    expect(work.origin).toEqual(east(BASE, 2000));
  });

  it('goes on from the stop delivered last, not the last one in the list', () => {
    const work = workAhead(BASE, [
      stop('a', 'DELIVERED', 1000, at('11:00')),
      stop('b', 'DELIVERED', 2000, at('10:30')),
      stop('c', 'EN_ROUTE_TO_DELIVERY', 3000),
    ]);
    expect(work.origin).toEqual(east(BASE, 1000));
  });

  it('goes back to the pickup first while something still has to be collected', () => {
    const stops = [stop('a', 'DELIVERED', 1000, at('10:00')), stop('b', 'ASSIGNED', 2000)];
    expect(workAhead(BASE, stops).origin).toEqual(BASE);
  });

  it('counts orders being added: only collected ones let the van go on', () => {
    const stops = [stop('a', 'DELIVERED', 1000, at('10:00')), stop('b', 'AT_DELIVERY', 2000)];
    expect(workAhead(BASE, stops, [{ status: 'UNASSIGNED' }]).origin).toEqual(BASE);
    expect(workAhead(BASE, stops, [{ status: 'PICKED_UP' }]).origin).toEqual(east(BASE, 1000));
  });

  it('never plans a failed or cancelled stop, and does not start from one', () => {
    const work = workAhead(BASE, [stop('a', 'FAILED', 1000), stop('b', 'PICKED_UP', 2000)]);
    expect(ids(work.finished)).toEqual(['a']);
    expect(ids(work.open)).toEqual(['b']);
    expect(work.origin).toEqual(BASE);
  });
});

/* -------------------------------------------------------- what the phone holds */

describe('readSentStops', () => {
  it('reads the stored copy and drops anything malformed', () => {
    const good = { consignmentId: 'a', lat: 43.1, lng: -79.1 };
    expect(readSentStops([good, null, 'x', [], { consignmentId: 'b' }, { consignmentId: 1, lat: 1, lng: 1 }])).toEqual([
      good,
    ]);
  });

  it('is null for a route sent before copies were kept', () => {
    expect(readSentStops(null)).toBeNull();
    expect(readSentStops({})).toBeNull();
  });

  it('is an empty list for a copy every order was taken off', () => {
    expect(readSentStops([])).toEqual([]);
  });
});

describe('hiddenOrderIds', () => {
  const share = (id: string, stopIds: string[], sentIds: string[] | null, sent = true): RouteShare => ({
    id,
    sentAt: sent ? at('08:00') : null,
    sentIds,
    stopIds,
  });

  it('hides every order of a route that was never sent', () => {
    expect(hiddenOrderIds([share('r1', ['a', 'b'], null, false)])).toEqual(['a', 'b']);
  });

  it('hides only what was added since the last send', () => {
    expect(hiddenOrderIds([share('r1', ['a', 'b', 'c'], ['a', 'b'])])).toEqual(['c']);
  });

  it('hides nothing on a route sent before copies were kept', () => {
    expect(hiddenOrderIds([share('r1', ['a', 'b'], null)])).toEqual([]);
  });

  it('leaves an order that was removed with × visible until the resend', () => {
    expect(hiddenOrderIds([share('r1', ['a'], ['a', 'b'])])).toEqual([]);
  });

  it('shows every sent route to an app that lists several', () => {
    const routes = [share('r1', ['a'], ['a']), share('r2', ['b'], ['b'])];
    expect(hiddenOrderIds(routes)).toEqual([]);
  });

  // Plan, case 36.
  it('hides the waiting routes from an app that shows one', () => {
    const routes = [share('r1', ['a', 'x'], ['a']), share('r2', ['b'], ['b', 'c'])];
    expect(hiddenOrderIds(routes, 'r1').sort()).toEqual(['b', 'c', 'x']);
  });

  it('hides them all when that app has no route to show', () => {
    expect(hiddenOrderIds([share('r1', ['a'], ['a'])], null)).toEqual(['a']);
  });
});

describe('isOnPhone', () => {
  const route: RouteShare = { id: 'r1', sentAt: at('08:00'), sentIds: ['a'], stopIds: ['a', 'b'] };

  it('lists a job on no route', () => {
    expect(isOnPhone({ id: 'z', status: 'ASSIGNED' }, null)).toBe(true);
  });

  it('lists a job that has not started only once its route was sent with it', () => {
    expect(isOnPhone({ id: 'a', status: 'ASSIGNED' }, route)).toBe(true);
    expect(isOnPhone({ id: 'b', status: 'ASSIGNED' }, route)).toBe(false);
    expect(isOnPhone({ id: 'a', status: 'ASSIGNED' }, { ...route, sentAt: null })).toBe(false);
  });

  it('always lists work under way', () => {
    expect(isOnPhone({ id: 'b', status: 'AT_PICKUP' }, { ...route, sentAt: null })).toBe(true);
  });
});

describe('routeForOldApp', () => {
  const route = (id: string, firstSentAt: string | null, statuses: string[], sentAt = firstSentAt) => ({
    id,
    sentAt: sentAt === null ? null : at(sentAt),
    firstSentAt: firstSentAt === null ? null : at(firstSentAt),
    statuses,
  });

  it('is the route that was sent first', () => {
    const routes = [route('r2', '09:00', ['ASSIGNED']), route('r1', '08:00', ['ASSIGNED'])];
    expect(routeForOldApp(routes)?.id).toBe('r1');
  });

  it('does not change when that route is sent again', () => {
    const routes = [route('r1', '08:00', ['ASSIGNED'], '10:00'), route('r2', '09:00', ['ASSIGNED'])];
    expect(routeForOldApp(routes)?.id).toBe('r1');
  });

  it('is the one the driver has begun, whichever was sent first', () => {
    const routes = [route('r1', '08:00', ['ASSIGNED']), route('r2', '09:00', ['AT_PICKUP', 'ASSIGNED'])];
    expect(routeForOldApp(routes)?.id).toBe('r2');
  });

  it('is not left in the middle of the work for whatever happens to a route sent earlier', () => {
    // Route 1 was done and is sent again with one more stop, or dispatch marks one of its
    // orders Delivered before he has begun it.
    const earlier = route('r1', '08:00', ['DELIVERED', 'ASSIGNED'], '11:00');
    expect(routeForOldApp([earlier, route('r2', '09:00', ['AT_PICKUP'])])?.id).toBe('r2');
    // Between two that nobody is driving, the one with something delivered goes on.
    expect(routeForOldApp([route('r0', '07:00', ['ASSIGNED']), earlier])?.id).toBe('r1');
  });

  it('moves on once every order it was sent with is delivered', () => {
    const routes = [route('r1', '08:00', ['DELIVERED', 'DELIVERED']), route('r2', '09:00', ['ASSIGNED'])];
    expect(routeForOldApp(routes)?.id).toBe('r2');
  });

  it('never picks a route that was not sent', () => {
    expect(routeForOldApp([route('r1', null, ['ASSIGNED'])])).toBeNull();
  });

  it('reads the last send when the first was not recorded (sent by the backend before this one)', () => {
    const routes = [route('r2', '09:00', ['ASSIGNED']), route('r1', null, ['ASSIGNED'], '08:00')];
    expect(routeForOldApp(routes)?.id).toBe('r1');
  });

  it('is null when nothing is left to do', () => {
    expect(routeForOldApp([])).toBeNull();
    expect(routeForOldApp([route('r1', '08:00', ['DELIVERED']), route('r2', '09:00', [])])).toBeNull();
  });
});

describe('routeName', () => {
  it('names the number, and 1 for a route from before numbers', () => {
    expect(routeName(3)).toBe('Route 3');
    expect(routeName(null)).toBe('Route 1');
  });
});

/* ----------------------------------------------- sorting the orders of a plan */

describe('sortPlanOrders', () => {
  const ALI = 'ali';
  const NEW = { driverId: ALI, routeId: null };
  const order = (id: string, over: Partial<PlanOrder> = {}): PlanOrder => ({
    id,
    orderNo: `NO-${id}`,
    clientReference: `PO-${id}`,
    status: 'ASSIGNED',
    driverId: ALI,
    driverName: over.driverId === 'bilal' ? 'Bilal' : 'Ali',
    routeId: null,
    routeNo: null,
    receiverLat: 43.65,
    receiverLng: -79.38,
    cancellationOnFile: false,
    ...over,
  });
  const free = (id: string, over: Partial<PlanOrder> = {}) =>
    order(id, { status: 'UNASSIGNED', driverId: null, driverName: null, ...over });
  const sort = (
    orders: PlanOrder[],
    target: { driverId: string; routeId: string | null } = NEW,
    moveIds: string[] = [],
  ) => sortPlanOrders(orders.map((o) => o.id), orders, target, moveIds);
  /** The one refusal of a single order, in words. */
  const why = (o: PlanOrder, moveIds: string[] = [], target = NEW as { driverId: string; routeId: string | null }) => {
    const sorted = sort([o], target, moveIds);
    expect(sorted.refused).toHaveLength(1);
    expect([...sorted.assign, ...sorted.mine, ...sorted.fromDrivers, ...sorted.fromRoutes, ...sorted.onTarget]).toEqual([]);
    return sorted.refused[0]!.reason;
  };

  // Plan, case 3.
  it('puts free, own and confirmed orders in their groups', () => {
    const orders = [
      free('a'),
      order('b'),
      order('c', { driverId: 'bilal' }),
      order('d', { routeId: 'r1', routeNo: 1 }),
    ];
    const sorted = sort(orders, NEW, ['c', 'd']);
    expect(sorted.assign.map((o) => o.id)).toEqual(['a']);
    expect(sorted.mine.map((o) => o.id)).toEqual(['b']);
    expect(sorted.fromDrivers.map((o) => o.id)).toEqual(['c']);
    expect(sorted.fromRoutes.map((o) => o.id)).toEqual(['d']);
    expect(sorted.refused).toEqual([]);
  });

  it.each(['EN_ROUTE_TO_PICKUP', 'AT_PICKUP', 'PICKED_UP', 'AT_DELIVERY'])(
    'includes a %s loose job of this driver as it is',
    (status) => {
      expect(sort([order('a', { status })]).mine).toHaveLength(1);
    },
  );

  it.each(['ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'AT_PICKUP'])(
    'moves a %s order of another driver only when the operator confirmed it',
    (status) => {
      const o = order('a', { status, driverId: 'bilal' });
      expect(sort([o], NEW, ['a']).fromDrivers).toHaveLength(1);
      expect(why(o)).toBe('Now with Bilal');
      expect(why(o, ['something-else'])).toBe('Now with Bilal');
    },
  );

  // Plan, case 10.
  it('takes an order off another route of this driver only when confirmed', () => {
    const o = order('a', { status: 'AT_PICKUP', routeId: 'r1', routeNo: 1 });
    expect(sort([o], NEW, ['a']).fromRoutes).toHaveLength(1);
    expect(why(o)).toBe('Now on Route 1');
  });

  // Plan, case 4.
  it.each(['PICKED_UP', 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY'])(
    'never moves a %s order, confirmed or not',
    (status) => {
      expect(why(order('a', { status, driverId: 'bilal' }), ['a'])).toBe('Already picked up by Bilal');
      expect(why(order('a', { status, routeId: 'r1', routeNo: 1 }), ['a'])).toBe('Already picked up on Route 1');
    },
  );

  it('refuses what is finished, whoever has it', () => {
    expect(why(order('a', { status: 'DELIVERED' }))).toBe('Already delivered');
    expect(why(order('a', { status: 'FAILED' }))).toBe('Marked Failed');
    expect(why(free('a', { status: 'CANCELLED' }))).toBe('Marked Cancelled');
  });

  it('refuses an order with a customer cancellation on file', () => {
    expect(why(free('a', { cancellationOnFile: true }))).toBe('Cancelled by the customer');
  });

  it.each([
    [null, null],
    [0, 0],
    [43.65, null],
  ])('refuses a delivery pin of %s, %s', (receiverLat, receiverLng) => {
    expect(why(free('a', { receiverLat, receiverLng }))).toBe('No delivery pin');
  });

  it('names an order that is gone by its id alone', () => {
    const sorted = sortPlanOrders(['gone'], [], NEW, []);
    expect(sorted.refused).toEqual([
      { id: 'gone', orderNo: null, clientReference: null, reason: 'This order no longer exists' },
    ]);
  });

  it('names a refused order with both its numbers', () => {
    expect(sort([order('a', { status: 'DELIVERED' })]).refused).toEqual([
      { id: 'a', orderNo: 'NO-a', clientReference: 'PO-a', reason: 'Already delivered' },
    ]);
  });

  describe('adding to a route', () => {
    const TARGET = { driverId: ALI, routeId: 'r1' };

    it('has nothing to do for orders already on it, whatever their status', () => {
      const orders = ['ASSIGNED', 'PICKED_UP', 'DELIVERED'].map((status, i) =>
        order(`o${i}`, { status, routeId: 'r1', routeNo: 1 }),
      );
      const sorted = sort(orders, TARGET);
      expect(sorted.onTarget).toHaveLength(3);
      expect(sorted.refused).toEqual([]);
    });

    it('still asks before taking one off a third route', () => {
      const o = order('a', { routeId: 'r2', routeNo: 2 });
      expect(why(o, [], TARGET)).toBe('Now on Route 2');
      expect(sort([o], TARGET, ['a']).fromRoutes).toHaveLength(1);
    });
  });

  it('keeps the order of the request and counts an id once', () => {
    const orders = [free('a'), free('b'), free('c')];
    const sorted = sortPlanOrders(['c', 'a', 'c', 'b'], orders, NEW, []);
    expect(sorted.assign.map((o) => o.id)).toEqual(['c', 'a', 'b']);
  });

  describe('changedOrders', () => {
    const CHANGED = 'Changed while the route was being planned';
    const checked = [free('a'), order('b')];

    it('finds nothing when nothing moved', () => {
      expect(changedOrders(checked, [order('b'), free('a')])).toEqual([]);
    });

    it.each<[string, Partial<PlanOrder>]>([
      ['its status', { status: 'PICKED_UP' }],
      ['its driver', { driverId: 'bilal' }],
      ['its route', { routeId: 'r9' }],
      ['its pin', { receiverLat: 43.7 }],
      ['a cancellation', { cancellationOnFile: true }],
    ])('names an order that changed %s', (_what, over) => {
      expect(changedOrders(checked, [free('a'), order('b', over)])).toEqual([
        { id: 'b', orderNo: 'NO-b', clientReference: 'PO-b', reason: CHANGED },
      ]);
    });

    it('names one that is gone', () => {
      expect(changedOrders(checked, [free('a')]).map((r) => r.id)).toEqual(['b']);
    });

    it('is not put off by an edit that does not touch the plan', () => {
      expect(changedOrders(checked, [free('a'), order('b', { clientReference: 'NEW', driverName: 'Ali K' })])).toEqual([]);
    });
  });
});
