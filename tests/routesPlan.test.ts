import { describe, it, expect } from 'vitest';
import {
  STOP_MERGE_M,
  groupByPin,
  chooseOpenEnd,
  collapseConsecutive,
  routeProgress,
  type LatLng,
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

  it('has no next stop once everything is delivered', () => {
    const p = routeProgress([stop(1, 'DELIVERED'), stop(2, 'DELIVERED')]);
    expect(p.delivered).toBe(2);
    expect(p.total).toBe(2);
    expect(p.nextSeq).toBeNull();
    expect([...p.outOfOrder]).toEqual([]);
  });

  it('handles an empty route', () => {
    const p = routeProgress([]);
    expect(p).toEqual({ delivered: 0, total: 0, nextSeq: null, outOfOrder: new Set() });
  });
});
