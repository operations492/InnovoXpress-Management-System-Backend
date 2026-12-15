import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';
import { haversineMetres, plottable, type LatLng } from '../../utils/geo.js';
import type { CreateRouteInput, ReorderRouteInput } from '../../schemas/route.schema.js';
import * as engine from '../routing/routing.google.js';
import { notifyDriverRoute } from './routes.notify.js';
import { chooseOpenEnd, collapseConsecutive, groupByPin, routeProgress } from './routes.plan.js';
import * as repo from './routes.repository.js';

/**
 * Planned delivery runs.
 *
 * A route is a PLAN. It records an intended visiting order and nothing else — it
 * gates no status, demands no proof, and modifies no existing table. The consignment
 * lifecycle behaves exactly as it did before this module existed; delete both route
 * tables and the system carries on unchanged.
 *
 * Two rules carry the whole design:
 *
 *  1. **The sequence is stored, the line never is.** "Visit this order seventh" is a
 *     decision, and nothing else in the database records it. Geometry is regenerated
 *     from the routing engine on every read (behind its TTL cache), so the drawing
 *     cannot disagree with the stops.
 *
 *  2. **The computer suggests, the operator decides.** `/trip` picks an order only
 *     when explicitly asked. `/route` draws whatever order is currently saved and
 *     reports its honest cost even when that is worse — a dispatcher may know about
 *     a gate that closes at five.
 *
 * A plan reaches the driver only when an operator presses Send (`sendRoute`). From
 * then on every change to it — reorder, a removed stop, a replacement, a clear — is
 * pushed to the driver's phone, which reads the Sent plan through `driverRoute`.
 */

const unavailable = (message: string) => new AppError(503, 'SERVICE_UNAVAILABLE', message);

const REPLACED = "This route was replaced — open the driver's current route";
const STALE = 'This route changed while you were editing it — reload and try again';

/** Why a stop no longer matches what the plan assumed. Derived on read, never stored. */
export type StopIssue = 'delivered' | 'reassigned' | 'unassigned' | 'address-moved' | 'out-of-order';

/** How far a delivery pin may drift before the plan counts as out of date. */
const DRIFT_TOLERANCE_M = 50;

type RouteNotice = Parameters<typeof notifyDriverRoute>[1];
type StopConsignment = repo.RouteStopRow['consignment'];

function assertRoutable(driver: { active: boolean; onShift: boolean; name: string } | null) {
  if (!driver) throw AppError.notFound('Driver not found');
  if (!driver.active) throw AppError.badRequest(`Driver "${driver.name}" is inactive`);
  // The same rule the single assign endpoint enforces: planning work for someone
  // who has gone home is planning work nobody will do.
  if (!driver.onShift) {
    throw AppError.conflict(
      `Driver "${driver.name}" is off shift — they must clock on before taking new work`,
    );
  }
}

/** Fire-and-forget push to the route's driver. `notifyDriverRoute` never throws. */
function tellDriver(kind: RouteNotice, route: repo.RouteRow, stops = route.stops.length) {
  notifyDriverRoute(route.driverId, kind, {
    routeId: route.id,
    stops,
    startLabel: route.startLabel,
  });
}

/**
 * Progress along the saved order. Seq is the position in the saved order (1-based),
 * the same number the console and the phone both show.
 */
function progressOf(route: repo.RouteRow) {
  return routeProgress(
    route.stops.map((s, i) => ({
      seq: i + 1,
      status: s.consignment.status,
      mine: s.consignment.driverId === route.driverId,
    })),
  );
}

/** The four window times, as the repository's stop select carries them. */
function windowOf(c: StopConsignment) {
  return {
    pickupAfter: c.pickupAfter,
    pickupBefore: c.pickupBefore,
    deliverAfter: c.deliverAfter,
    deliverBefore: c.deliverBefore,
  };
}

/**
 * Turn a saved route into something drawable.
 *
 * Geometry is fetched here, on every read. If the engine is unreachable the route
 * still comes back — stops, order and stored totals intact — with only the line
 * missing, so a dispatcher can read and reorder a plan while the engine is down.
 */
async function present(route: repo.RouteRow) {
  const progress = progressOf(route);

  const stops = route.stops.map((s, i) => {
    const c = s.consignment;
    const seq = i + 1;

    const issues: StopIssue[] = [];
    if (c.status === 'DELIVERED') issues.push('delivered');
    else if (c.driverId === null) issues.push('unassigned');
    else if (c.driverId !== route.driverId) issues.push('reassigned');

    /*
     * The snapshot earning its keep. A delivery address edited after planning leaves
     * the driver heading somewhere the plan never chose, and comparing the stored
     * coordinates against the order's current ones is the only way to notice —
     * the old value exists nowhere else once the consignment is updated.
     */
    if (
      plottable(c.receiverLat, c.receiverLng) &&
      haversineMetres(
        { lat: s.plannedLat, lng: s.plannedLng },
        { lat: c.receiverLat as number, lng: c.receiverLng as number },
      ) > DRIFT_TOLERANCE_M
    ) {
      issues.push('address-moved');
    }

    // Delivered ahead of an earlier stop still waiting. Information, not a fault.
    if (progress.outOfOrder.has(seq)) issues.push('out-of-order');

    return {
      seq,
      consignmentId: c.id,
      orderNo: c.orderNo,
      status: c.status,
      priority: c.priority,
      receiverName: c.receiverName,
      receiverLine1: c.receiverLine1,
      receiverProvince: c.receiverProvince,
      receiverCity: c.receiverCity,
      pickupAfter: c.pickupAfter,
      deliverBefore: c.deliverBefore,
      /** Where the plan put this stop, not where the order says it is today. */
      lat: s.plannedLat,
      lng: s.plannedLng,
      issues,
    };
  });

  /*
   * The line follows the SAVED order — routeThrough, not optimiseTrip. Using the
   * optimiser here would silently draw a different route than the one on screen.
   * Orders at one address sit next to each other and are one waypoint to the
   * engine; sending each would spend the waypoint cap on a building visited once.
   */
  const waypoints: LatLng[] = [
    { lat: route.startLat, lng: route.startLng },
    ...collapseConsecutive(stops.map((s) => ({ lat: s.lat, lng: s.lng }))),
    ...(route.endLat !== null && route.endLng !== null
      ? [{ lat: route.endLat, lng: route.endLng }]
      : []),
  ];

  let line: engine.RoadRoute | null = null;
  let geometryError: string | null = null;
  try {
    line = await engine.routeThrough(waypoints);
  } catch (err) {
    console.warn('[routes] Routing engine unavailable while drawing a route:', err);
    geometryError = 'Routing engine unavailable — the order is shown without its line';
  }

  return {
    id: route.id,
    driver: route.driver,
    status: route.status,
    version: route.version,
    start: { lat: route.startLat, lng: route.startLng, label: route.startLabel },
    end:
      route.endLat !== null && route.endLng !== null
        ? { lat: route.endLat, lng: route.endLng, label: route.endLabel }
        : null,
    sequenceSource: route.sequenceSource,
    optimisedAt: route.optimisedAt,
    createdAt: route.createdAt,
    stops,
    /** `[lat, lng]` pairs through the saved order. Empty when the engine is unreachable. */
    points: line?.points ?? [],
    distanceM: line?.distanceM ?? route.plannedDistanceM,
    durationS: line?.durationS ?? route.plannedDurationS,
    geometryError,
    /** Stops that changed underneath the plan. A flag for a human, never an action. */
    needsReview: stops.some((s) =>
      s.issues.some((issue) => issue !== 'delivered' && issue !== 'out-of-order'),
    ),
    progress: { delivered: progress.delivered, total: progress.total },
    /** The first of the driver's stops still to deliver, in the saved order. */
    nextSeq: progress.nextSeq,
    /** When an operator last pressed Send, and which version the driver was given. */
    sent: route.sentAt ? { at: route.sentAt, version: route.sentVersion } : null,
    /** Edited since the last Send — the driver has been pushed, but it is worth a glance. */
    changedSinceSent: !!route.sentAt && route.version > (route.sentVersion ?? 0),
    /** Whether these totals account for live traffic. Follows the engine. */
    trafficAware: engine.TRAFFIC_AWARE,
  };
}

/** Re-read a route after a write, present it, and keep its stored totals honest. */
async function presentSaved(routeId: string) {
  const updated = await present((await repo.findById(routeId))!);
  if (updated.distanceM !== null && updated.durationS !== null) {
    await repo.setPlannedTotals(routeId, updated.distanceM, updated.durationS);
  }
  return updated;
}

/* ------------------------------------------------------------------ */
/* ordering                                                            */
/* ------------------------------------------------------------------ */

/** One drop as the orderer sees it: an order and where it is delivered. */
interface Drop {
  id: string;
  lat: number;
  lng: number;
}

interface StopOrder {
  /** Consignment ids in visiting order; orders at one address are consecutive. */
  ids: string[];
  /** The optimiser's tour, or null when it found none or was not needed. */
  plan: engine.TripPlan | null;
  /**
   * True when the order was fixed without the optimiser — one address, or at most
   * one stop free to move — so there is no tour and the totals are unknown.
   */
  trivial: boolean;
}

/**
 * The one way stops are put in order — shared by createRoute and the optimise
 * preview, so a preview proposes exactly the order a fresh route would get.
 *
 *  - Orders at one address merge into one stop (`groupByPin`): the driver parks once.
 *  - The cap counts MERGED stops, because that is what the engine is sent.
 *  - Always one-way. With no end named, the stop best left for last is chosen
 *    (`chooseOpenEnd`) and pinned as the destination, rather than asking for a
 *    round trip and ignoring the drive home — which optimised a leg nobody drives.
 */
async function orderStops(
  start: LatLng,
  drops: Drop[],
  end: LatLng | null,
  context: { log: string; unavailable: string },
): Promise<StopOrder> {
  const groups = groupByPin(drops.map((d) => ({ lat: d.lat, lng: d.lng })));

  // Before any engine call, and outside the 503 conversion below: too many stops
  // is the operator's to fix, not an outage.
  const max = env.GOOGLE_ROUTES_MAX_WAYPOINTS;
  if (groups.length > max) {
    throw AppError.badRequest(
      `A route can have at most ${max} stops — this one has ${groups.length}. Split the orders into two routes.`,
    );
  }

  const natural = groups.map((_, g) => g);
  const expand = (groupOrder: number[]) =>
    groupOrder.flatMap((g) => groups[g].map((d) => drops[d].id));

  if (groups.length <= 1) return { ids: expand(natural), plan: null, trivial: true };

  const reps: LatLng[] = groups.map((g) => ({ lat: drops[g[0]].lat, lng: drops[g[0]].lng }));

  /*
   * `slots[k]` is the group sitting at points[k + 1]. With a named end every group
   * is free to move and the end follows them; with none, the chosen last stop goes
   * to the back and is pinned as the destination.
   */
  let slots: number[];
  if (end) {
    slots = natural;
  } else {
    const last = chooseOpenEnd(start, reps);
    slots = [...natural.filter((g) => g !== last), last];
  }

  /*
   * At most one stop free to move: the order is already decided. The optimiser's
   * shortcut for that case answers 0 m / 0 s, which must never be stored or shown as
   * the cost of a real run, so it is not asked — the totals stay unknown and the
   * caller costs the order through its line, as it does a no-tour fallback.
   */
  const movable = end ? slots.length : slots.length - 1;
  if (movable <= 1) return { ids: expand(slots), plan: null, trivial: true };

  const points: LatLng[] = [start, ...slots.map((g) => reps[g]), ...(end ? [end] : [])];

  let plan: engine.TripPlan | null;
  try {
    plan = await engine.optimiseTrip(points, { fixedEnd: true });
  } catch (err) {
    console.warn(`[routes] Routing engine unavailable while ${context.log}:`, err);
    throw unavailable(context.unavailable);
  }

  /*
   * `plan.order` holds indices into `points` in visiting order. Index 0 is the start,
   * 1..slots.length are the groups (the last of them pinned when no end was named),
   * and a named end sits after them and is dropped here.
   *
   * When no tour comes back, fall back to the selection order rather than discarding
   * the operator's work — a route in a poor order can be re-optimised, a lost
   * selection cannot.
   */
  const groupOrder = plan
    ? plan.order.filter((i) => i >= 1 && i <= slots.length).map((i) => slots[i - 1])
    : natural;

  return { ids: expand(groupOrder), plan, trivial: false };
}

/* ------------------------------------------------------------------ */
/* create                                                              */
/* ------------------------------------------------------------------ */

/**
 * Plan a run.
 *
 * Assignment is deliberately NOT done here. Bulk assign is its own endpoint with its
 * own partial-failure semantics, and folding the two together would produce a route
 * that half-exists when order 37 turns out to be already collected. This requires the
 * orders to belong to the driver already, which the console does first.
 */
export async function createRoute(input: CreateRouteInput, actorId: string) {
  const driver = await repo.findDriver(input.driverId);
  assertRoutable(driver);

  if (input.clientKey) {
    // A double-tapped Save returns the route the first tap made, rather than
    // superseding it with an identical one.
    const existing = await repo.findByClientKey(input.driverId, input.clientKey);
    if (existing) return present(existing);
  }

  if (!plottable(input.start.lat, input.start.lng)) {
    throw AppError.badRequest('The start location is not a usable coordinate');
  }
  if (input.end && !plottable(input.end.lat, input.end.lng)) {
    throw AppError.badRequest('The end location is not a usable coordinate');
  }

  const unique = [...new Set(input.consignmentIds)];
  const orders = await repo.findConsignmentsForRoute(unique);

  const found = new Map(orders.map((o) => [o.id, o]));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw AppError.badRequest(`${missing.length} of the selected orders no longer exist`);
  }

  /*
   * Refuse the whole request rather than quietly planning around the problems, and
   * always name the offenders: with fifty selected, "some of these cannot be routed"
   * tells an operator nothing they can act on.
   */
  const unpinned = orders.filter((o) => !plottable(o.receiverLat, o.receiverLng));
  if (unpinned.length > 0) {
    throw AppError.conflict(
      `${unpinned.length} order(s) have no delivery pin and cannot be routed: ` +
        unpinned.map((o) => o.orderNo).join(', '),
    );
  }

  const notTheirs = orders.filter((o) => o.driverId !== input.driverId);
  if (notTheirs.length > 0) {
    throw AppError.conflict(
      `${notTheirs.length} order(s) are not assigned to ${driver!.name} — assign them first: ` +
        notTheirs.map((o) => o.orderNo).join(', '),
    );
  }

  const delivered = orders.filter((o) => o.status === 'DELIVERED');
  if (delivered.length > 0) {
    throw AppError.conflict(
      `${delivered.length} order(s) are already delivered: ` +
        delivered.map((o) => o.orderNo).join(', '),
    );
  }

  // Selection order, so the no-tour fallback really is the operator's own order.
  const order = await orderStops(
    { lat: input.start.lat, lng: input.start.lng },
    unique.map((id) => {
      const o = found.get(id)!;
      return { id, lat: o.receiverLat as number, lng: o.receiverLng as number };
    }),
    input.end ? { lat: input.end.lat, lng: input.end.lng } : null,
    {
      log: 'optimising',
      unavailable:
        'The routing engine is unavailable, so an optimal order cannot be worked out right now',
    },
  );
  const ordered = order.ids.map((id) => found.get(id)!);

  // Read before the create supersedes it: a driver holding a Sent plan must hear it is gone.
  const previous = await repo.findActiveByDriver(input.driverId);

  const routeId = await repo.createRoute({
    driverId: input.driverId,
    start: input.start,
    end: input.end,
    createdById: actorId,
    clientKey: input.clientKey,
    plannedDistanceM: order.plan?.distanceM ?? null,
    plannedDurationS: order.plan?.durationS ?? null,
    stops: ordered.map((o) => ({
      consignmentId: o.id,
      plannedLat: o.receiverLat as number,
      plannedLng: o.receiverLng as number,
    })),
  });

  if (previous?.sentAt) tellDriver('route-cancelled', previous);

  /*
   * Store what the route really costs, not what the optimiser quoted. The line
   * just drawn through the saved order is the honest figure, so it replaces the
   * optimiser's totals — the same thing `reorder` does after a drag.
   */
  return presentSaved(routeId);
}

/* ------------------------------------------------------------------ */
/* read, send, reorder, remove, optimise, clear                        */
/* ------------------------------------------------------------------ */

/** What the DRIVERS tab loads. Null when the driver has no live plan. */
export async function activeRoute(driverId: string) {
  const route = await repo.findActiveByDriver(driverId);
  return route ? present(route) : null;
}

/**
 * Hand the plan to the driver. Until this, a route is the dispatcher's sketch and
 * the phone does not see it. Sending again re-stamps the version the driver holds.
 */
export async function sendRoute(routeId: string, userId: string) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict(REPLACED);

  // Null when a newer plan superseded this one between the read and the write.
  const sent = await repo.markSent(routeId, userId);
  if (!sent) throw AppError.conflict(REPLACED);

  tellDriver('route-assigned', sent);
  return present(sent);
}

export interface DriverRouteStopDto {
  seq: number;
  consignmentId: string;
  orderNo: StopConsignment['orderNo'];
  status: StopConsignment['status'];
  receiverName: StopConsignment['receiverName'];
  receiverLine1: StopConsignment['receiverLine1'];
  receiverCity: StopConsignment['receiverCity'];
  receiverProvince: StopConsignment['receiverProvince'];
  /** Where the plan put this stop — the same point the console draws. */
  lat: number;
  lng: number;
  pickupAfter: Date | null;
  pickupBefore: Date | null;
  deliverAfter: Date | null;
  deliverBefore: Date | null;
}

export interface DriverRouteDto {
  id: string;
  version: number;
  sentAt: Date | null;
  start: { lat: number; lng: number; label: string | null };
  end: { lat: number; lng: number; label: string | null } | null;
  progress: { delivered: number; total: number };
  nextSeq: number | null;
  stops: DriverRouteStopDto[];
}

/**
 * The Sent plan as the driver's phone reads it.
 *
 * The phone polls this, so it makes NO routing-engine call: no line, no totals,
 * only the stored order. Stops whose order has since gone to someone else (or back
 * to the pool) are left out, but the rest keep their seq so "stop 4" means the same
 * thing on the phone as on the console.
 */
export async function driverRoute(driverId: string): Promise<{ data: DriverRouteDto | null }> {
  const route = await repo.findSentActiveRouteForDriver(driverId);
  if (!route) return { data: null };

  const stops: DriverRouteStopDto[] = [];
  route.stops.forEach((s, i) => {
    const c = s.consignment;
    if (c.driverId !== route.driverId) return;
    stops.push({
      seq: i + 1,
      consignmentId: c.id,
      orderNo: c.orderNo,
      status: c.status,
      receiverName: c.receiverName,
      receiverLine1: c.receiverLine1,
      receiverCity: c.receiverCity,
      receiverProvince: c.receiverProvince,
      lat: s.plannedLat,
      lng: s.plannedLng,
      ...windowOf(c),
    });
  });

  // From the driver's own stops only — the list returned below — so the count the
  // phone shows never includes an order that has gone to someone else.
  const progress = routeProgress(stops.map((s) => ({ seq: s.seq, status: s.status, mine: true })));

  return {
    data: {
      id: route.id,
      version: route.version,
      sentAt: route.sentAt,
      start: { lat: route.startLat, lng: route.startLng, label: route.startLabel },
      end:
        route.endLat !== null && route.endLng !== null
          ? { lat: route.endLat, lng: route.endLng, label: route.endLabel }
          : null,
      progress: { delivered: progress.delivered, total: progress.total },
      nextSeq: progress.nextSeq,
      stops,
    },
  };
}

/**
 * Apply an operator's order.
 *
 * Strictly a permutation: the submitted list must be exactly the current stops,
 * rearranged. Allowing additions or removals here would change what the driver is
 * carrying under the guise of dragging a row.
 */
export async function reorder(routeId: string, input: ReorderRouteInput) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict('That route is no longer active');

  const current = new Set(route.stops.map((s) => s.consignmentId));
  const submitted = new Set(input.consignmentIds);

  if (
    submitted.size !== input.consignmentIds.length ||
    submitted.size !== current.size ||
    [...submitted].some((id) => !current.has(id))
  ) {
    throw AppError.badRequest(
      'A reorder must contain exactly the stops already on the route, each once',
    );
  }

  const ok = await repo.reorderStops(routeId, input.version, input.consignmentIds, true);
  if (!ok) throw AppError.conflict(STALE);

  const updated = await presentSaved(routeId);
  if (route.sentAt) tellDriver('route-updated', route);
  return updated;
}

/**
 * Take one order off a live plan. The order keeps its assignment — only its place
 * in the run goes, exactly as clearing a route leaves every order assigned.
 */
export async function removeStop(routeId: string, consignmentId: string, version: number) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict('That route is no longer active');
  if (route.stops.length <= 1) throw AppError.conflict('Clear the route instead');

  const res = await repo.removeStop(routeId, consignmentId, version);
  if (res === 'stale') throw AppError.conflict(STALE);
  if (res === 'not-found') throw AppError.notFound('That order is not on this route');

  const updated = await presentSaved(routeId);
  if (route.sentAt) tellDriver('route-updated', route, updated.stops.length);
  return updated;
}

/**
 * What the optimiser would do instead — a PREVIEW, applied only if asked.
 *
 * Silently re-optimising a hand-made order is how a driver ends up doubling back and
 * stops trusting the plan, so this returns the proposal and the difference and
 * changes nothing. Accepting it is a normal reorder.
 */
export async function optimisePreview(routeId: string) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict('That route is no longer active');

  // Ordered first: the stop cap must refuse before present() spends an engine call.
  const order = await orderStops(
    { lat: route.startLat, lng: route.startLng },
    route.stops.map((s) => ({ id: s.consignmentId, lat: s.plannedLat, lng: s.plannedLng })),
    route.endLat !== null && route.endLng !== null
      ? { lat: route.endLat, lng: route.endLng }
      : null,
    { log: 'previewing an optimisation', unavailable: 'The routing engine is unavailable right now' },
  );
  if (!order.plan && !order.trivial) {
    throw AppError.conflict('No order could be worked out for these stops');
  }

  const current = await present(route);
  const proposed = order.ids;

  const unchanged =
    proposed.length === route.stops.length &&
    proposed.every((id, i) => id === route.stops[i].consignmentId);

  /*
   * No tour (the order was fixed without the optimiser): an unchanged order costs
   * what the plan costs; a changed one is costed through its own line, as present()
   * costs a saved order — never the optimiser's 0 m shortcut.
   */
  let proposedTotals: { distanceM: number | null; durationS: number | null };
  if (order.plan) {
    proposedTotals = { distanceM: order.plan.distanceM, durationS: order.plan.durationS };
  } else if (unchanged) {
    proposedTotals = { distanceM: current.distanceM, durationS: current.durationS };
  } else {
    const byId = new Map(route.stops.map((s) => [s.consignmentId, s]));
    const costed = await present({
      ...route,
      stops: proposed.map((id) => byId.get(id)!),
      plannedDistanceM: null,
      plannedDurationS: null,
    });
    if (costed.distanceM === null || costed.durationS === null) {
      throw unavailable('The routing engine is unavailable right now');
    }
    proposedTotals = { distanceM: costed.distanceM, durationS: costed.durationS };
  }

  return {
    routeId,
    /** Send this back to PATCH /sequence to accept the proposal. */
    consignmentIds: proposed,
    version: route.version,
    unchanged,
    current: { distanceM: current.distanceM, durationS: current.durationS },
    proposed: proposedTotals,
    saves: {
      distanceM: (current.distanceM ?? 0) - (proposedTotals.distanceM ?? 0),
      durationS: (current.durationS ?? 0) - (proposedTotals.durationS ?? 0),
    },
  };
}

/** Retire a driver's plan. The orders keep their assignment — only the plan goes. */
export async function clearRoute(driverId: string) {
  // Read first: once closed, whether the driver had been sent it can no longer be asked.
  const active = await repo.findActiveByDriver(driverId);
  const res = await repo.closeActiveForDriver(driverId);
  if (res.count === 0) throw AppError.notFound('That driver has no active route');
  if (active?.sentAt) tellDriver('route-cancelled', active);
  return { cleared: true };
}
