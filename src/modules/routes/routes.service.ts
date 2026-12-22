import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';
import { haversineMetres, plottable, type LatLng } from '../../utils/geo.js';
import { pieceCount } from '../../utils/scanMatch.js';
import type { CreateRouteInput, ReorderRouteInput } from '../../schemas/route.schema.js';
import * as engine from '../routing/routing.google.js';
import * as optimizer from '../routing/routing.optimization.js';
import { notifyDriverRoute } from './routes.notify.js';
import {
  chooseOpenEnd,
  chunkPath,
  collapseConsecutive,
  groupByPin,
  isAccurate,
  pickupModeFor,
  routeProgress,
  straightLine,
  type PickupMode,
} from './routes.plan.js';
import * as repo from './routes.repository.js';

/**
 * Planned delivery runs.
 *
 * A route is a PLAN. It records an intended visiting order and nothing else — it
 * gates no status, demands no proof, and modifies no existing table. The consignment
 * lifecycle behaves exactly as it did before this module existed; delete both route
 * tables and the system carries on unchanged.
 *
 * Three rules carry the whole design:
 *
 *  1. **Google is called only when someone asks for a calculation.** The routing
 *     engine is metered, so no read and no edit calls it. The road line and its
 *     km/time are calculated on create, on an explicit Recalculate, or on a reorder
 *     that asks for it, and SAVED with the version they belong to. A route whose
 *     order has moved on since is drawn as straight lines and reported not
 *     `accurate`, until someone recalculates it.
 *
 *  2. **The computer suggests, the operator decides.** The optimiser picks an order
 *     only when explicitly asked. A calculation follows whatever order is saved and
 *     reports its honest cost even when that is worse — a dispatcher may know about
 *     a gate that closes at five.
 *
 *  3. **The phone keeps the last order it was sent.** Send snapshots the stops
 *     (`sentStops`); later edits change the console's plan only, until an operator
 *     presses Send again. `driverRoute` reads the snapshot.
 */

const unavailable = (message: string) => new AppError(503, 'SERVICE_UNAVAILABLE', message);

const REPLACED = "This route was replaced — open the driver's current route";
const STALE = 'This route changed while you were editing it — reload and try again';
const ENGINE_DOWN = 'Routing engine unavailable — try again. The route is unchanged.';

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

function endOf(route: repo.RouteRow): LatLng | null {
  return route.endLat !== null && route.endLng !== null
    ? { lat: route.endLat, lng: route.endLng }
    : null;
}

/** The saved line as `[lat, lng]` pairs; anything malformed in the JSON is skipped. */
function savedLine(json: unknown): [number, number][] {
  if (!Array.isArray(json)) return [];
  const out: [number, number][] = [];
  for (const p of json) {
    if (
      Array.isArray(p) &&
      p.length >= 2 &&
      typeof p[0] === 'number' &&
      typeof p[1] === 'number' &&
      Number.isFinite(p[0]) &&
      Number.isFinite(p[1])
    ) {
      out.push([p[0], p[1]]);
    }
  }
  return out;
}

/**
 * Turn a saved route into something drawable. Makes NO routing-engine call.
 *
 * When the saved calculation belongs to this version the saved road line is drawn;
 * otherwise straight lines through the saved order stand in and `accurate` is false.
 * The totals are always the last calculation's, which may be stale or missing.
 */
function present(route: repo.RouteRow) {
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

  const accurate = isAccurate(route);
  const points = accurate
    ? savedLine(route.plannedLine)
    : straightLine(
        { lat: route.startLat, lng: route.startLng },
        stops.map((s) => ({ lat: s.lat, lng: s.lng })),
        endOf(route),
      );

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
    /** `[lat, lng]` pairs: the saved road line when accurate, else straight lines. */
    points,
    /** The last calculation's totals — stale when not accurate, null if never calculated. */
    distanceM: route.plannedDistanceM,
    durationS: route.plannedDurationS,
    /** Kept for compatibility: reads never call the engine, so never fail on it. */
    geometryError: null,
    /** True when the saved line and totals were calculated for this exact order. */
    accurate,
    /** When the line and totals were last calculated. */
    calculatedAt: route.calculatedAt,
    /** Stops that changed underneath the plan. A flag for a human, never an action. */
    needsReview: stops.some((s) =>
      s.issues.some((issue) => issue !== 'delivered' && issue !== 'out-of-order'),
    ),
    progress: {
      delivered: progress.delivered,
      total: progress.total,
      pickedUp: progress.pickedUp,
    },
    /** The first of the driver's stops still to deliver, in the saved order. */
    nextSeq: progress.nextSeq,
    /** When an operator last pressed Send, and which version the driver was given. */
    sent: route.sentAt ? { at: route.sentAt, version: route.sentVersion } : null,
    /** Edited since the last Send — the phone still holds the old order until Resend. */
    changedSinceSent: !!route.sentAt && route.version > (route.sentVersion ?? 0),
    /** Whether these totals account for live traffic. Follows the engine. */
    trafficAware: engine.TRAFFIC_AWARE,
  };
}

/** Re-read a route after a write and present it. Writes nothing. */
async function presentSaved(routeId: string) {
  return present((await repo.findById(routeId))!);
}

/**
 * Calculate the road line and km/time through the SAVED order and store them with
 * the version they belong to. The one place a route spends `routeThrough` calls.
 *
 * Routes moves at most 25 intermediate stops per call, while Route Optimization may
 * have ordered up to `ROUTE_MAX_STOPS`, so the path is drawn in pieces of 25 that
 * share their joints (`chunkPath`), one call after another, and stitched into one
 * line. A route of 25 stops or fewer is still exactly one call.
 *
 * Uses `version` when given (defaults to the route's current one) and saves only if
 * the route is still at it; returns the rows written, so 0 means it moved on.
 * Engine failure or no route back for ANY piece → 503, and nothing is written.
 */
async function calculate(routeId: string, version?: number): Promise<number> {
  const route = await repo.findById(routeId);
  if (!route || route.status !== 'ACTIVE') return 0;
  const expected = version ?? route.version;
  // Already moved on: do not pay for a line that could not be saved.
  if (route.version !== expected) return 0;

  /*
   * The line follows the SAVED order — routeThrough, not optimiseTrip. Using the
   * optimiser here would silently draw a different route than the one on screen.
   * Orders at one address sit next to each other and are one waypoint to the
   * engine; sending each would spend the waypoint cap on a building visited once.
   */
  const end = endOf(route);
  const waypoints: LatLng[] = [
    { lat: route.startLat, lng: route.startLng },
    ...collapseConsecutive(route.stops.map((s) => ({ lat: s.plannedLat, lng: s.plannedLng }))),
    ...(end ? [end] : []),
  ];

  // Fewer than two points has no pieces; send it whole, exactly as before.
  const pieces = chunkPath(waypoints, engine.TRIP_MAX_POINTS);
  if (pieces.length === 0) pieces.push(waypoints);

  // Sequential, not parallel: a failure part-way stops spending on the rest.
  let points: engine.RoadRoute['points'] = [];
  let distanceM = 0;
  let durationS = 0;
  for (const piece of pieces) {
    let line: engine.RoadRoute | null;
    try {
      line = await engine.routeThrough(piece);
    } catch (err) {
      console.warn('[routes] Routing engine unavailable while calculating a route:', err);
      throw unavailable(ENGINE_DOWN);
    }
    if (!line) throw unavailable(ENGINE_DOWN);
    // Each later piece starts where the last one ended: drop the repeated joint.
    points = points.length === 0 ? line.points : points.concat(line.points.slice(1));
    distanceM += line.distanceM;
    durationS += line.durationS;
  }

  return repo.saveCalculation(routeId, expected, points, distanceM, durationS);
}

/* ------------------------------------------------------------------ */
/* ordering                                                            */
/* ------------------------------------------------------------------ */

/** One drop as the orderer sees it: an order, where it is delivered, and by when. */
interface Drop {
  id: string;
  lat: number;
  lng: number;
  /** The order's "deliver before" — a soft deadline for Route Optimization only. */
  deliverBefore?: Date | null;
}

/** The earliest of some deadlines, or null when none is set. */
function earliest(dates: Array<Date | null | undefined>): Date | null {
  let best: Date | null = null;
  for (const d of dates) if (d && (!best || d.getTime() < best.getTime())) best = d;
  return best;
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
 *  - **Route Optimization picks the order** when it is configured: live traffic,
 *    each stop's earliest "deliver before" as a SOFT deadline (lateness costs, no
 *    stop is ever dropped), an open end when none is named, and up to
 *    `ROUTE_MAX_STOPS` stops. The line is drawn afterwards by `calculate`, with
 *    Routes, in pieces of 25.
 *  - **Routes ordering is the fallback** — unconfigured, or Route Optimization
 *    failing on a route Routes can still carry (≤ 25 stops). Always one-way: with
 *    no end named, the stop best left for last is chosen (`chooseOpenEnd`) and
 *    pinned as the destination, rather than asking for a round trip and ignoring
 *    the drive home — which optimised a leg nobody drives.
 *  - The cap counts MERGED stops, because that is what the engine is sent, and
 *    follows whichever engine will order them: `ROUTE_MAX_STOPS` or 25.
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
  const tourOrdering = optimizer.isConfigured();
  const max = tourOrdering ? env.ROUTE_MAX_STOPS : env.GOOGLE_ROUTES_MAX_WAYPOINTS;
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
   * the cost of a real run, so it is not asked — the totals stay unknown until the
   * order is calculated, as for a no-tour fallback.
   */
  const movable = end ? slots.length : slots.length - 1;
  if (movable <= 1) return { ids: expand(slots), plan: null, trivial: true };

  /*
   * Route Optimization: one call over the merged stops, each carrying the EARLIEST
   * "deliver before" of the orders parked there. Its `order` indexes `groups`
   * directly. `plan` keeps the Routes shape — `order` into [start, ...groups, end?] —
   * though callers read only its totals.
   *
   * If it fails and Routes can carry the stops (≤ 25), today's path below runs
   * unchanged; past 25 there is no second engine, so it is an outage like any other.
   */
  if (tourOrdering) {
    let tour: optimizer.TourPlan | null = null;
    let failure: unknown = null;
    try {
      tour = await optimizer.optimiseTour(
        start,
        groups.map((g, k) => ({ ...reps[k], deliverBefore: earliest(g.map((d) => drops[d].deliverBefore)) })),
        end,
      );
    } catch (err) {
      failure = err;
    }
    if (tour) {
      const plan: engine.TripPlan = {
        order: [0, ...tour.order.map((g) => g + 1), ...(end ? [groups.length + 1] : [])],
        distanceM: tour.distanceM,
        durationS: tour.durationS,
      };
      return { ids: expand(tour.order), plan, trivial: false };
    }
    if (groups.length > env.GOOGLE_ROUTES_MAX_WAYPOINTS) {
      console.warn(`[routes] Routing engine unavailable while ${context.log}:`, failure ?? 'no tour');
      throw unavailable(context.unavailable);
    }
    console.warn(
      `[routes] Route Optimization unavailable while ${context.log} — ordering with Routes instead:`,
      failure instanceof Error ? failure.message : (failure ?? 'no tour'),
    );
  }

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
      return {
        id,
        lat: o.receiverLat as number,
        lng: o.receiverLng as number,
        deliverBefore: o.deliverBefore,
      };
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
   * Calculate and save the line through the saved order — the honest cost, which
   * replaces the optimiser's totals. If the engine fails here the route still
   * exists; it is simply not `accurate` until someone presses Recalculate.
   */
  try {
    await calculate(routeId);
  } catch (err) {
    console.warn('[routes] New route saved without its road line:', err);
  }

  return presentSaved(routeId);
}

/* ------------------------------------------------------------------ */
/* read, send, recalculate, reorder, remove, optimise, clear           */
/* ------------------------------------------------------------------ */

/** What the DRIVERS tab loads. Null when the driver has no live plan. */
export async function activeRoute(driverId: string) {
  const route = await repo.findActiveByDriver(driverId);
  return route ? present(route) : null;
}

/**
 * Hand the plan to the driver — or hand it again (Resend). Until the first Send a
 * route is the dispatcher's sketch and the phone does not see it; every Send
 * snapshots the current order, which the phone keeps until the next one.
 */
export async function sendRoute(routeId: string, userId: string) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict(REPLACED);
  const firstSend = route.sentAt === null;

  // Null when a newer plan superseded this one between the read and the write.
  const sent = await repo.markSent(routeId, userId);
  if (!sent) throw AppError.conflict(REPLACED);

  tellDriver(firstSend ? 'route-assigned' : 'route-updated', sent);
  return present(sent);
}

/**
 * Calculate the road line and km/time for the order as it stands, on request.
 * Returns the same presented route as a reorder.
 */
export async function recalculate(routeId: string, version: number) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict(REPLACED);
  if (route.version !== version) throw AppError.conflict(STALE);

  const saved = await calculate(routeId, version);
  if (saved === 0) throw AppError.conflict(STALE);

  return presentSaved(routeId);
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
  receiverPhone: SnapshotConsignment['receiverPhone'];
  /** Where the plan put this stop when it was Sent. */
  lat: number;
  lng: number;
  pickupAfter: Date | null;
  pickupBefore: Date | null;
  deliverAfter: Date | null;
  deliverBefore: Date | null;
  /** Whether this order is collected at the route's start (the shared pickup). */
  pickupMode: PickupMode;
  sender: {
    name: SnapshotConsignment['senderName'];
    line1: SnapshotConsignment['senderLine1'];
    city: SnapshotConsignment['senderCity'];
    lat: number | null;
    lng: number | null;
  };
  /** Labels printed for the order — piece codes run `{orderNo}-001` … this many. */
  pieces: number;
  clientReference: SnapshotConsignment['clientReference'];
  /** The order's non-empty item references, each a code a parcel can be scanned by. */
  itemCodes: string[];
}

export interface DriverRouteDto {
  id: string;
  version: number;
  sentAt: Date | null;
  start: { lat: number; lng: number; label: string | null };
  end: { lat: number; lng: number; label: string | null } | null;
  progress: { delivered: number; total: number; pickedUp: number };
  nextSeq: number | null;
  /** The saved road line for the Sent order as `[lat, lng]` pairs, or null when there is none. */
  line: [number, number][] | null;
  stops: DriverRouteStopDto[];
}

type SnapshotConsignment = repo.SnapshotConsignmentRow;

/**
 * The line the phone draws: the one stored with the Send, else — for a route Sent
 * before that was stored — the saved calculation when it belongs to the Sent version.
 */
function sentLineOf(route: repo.RouteRow): [number, number][] | null {
  const stored = savedLine(route.sentLine);
  if (stored.length > 0) return stored;
  if (route.sentVersion === null || route.calculatedVersion !== route.sentVersion) return null;
  const planned = savedLine(route.plannedLine);
  return planned.length > 0 ? planned : null;
}

interface SentStop {
  consignmentId: string;
  lat: number;
  lng: number;
}

/** The order the driver was last Sent; the live stops for a route Sent before snapshots existed. */
function sentOrderOf(route: repo.RouteRow): SentStop[] {
  const raw: unknown = route.sentStops;
  if (!Array.isArray(raw)) {
    return route.stops.map((s) => ({
      consignmentId: s.consignmentId,
      lat: s.plannedLat,
      lng: s.plannedLng,
    }));
  }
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

/**
 * The Sent plan as the driver's phone reads it.
 *
 * The phone polls this, so it makes NO routing-engine call and no totals: the line
 * is the one saved at Send (`sentLineOf`), or null.
 * The order is the one last Sent (`sentStops`), not the console's live plan, so a
 * reorder does not move the driver's list until an operator presses Resend. Orders
 * that have since gone to someone else (or back to the pool) are left out and the
 * rest are numbered 1..n.
 */
export async function driverRoute(driverId: string): Promise<{ data: DriverRouteDto | null }> {
  const route = await repo.findSentActiveRouteForDriver(driverId);
  if (!route) return { data: null };

  const order = sentOrderOf(route);
  const consignments = await repo.findConsignmentsForSnapshot(order.map((s) => s.consignmentId));
  const byId = new Map(consignments.map((c) => [c.id, c]));
  const start = { lat: route.startLat, lng: route.startLng };

  const stops: DriverRouteStopDto[] = [];
  for (const snap of order) {
    const c = byId.get(snap.consignmentId);
    if (!c || c.driverId !== route.driverId) continue;
    stops.push({
      seq: stops.length + 1,
      consignmentId: c.id,
      orderNo: c.orderNo,
      status: c.status,
      receiverName: c.receiverName,
      receiverLine1: c.receiverLine1,
      receiverCity: c.receiverCity,
      receiverProvince: c.receiverProvince,
      receiverPhone: c.receiverPhone,
      lat: snap.lat,
      lng: snap.lng,
      ...windowOf(c),
      pickupMode: pickupModeFor({ lat: c.senderLat, lng: c.senderLng }, start),
      sender: {
        name: c.senderName,
        line1: c.senderLine1,
        city: c.senderCity,
        lat: c.senderLat,
        lng: c.senderLng,
      },
      pieces: pieceCount(c),
      clientReference: c.clientReference,
      itemCodes: c.items
        .map((i) => i.barcode)
        .filter((b): b is string => typeof b === 'string' && b.trim() !== ''),
    });
  }

  // From the driver's own stops only — the list returned below — so the count the
  // phone shows never includes an order that has gone to someone else.
  const progress = routeProgress(stops.map((s) => ({ seq: s.seq, status: s.status, mine: true })));

  return {
    data: {
      id: route.id,
      version: route.sentVersion ?? route.version,
      sentAt: route.sentAt,
      start: { lat: route.startLat, lng: route.startLng, label: route.startLabel },
      end:
        route.endLat !== null && route.endLng !== null
          ? { lat: route.endLat, lng: route.endLng, label: route.endLabel }
          : null,
      progress: {
        delivered: progress.delivered,
        total: progress.total,
        pickedUp: progress.pickedUp,
      },
      nextSeq: progress.nextSeq,
      line: sentLineOf(route),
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
 *
 * No engine call unless `recalculate` is asked for, and no push: the phone keeps
 * the order it was Sent until the operator presses Resend.
 */
export async function reorder(
  routeId: string,
  input: ReorderRouteInput & { recalculate?: boolean },
) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict('That route is no longer active');
  // A stale screen must hear "reload", not that its list is wrong.
  if (route.version !== input.version) throw AppError.conflict(STALE);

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

  if (input.recalculate) {
    // The reorder already stands; a failed calculation leaves it not `accurate`.
    try {
      await calculate(routeId, input.version + 1);
    } catch (err) {
      console.warn('[routes] Reordered route saved without recalculating:', err);
    }
  }

  return presentSaved(routeId);
}

/**
 * Take one order off a live plan. The order keeps its assignment — only its place
 * in the run goes, exactly as clearing a route leaves every order assigned.
 * No engine call and no push: the route reads not `accurate` until recalculated.
 */
export async function removeStop(routeId: string, consignmentId: string, version: number) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict('That route is no longer active');
  if (route.version !== version) throw AppError.conflict(STALE);
  if (route.stops.length <= 1) throw AppError.conflict('Clear the route instead');

  const res = await repo.removeStop(routeId, consignmentId, version);
  if (res === 'stale') throw AppError.conflict(STALE);
  if (res === 'not-found') throw AppError.notFound('That order is not on this route');

  return presentSaved(routeId);
}

/**
 * Take orders that were unassigned or re-assigned off the plans they were on.
 * Called by the consignments module after the write it reports on has committed,
 * so it NEVER throws: a failure here is logged and the plan merely shows the stop
 * as reassigned. No engine call and no push.
 */
export async function dropStopsForOrders(consignmentIds: string[]): Promise<void> {
  try {
    if (consignmentIds.length === 0) return;
    await repo.dropStopsForOrders([...new Set(consignmentIds)]);
  } catch (err) {
    console.warn('[routes] Could not take reassigned orders off their routes:', err);
  }
}

/**
 * What the optimiser would do instead — a PREVIEW, applied only if asked.
 *
 * Silently re-optimising a hand-made order is how a driver ends up doubling back and
 * stops trusting the plan, so this returns the proposal and the difference and
 * changes nothing. Accepting it is a normal reorder.
 *
 * One optimise call and nothing else: `current` is the stored totals, `proposed`
 * the tour's totals when there is a tour. Any total either side lacks is null, and
 * so is the saving that depends on it.
 */
export async function optimisePreview(routeId: string) {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict('That route is no longer active');

  const order = await orderStops(
    { lat: route.startLat, lng: route.startLng },
    route.stops.map((s) => ({
      id: s.consignmentId,
      lat: s.plannedLat,
      lng: s.plannedLng,
      deliverBefore: s.consignment.deliverBefore,
    })),
    endOf(route),
    { log: 'previewing an optimisation', unavailable: 'The routing engine is unavailable right now' },
  );
  if (!order.plan && !order.trivial) {
    throw AppError.conflict('No order could be worked out for these stops');
  }

  const proposed = order.ids;
  const unchanged =
    proposed.length === route.stops.length &&
    proposed.every((id, i) => id === route.stops[i].consignmentId);

  const currentTotals = { distanceM: route.plannedDistanceM, durationS: route.plannedDurationS };
  const proposedTotals = {
    distanceM: order.plan ? order.plan.distanceM : null,
    durationS: order.plan ? order.plan.durationS : null,
  };
  const diff = (a: number | null, b: number | null) => (a !== null && b !== null ? a - b : null);

  return {
    routeId,
    /** Send this back to PATCH /sequence to accept the proposal. */
    consignmentIds: proposed,
    version: route.version,
    unchanged,
    current: currentTotals,
    proposed: proposedTotals,
    saves: {
      distanceM: diff(currentTotals.distanceM, proposedTotals.distanceM),
      durationS: diff(currentTotals.durationS, proposedTotals.durationS),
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
