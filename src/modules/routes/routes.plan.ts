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
import { isClosedOff, isOpen } from '../../constants/statusFlow.js';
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

/**
 * The doorsteps of a run in the order they are visited, each as the indices of the
 * points it is made of. Unlike `groupByPin`, a place that comes round again later is a
 * new visit.
 */
export function groupConsecutive(points: LatLng[], tolM: number = STOP_MERGE_M): number[][] {
  const groups: number[][] = [];
  points.forEach((p, i) => {
    const last = groups[groups.length - 1];
    if (last && haversineMetres(points[last[0]!]!, p) <= tolM) last.push(i);
    else groups.push([i]);
  });
  return groups;
}

/** Drops each point that is within tolM metres of the previously KEPT point. Keeps the first. */
export function collapseConsecutive<T extends LatLng>(
  points: T[],
  tolM: number = STOP_MERGE_M,
): T[] {
  return groupConsecutive(points, tolM).map((g) => points[g[0]!]!);
}

/**
 * Whether an order still has a place on this driver's route. It loses it when it is
 * gone, goes to another driver or back to the pool, or is Failed or Cancelled —
 * which keep their driver for the record, so the driver alone cannot tell. A
 * delivered order stays and counts as done.
 */
export function belongsOnRoute(
  order: { driverId: string | null; status: string } | null | undefined,
  driverId: string,
): boolean {
  return !!order && order.driverId === driverId && !isClosedOff(order.status);
}

/** Statuses in which the goods have been collected (on board or handed over). */
export const COLLECTED: ReadonlySet<string> = new Set(['PICKED_UP', 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY', 'DELIVERED']);

/**
 * Progress along a planned route. stops in seq order. mine = still assigned to
 * this route's driver.
 *
 * - `delivered` counts every DELIVERED stop; `total` is every stop.
 * - `pickedUp` counts every stop whose goods are on board or already handed over
 *   (PICKED_UP onwards, DELIVERED included).
 * - `nextSeq` is the first stop the driver still owes (mine and still open).
 * - `outOfOrder` holds delivered stops that jumped the queue: some earlier stop
 *   the driver still owes is not yet delivered. A stop reassigned away
 *   (`mine: false`), failed or cancelled is no longer owed, so it never makes later
 *   ones out of order.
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
    } else if (s.mine && isOpen(s.status) && nextSeq === null) {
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

/** "Route 2". Null is a route from before numbers, when a driver had only the one. */
export function routeName(routeNo: number | null): string {
  return `Route ${routeNo ?? 1}`;
}

/* ------------------------------------------------------------ delivery times */

/**
 * When a route leaves its pickup: null for now, or when the pickup opens if that is
 * later. One signature collects every order, so it opens when the LAST order still to
 * be collected is ready. Orders on board or finished hold nothing up.
 */
export function departureFor(
  orders: { status: string; pickupAfter: Date }[],
  now: Date,
): Date | null {
  const opens = orders
    .filter((o) => isOpen(o.status) && !COLLECTED.has(o.status))
    .reduce((latest, o) => Math.max(latest, o.pickupAfter.getTime()), 0);
  return opens > now.getTime() ? new Date(opens) : null;
}

/** Of the orders dropped at one stop, the earliest deadline is the stop's. */
export function earliest(dates: Date[]): Date | null {
  return dates.length === 0 ? null : new Date(Math.min(...dates.map((d) => d.getTime())));
}

/** An order as the answer to a planning request names it. */
export interface OrderRef {
  consignmentId: string;
  orderNo: string;
  clientReference: string | null;
}

export interface LateStop extends OrderRef {
  arrivesAt: Date;
  dueAt: Date;
}

/**
 * The orders reached after their own Deliver before, in the order given. Compared by
 * whole minutes, which is what the operator reads; and each order by its own deadline,
 * although the earliest one at an address is what the stop was planned for.
 */
export function lateStops(
  stops: (OrderRef & { deliverBefore: Date; arrivesAt: Date | null })[],
): LateStop[] {
  const minute = (d: Date) => Math.floor(d.getTime() / 60_000);
  return stops.flatMap(({ consignmentId, orderNo, clientReference, deliverBefore, arrivesAt }) =>
    arrivesAt && minute(arrivesAt) > minute(deliverBefore)
      ? [{ consignmentId, orderNo, clientReference, arrivesAt, dueAt: deliverBefore }]
      : [],
  );
}

/**
 * What is still to drive on a route, and from where. `stops` are in saved order;
 * `added` are orders about to join it.
 *
 * Finished stops keep their place in front and are never sent to Google. The van goes
 * on from the door it delivered to last, unless something still has to be collected:
 * then it goes back to the route's pickup first.
 */
export function workAhead<T extends LatLng & { status: string; deliveredAt: Date | null }>(
  start: LatLng,
  stops: T[],
  added: { status: string }[] = [],
): { finished: T[]; open: T[]; origin: LatLng } {
  const finished = stops.filter((s) => !isOpen(s.status));
  const open = stops.filter((s) => isOpen(s.status));
  const last = finished
    .filter((s) => s.status === 'DELIVERED')
    .reduce<T | null>(
      (a, b) => (a && (a.deliveredAt?.getTime() ?? 0) > (b.deliveredAt?.getTime() ?? 0) ? a : b),
      null,
    );
  const goesOn = last && [...open, ...added].every((s) => COLLECTED.has(s.status));
  return { finished, open, origin: goesOn ? { lat: last.lat, lng: last.lng } : start };
}

/* -------------------------------------------------------- what the phone holds */

export interface SentStop {
  consignmentId: string;
  lat: number;
  lng: number;
}

/** The stored copy of the last Send, or null for a route Sent before copies were kept. */
export function readSentStops(raw: unknown): SentStop[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SentStop[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { consignmentId, lat, lng } = item as Record<string, unknown>;
    if (typeof consignmentId === 'string' && typeof lat === 'number' && typeof lng === 'number') {
      out.push({ consignmentId, lat, lng });
    }
  }
  return out;
}

/** One ACTIVE route: what the plan holds now and what the phone was last given. */
export interface RouteShare {
  id: string;
  sentAt: Date | null;
  /** The ids of `readSentStops`; null when no copy was kept. */
  sentIds: string[] | null;
  stopIds: string[];
}

/** A route as it is stored, as far as these orders of it go. */
export function shareOf(
  route: { id: string; sentAt: Date | null; sentStops: unknown },
  stopIds: string[],
): RouteShare {
  const sentIds = readSentStops(route.sentStops)?.map((s) => s.consignmentId) ?? null;
  return { id: route.id, sentAt: route.sentAt, sentIds, stopIds };
}

/** The orders the phone was given with this route. */
function sentWith(route: RouteShare): string[] {
  return route.sentAt === null ? [] : (route.sentIds ?? route.stopIds);
}

/**
 * Orders the phone must not list yet: on a plan that was never Sent, or added since the
 * last Send. The caller hides only those not started, because work under way is always
 * listed.
 *
 * `onlyRouteId` is for an app that shows one route (null: it shows none now): the
 * orders of its other routes wait too, or they would look like loose jobs. Left out, the
 * app shows every sent route.
 */
export function hiddenOrderIds(routes: RouteShare[], onlyRouteId?: string | null): string[] {
  const hidden = new Set<string>();
  for (const route of routes) {
    const sent = sentWith(route);
    const waits = onlyRouteId !== undefined && route.id !== onlyRouteId;
    const shown = new Set(waits ? [] : sent);
    for (const id of [...route.stopIds, ...sent]) if (!shown.has(id)) hidden.add(id);
  }
  return [...hidden];
}

/**
 * Whether the phone lists an order the driver holds, so whether he may be told that it
 * went. `route` is the ACTIVE route it is on, or null for a loose job.
 */
export function isOnPhone(
  order: { id: string; status: string },
  route: RouteShare | null,
): boolean {
  return order.status !== 'ASSIGNED' || route === null || sentWith(route).includes(order.id);
}

/**
 * The route an app that shows only one gets: the one with work under way, else one that
 * was begun, else the one Sent first. It stays the answer until its work is done, whatever
 * is Sent, Resent or corrected meanwhile, or the screens would change route in the middle
 * of loading. So what is delivered on another route does not outweigh what he is doing on
 * this one. `sentAt` moves on every Resend, so `firstSentAt` decides.
 *
 * `statuses` are those of the orders it was last Sent with that still belong on it.
 */
export function routeForOldApp<
  T extends {
    id: string;
    sentAt: Date | null;
    firstSentAt: Date | null;
    statuses: readonly string[];
  },
>(routes: readonly T[]): T | null {
  const progress = ({ statuses }: T) => {
    const started = statuses.filter((s) => s !== 'ASSIGNED');
    if (started.some(isOpen)) return 2;
    return started.length > 0 ? 1 : 0;
  };
  const firstSent = (r: T) => (r.firstSentAt ?? r.sentAt)?.getTime() ?? 0;
  const [first] = routes
    .filter((r) => r.sentAt !== null && r.statuses.some(isOpen))
    .sort(
      (a, b) =>
        progress(b) - progress(a) ||
        firstSent(a) - firstSent(b) ||
        (a.id < b.id ? -1 : 1),
    );
  return first ?? null;
}

/* --------------------------------------------- which orders may go on a route */

/** Everything the rules below read about one order. */
export interface PlanOrder {
  id: string;
  orderNo: string;
  clientReference: string | null;
  status: string;
  driverId: string | null;
  driverName: string | null;
  /** The ACTIVE route it is on. Null when that route is not its driver's: the stop is a leftover. */
  routeId: string | null;
  routeNo: number | null;
  receiverLat: number | null;
  receiverLng: number | null;
  /** A customer cancellation stands in the Ops Log. */
  cancellationOnFile: boolean;
}

/** An order the plan cannot take, as `409 ORDERS_CHANGED` lists it. `reason` is for the operator to read. */
export interface PlanRefusal {
  id: string;
  /** Null for an order that is gone, and then so is `clientReference`. */
  orderNo: string | null;
  clientReference: string | null;
  reason: string;
}

export interface PlanTarget {
  driverId: string;
  /** Add to this route. Null for a new one. */
  routeId: string | null;
}

/** The orders of one plan request, each in exactly one group, in the order asked for. */
export interface PlanSort<T extends PlanOrder> {
  /** Free: they get this driver. */
  assign: T[];
  /** Already this driver's and on no route. A started one keeps its status. */
  mine: T[];
  /** Another driver's, not picked up, and the operator confirmed the move. */
  fromDrivers: T[];
  /** Off another route of this driver, not picked up, and confirmed. */
  fromRoutes: T[];
  /** Already on the route that is being added to: nothing to do. */
  onTarget: T[];
  refused: PlanRefusal[];
}

function refusal(o: PlanOrder, reason: string): PlanRefusal {
  return { id: o.id, orderNo: o.orderNo, clientReference: o.clientReference, reason };
}

/** Why nobody could put this order on a route now, or null. */
function notRoutable(o: PlanOrder): string | null {
  if (o.status === 'DELIVERED') return 'Already delivered';
  if (o.status === 'FAILED') return 'Marked Failed';
  if (o.status === 'CANCELLED') return 'Marked Cancelled';
  if (o.cancellationOnFile) return 'Cancelled by the customer';
  if (!plottable(o.receiverLat, o.receiverLng)) return 'No delivery pin';
  return null;
}

/**
 * Sorts the orders of a plan request. The console previews with the same rules; this
 * is the one that decides.
 *
 * `moveIds` are the orders the operator agreed to take from another driver or another
 * route. An order that turns out to need that and is not among them is refused, so
 * nothing moves that he did not see. Goods already collected never move: they are in
 * somebody's van.
 */
export function sortPlanOrders<T extends PlanOrder>(
  ids: readonly string[],
  orders: readonly T[],
  target: PlanTarget,
  moveIds: readonly string[],
): PlanSort<T> {
  const byId = new Map(orders.map((o) => [o.id, o]));
  const confirmed = new Set(moveIds);
  const out: PlanSort<T> = {
    assign: [],
    mine: [],
    fromDrivers: [],
    fromRoutes: [],
    onTarget: [],
    refused: [],
  };

  for (const id of new Set(ids)) {
    const o = byId.get(id);
    if (!o) {
      out.refused.push({
        id,
        orderNo: null,
        clientReference: null,
        reason: 'This order no longer exists',
      });
      continue;
    }
    // First, so that a repeated Add finds its orders here even when one was delivered since.
    if (o.routeId !== null && o.routeId === target.routeId) {
      out.onTarget.push(o);
      continue;
    }

    const reason = notRoutable(o);
    if (reason) {
      out.refused.push(refusal(o, reason));
      continue;
    }
    if (o.driverId === null) {
      out.assign.push(o);
      continue;
    }

    const otherDriver = o.driverId !== target.driverId;
    if (!otherDriver && o.routeId === null) {
      out.mine.push(o);
      continue;
    }

    const who = o.driverName ?? 'another driver';
    if (COLLECTED.has(o.status)) {
      const where = otherDriver ? `by ${who}` : `on ${routeName(o.routeNo)}`;
      out.refused.push(refusal(o, `Already picked up ${where}`));
    } else if (!confirmed.has(id)) {
      const where = otherDriver ? `with ${who}` : `on ${routeName(o.routeNo)}`;
      out.refused.push(refusal(o, `Now ${where}`));
    } else {
      (otherDriver ? out.fromDrivers : out.fromRoutes).push(o);
    }
  }
  return out;
}

/**
 * The orders that are no longer as they were checked, once the rows are locked. Google
 * can take two minutes: a parcel signed for meanwhile must not lose its driver, and a
 * corrected address must not be planned at the old one.
 */
export function changedOrders(
  checked: readonly PlanOrder[],
  now: readonly PlanOrder[],
): PlanRefusal[] {
  const byId = new Map(now.map((o) => [o.id, o]));
  return checked
    .filter((was) => {
      const is = byId.get(was.id);
      return (
        !is ||
        is.status !== was.status ||
        is.driverId !== was.driverId ||
        is.routeId !== was.routeId ||
        is.receiverLat !== was.receiverLat ||
        is.receiverLng !== was.receiverLng ||
        is.cancellationOnFile !== was.cancellationOnFile
      );
    })
    .map((o) => refusal(o, 'Changed while the route was being planned'));
}
