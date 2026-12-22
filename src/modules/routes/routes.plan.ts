/**
 * Pure planning helpers for planned routes.
 *
 * No database, no network, no clock: every function here takes plain values and
 * returns plain values, so the rules can be unit-tested on their own and reused
 * by the service without dragging Prisma or Google Routes along.
 *
 * Distances are straight-line metres. That is fine for what these helpers decide
 * (is this the same doorstep? which end of the run is the far end?), and the
 * honest road cost of the chosen order still comes from the routing engine.
 */
import { haversineMetres, plottable } from '../../utils/geo.js';

/** Two stops within this many metres are treated as the same pin. */
export const STOP_MERGE_M = 15;

/**
 * A sender within this many metres of the route's start is collected at the start —
 * the same tolerance the console uses to prefill Start from the most common sender pin.
 */
export const SAME_PICKUP_M = 200;

export interface LatLng {
  lat: number;
  lng: number;
}

/**
 * Where a routed order is collected, as the driver's phone groups it:
 * - `START` — at the route's start, part of the one shared pickup;
 * - `ELSEWHERE` — at some other address, collected on its own;
 * - `UNKNOWN` — the sender has no usable pin, so nobody can say.
 */
export type PickupMode = 'START' | 'ELSEWHERE' | 'UNKNOWN';

export function pickupModeFor(
  sender: { lat: number | null | undefined; lng: number | null | undefined },
  start: { lat: number; lng: number },
): PickupMode {
  const lat = sender.lat ?? null;
  const lng = sender.lng ?? null;
  if (lat === null || lng === null || !plottable(lat, lng)) return 'UNKNOWN';
  return haversineMetres({ lat, lng }, start) <= SAME_PICKUP_M ? 'START' : 'ELSEWHERE';
}

/**
 * Indices grouped so that every point within tolM metres of a group's FIRST point
 * joins that group. Groups are ordered by first appearance; indices inside a group
 * keep input order.
 *
 * Anchored on the first point on purpose: comparing against any member would let
 * a chain of near neighbours creep a "single pin" down a whole street.
 */
export function groupByPin(points: LatLng[], tolM: number = STOP_MERGE_M): number[][] {
  const groups: number[][] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const home = groups.find((g) => haversineMetres(points[g[0]!]!, p) <= tolM);
    if (home) home.push(i);
    else groups.push([i]);
  }
  return groups;
}

/**
 * For a one-way run from `start`, the index into `pts` of the best LAST stop:
 * nearest-neighbour from start, then 2-opt on an open path (straight-line metres).
 * pts.length >= 1; returns 0 when length is 1.
 */
export function chooseOpenEnd(start: LatLng, pts: LatLng[]): number {
  if (pts.length <= 1) return 0;

  // Nearest neighbour from the start.
  const order: number[] = [];
  const used = new Array<boolean>(pts.length).fill(false);
  let cur = start;
  for (let step = 0; step < pts.length; step++) {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < pts.length; i++) {
      if (used[i]) continue;
      const d = haversineMetres(cur, pts[i]!);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    used[best] = true;
    order.push(best);
    cur = pts[best]!;
  }

  // 2-opt on an open path. The start is fixed; the end is free, so reversing a
  // tail segment (j = last) only changes the one edge going into it.
  const at = (k: number): LatLng => (k < 0 ? start : pts[order[k]!]!);
  const n = order.length;
  const EPS = 1e-6;
  let improved = true;
  for (let pass = 0; improved && pass < 100; pass++) {
    improved = false;
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        const before =
          haversineMetres(at(i - 1), at(i)) + (j + 1 < n ? haversineMetres(at(j), at(j + 1)) : 0);
        const after =
          haversineMetres(at(i - 1), at(j)) + (j + 1 < n ? haversineMetres(at(i), at(j + 1)) : 0);
        if (after < before - EPS) {
          order.splice(i, j - i + 1, ...order.slice(i, j + 1).reverse());
          improved = true;
        }
      }
    }
  }

  return order[n - 1]!;
}

/** Drops each point that is within tolM metres of the previously KEPT point. Keeps the first. */
export function collapseConsecutive<T extends LatLng>(
  points: T[],
  tolM: number = STOP_MERGE_M,
): T[] {
  const out: T[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && haversineMetres(last, p) <= tolM) continue;
    out.push(p);
  }
  return out;
}

/** Statuses in which the goods have been collected (on board or handed over). */
const COLLECTED = new Set(['PICKED_UP', 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY', 'DELIVERED']);

/**
 * Progress along a planned route. stops in seq order. mine = still assigned to
 * this route's driver.
 *
 * - `delivered` counts every DELIVERED stop; `total` is every stop.
 * - `pickedUp` counts every stop whose goods are on board or already handed over
 *   (PICKED_UP onwards, DELIVERED included).
 * - `nextSeq` is the first stop the driver still owes (mine and not delivered).
 * - `outOfOrder` holds delivered stops that jumped the queue: some earlier stop
 *   the driver still owes is not yet delivered. A stop reassigned away
 *   (`mine: false`) is no longer owed, so it never makes later ones out of order.
 */
export function routeProgress(stops: { seq: number; status: string; mine: boolean }[]): {
  delivered: number;
  total: number;
  pickedUp: number;
  nextSeq: number | null;
  outOfOrder: Set<number>;
} {
  const sorted = [...stops].sort((a, b) => a.seq - b.seq);
  let delivered = 0;
  let pickedUp = 0;
  let nextSeq: number | null = null;
  const outOfOrder = new Set<number>();

  for (const s of sorted) {
    if (COLLECTED.has(s.status)) pickedUp++;
    if (s.status === 'DELIVERED') {
      delivered++;
      if (nextSeq !== null) outOfOrder.add(s.seq);
    } else if (s.mine && nextSeq === null) {
      nextSeq = s.seq;
    }
  }

  return { delivered, total: stops.length, pickedUp, nextSeq, outOfOrder };
}

/**
 * The stand-in line drawn when no road calculation matches the current order:
 * start, the stops (one point per doorstep, as the engine would be sent them),
 * then the end when there is one. `[lat, lng]` pairs, like the engine's line.
 */
export function straightLine(
  start: LatLng,
  stops: LatLng[],
  end?: LatLng | null,
): [number, number][] {
  return [
    [start.lat, start.lng],
    ...collapseConsecutive(stops).map((p): [number, number] => [p.lat, p.lng]),
    ...(end ? [[end.lat, end.lng] as [number, number]] : []),
  ];
}

/**
 * Whether the saved line and totals were calculated for the order as it stands:
 * the calculation's version is the route's version, and there is a line to draw.
 */
export function isAccurate(r: {
  version: number;
  calculatedVersion: number | null;
  plannedLine: unknown;
}): boolean {
  return (
    r.calculatedVersion === r.version && Array.isArray(r.plannedLine) && r.plannedLine.length > 0
  );
}

/**
 * A path → consecutive pieces of at most `maxIntermediates + 2` points that share their
 * joints, so each piece fits one Routes call (25 intermediates) and the pieces join
 * end-to-start into the whole line. Lets a route longer than one call still be drawn.
 * [] for fewer than 2 points.
 */
export function chunkPath<T>(points: T[], maxIntermediates: number): T[][] {
  if (points.length < 2) return [];
  const step = Math.max(1, maxIntermediates + 1);
  const out: T[][] = [];
  for (let i = 0; i < points.length - 1; i += step) {
    out.push(points.slice(i, Math.min(i + step + 1, points.length)));
  }
  return out;
}
