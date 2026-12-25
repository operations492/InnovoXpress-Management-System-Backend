import { isClosedOff } from '../../constants/statusFlow.js';
import { AppError } from '../../utils/httpError.js';
import { businessDate, dayOf, startOfBusinessDay } from '../../utils/businessTime.js';
import { haversineMetres, plottable, type LatLng } from '../../utils/geo.js';
import { pieceCount } from '../../utils/scanMatch.js';
import type { CreateRouteInput, ReorderRouteInput } from '../../schemas/route.schema.js';
import { notifyAssigned } from '../consignments/consignments.notify.js';
import { RoutingUnavailableError } from '../routing/routing.google.js';
import * as optimizer from '../routing/routing.optimization.js';
import { notifyDriverRoute } from './routes.notify.js';
import {
  belongsOnRoute,
  changedOrders,
  departureFor,
  earliest,
  groupByPin,
  groupConsecutive,
  hiddenOrderIds,
  isAccurate,
  lateStops,
  pickupModeFor,
  readSentStops,
  routeForOldApp,
  routeName,
  routeProgress,
  shareOf,
  straightLine,
  workAhead,
  type LateStop,
  type OrderRef,
  type PickupMode,
  type RouteShare,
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
 *     `accurate`, until someone recalculates it. The names of stops that will be late
 *     come with the answer that asked, and are not stored.
 *
 *  2. **The computer suggests, the operator decides.** The optimiser picks an order
 *     only when explicitly asked. A calculation follows whatever order is saved and
 *     reports its honest cost even when that is worse — a dispatcher may know about
 *     a gate that closes at five.
 *
 *  3. **The phone keeps the last order it was sent.** Send snapshots the stops
 *     (`sentStops`); later edits change the console's plan only, until an operator
 *     presses Send again. The phone's reads use the snapshot. Only what is no longer
 *     the driver's work leaves it at once.
 *
 * A driver can have several routes at a time, numbered per day and each with its own
 * start, stops and Send. An order is on one unfinished route at most. A route closes by
 * itself when its last stop is delivered or gone, and never opens again. Planning a
 * route together with its assignments, and cancelling one, are in routes.dispatch.
 */

const unavailable = (message: string) => new AppError(503, 'SERVICE_UNAVAILABLE', message);

// The console reads the routes again on every 409, so neither of these asks for a page reload.
const CLOSED = 'This route is already closed, so nothing was changed.';
const STALE =
  'This route changed while you were editing it. You now see the latest version: check it and try again.';
const ENGINE_DOWN = 'Routing engine unavailable — try again. The route is unchanged.';
const NOTHING_LEFT = 'Nothing on this route is left to deliver';

/** Why a stop no longer matches what the plan assumed. Derived on read, never stored. */
export type StopIssue = 'delivered' | 'reassigned' | 'unassigned' | 'address-moved' | 'out-of-order';

/** How far a delivery pin may drift before the plan counts as out of date. */
const DRIFT_TOLERANCE_M = 50;

type StopConsignment = repo.RouteStopRow['consignment'];

function assertRoutable(
  driver: { active: boolean; onShift: boolean; name: string } | null,
): asserts driver {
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

/** A route that can still be changed, or the reason why not. */
async function openRoute(routeId: string): Promise<repo.RouteRow> {
  const route = await repo.findById(routeId);
  if (!route) throw AppError.notFound('Route not found');
  if (route.status !== 'ACTIVE') throw AppError.conflict(CLOSED);
  return route;
}

/** What the route is called: a number and the day it was made. */
function nameOf(route: repo.RouteRow) {
  return {
    // A route from before numbers was the driver's only one that day.
    routeNo: route.routeNo ?? 1,
    /** `YYYY-MM-DD`, a calendar day in the business zone and not a moment. */
    routeDate: route.routeDate ? dayOf(route.routeDate) : businessDate(route.createdAt),
  };
}

/**
 * The stops the console shows. A finished route keeps only what was delivered on it: an
 * order put back to work since is a normal job again, as on the phone (`forPhone`).
 */
function shownStops(route: repo.RouteRow) {
  if (route.status !== 'COMPLETED') return route.stops;
  return route.stops.filter(
    ({ consignment: c }) => c.status === 'DELIVERED' && belongsOnRoute(c, route.driverId),
  );
}

/**
 * Progress along the saved order. Seq is the position in the saved order (1-based),
 * the same number the console and the phone both show.
 */
function progressOf(route: repo.RouteRow, shown: repo.RouteRow['stops']) {
  return routeProgress(
    shown.map((s, i) => ({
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

function startOf(route: repo.RouteRow): LatLng {
  return { lat: route.startLat, lng: route.startLng };
}

export function endOf(route: repo.RouteRow): LatLng | null {
  return route.endLat !== null && route.endLng !== null
    ? { lat: route.endLat, lng: route.endLng }
    : null;
}

/** The stops of a route as planning reads them, in saved order, each at its planned pin. */
export function stopsOf(route: repo.RouteRow) {
  return route.stops.map((s) => ({
    consignmentId: s.consignmentId,
    orderNo: s.consignment.orderNo,
    clientReference: s.consignment.clientReference,
    status: s.consignment.status,
    deliveredAt: s.consignment.deliveredAt,
    pickupAfter: s.consignment.pickupAfter,
    deliverBefore: s.consignment.deliverBefore,
    lat: s.plannedLat,
    lng: s.plannedLng,
  }));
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
export function present(route: repo.RouteRow) {
  const shown = shownStops(route);
  const progress = progressOf(route, shown);

  const stops = shown.map((s, i) => {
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
      clientReference: c.clientReference,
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
    ...nameOf(route),
    status: route.status,
    version: route.version,
    start: { lat: route.startLat, lng: route.startLng, label: route.startLabel },
    end:
      route.endLat !== null && route.endLng !== null
        ? { lat: route.endLat, lng: route.endLng, label: route.endLabel }
        : null,
    sequenceSource: route.sequenceSource,
    optimisedAt: route.optimisedAt,
    /** How the order is chosen: Deliver before times first, or only the least driving. */
    meetDeadlines: route.meetDeadlines,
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
    /** Whether these totals account for live traffic. Route Optimization always does. */
    trafficAware: true,
  };
}

export type RouteDto = ReturnType<typeof present>;

/** Re-read a route after a write and present it. Writes nothing. */
export async function presentSaved(routeId: string): Promise<RouteDto> {
  return present((await repo.findById(routeId))!);
}

/**
 * What planning found, only on the answer to a request that asked the engine. Nothing of
 * it is stored: a stop moved by hand makes it wrong, and then there is no `late` at all
 * rather than an old one.
 */
export interface PlanFindings {
  /** Orders reached after their own Deliver before, in visiting order. */
  late?: LateStop[];
  /** Orders the engine found no way to. They are on the route, at the end. */
  unplaced?: OrderRef[];
}

/** `orders` in visiting order. `arrivals` and `unplaced` go by consignment id. */
export function findingsOf(
  orders: (OrderRef & { deliverBefore: Date })[],
  { arrivals, unplaced }: Pick<StopOrder, 'arrivals' | 'unplaced'>,
): Required<PlanFindings> {
  return {
    late: lateStops(
      orders.map((o) => ({ ...o, arrivesAt: arrivals.get(o.consignmentId) ?? null })),
    ),
    unplaced: orders
      .filter((o) => unplaced.includes(o.consignmentId))
      .map(({ consignmentId, orderNo, clientReference }) => ({
        consignmentId,
        orderNo,
        clientReference,
      })),
  };
}

/** The engine's times per merged stop, given to every order of that stop. */
function timesOf(
  tour: optimizer.TourPlan,
  groups: string[][],
): Pick<StopOrder, 'arrivals' | 'unplaced'> {
  return {
    arrivals: new Map(
      groups.flatMap((ids, g) => ids.map((id) => [id, tour.arrivals[g] ?? null] as const)),
    ),
    unplaced: tour.unplaced.flatMap((g) => groups[g] ?? []),
  };
}

/** Planning failed and nothing was written: the reason, in words an operator can act on. */
function planningFailed(err: unknown, fallback: string): AppError {
  const reason = err instanceof RoutingUnavailableError ? err.reason : undefined;
  if (reason === 'BUDGET') {
    return unavailable(
      'The daily route planning limit is reached. Nothing was saved. Try again tomorrow, or ask an admin to raise it.',
    );
  }
  if (reason === 'TIMEOUT') {
    return unavailable('Planning this route ran out of time. Nothing was saved. Try again.');
  }
  return unavailable(fallback);
}

/**
 * Calculate the road line and km/time through the SAVED order and store them with
 * the version they belong to. The one place an existing route spends a Route
 * Optimization call — Recalculate, and a reorder that asks for it.
 *
 * `fixedTour` keeps the operator's order exactly: Google works out the road line and
 * the live-traffic, toll-free driving time for that sequence and reorders nothing.
 *
 * On a route already begun it covers the work ahead only (see `workAhead`), so the
 * arrival times are those the driver can still make.
 *
 * Uses `version` when given (defaults to the route's current one) and saves only if
 * the route is still at it; `saved` is false when it moved on.
 * Engine unconfigured, failing, or no line back → 503, and nothing is written.
 */
export async function calculate(
  routeId: string,
  version?: number,
): Promise<{ saved: boolean; findings: Required<PlanFindings> | null }> {
  const route = await repo.findById(routeId);
  const expected = version ?? route?.version;
  // Already moved on: do not pay for a line that could not be saved.
  if (!route || route.status !== 'ACTIVE' || route.version !== expected) {
    return { saved: false, findings: null };
  }

  /*
   * The line follows the SAVED order — fixedTour, not optimiseTour. Using the
   * optimiser here would silently draw a different route than the one on screen.
   * Orders at one address sit next to each other and are one stop to the engine:
   * the driver parks once.
   */
  const { open, origin } = workAhead(startOf(route), stopsOf(route));
  if (open.length === 0) throw AppError.conflict(NOTHING_LEFT);
  const groups = groupConsecutive(open);

  let tour: optimizer.TourPlan | null;
  try {
    tour = await optimizer.fixedTour(
      origin,
      groups.map(([first]) => ({ lat: open[first].lat, lng: open[first].lng })),
      endOf(route),
      { departAt: departureFor(open, new Date()) },
    );
  } catch (err) {
    console.warn('[routes] Routing engine unavailable while calculating a route:', err);
    throw planningFailed(err, ENGINE_DOWN);
  }
  if (!tour) {
    console.warn('[routes] Route Optimization returned no line while calculating a route');
    throw unavailable(ENGINE_DOWN);
  }

  const count = await repo.saveCalculation(
    routeId,
    expected,
    tour.points,
    tour.distanceM,
    tour.durationS,
  );
  const times = timesOf(
    tour,
    groups.map((g) => g.map((i) => open[i].consignmentId)),
  );
  return { saved: count > 0, findings: findingsOf(open, times) };
}

/* ------------------------------------------------------------------ */
/* ordering                                                            */
/* ------------------------------------------------------------------ */

/** One drop as the orderer sees it: an order, where it is delivered and by when. */
export interface Drop {
  id: string;
  lat: number;
  lng: number;
  deliverBefore: Date;
}

export interface StopOrder {
  /** Consignment ids in visiting order; orders at one address are consecutive. */
  ids: string[];
  /** The road line and its totals, for exactly this order. */
  tour: optimizer.TourPlan;
  /** When each order is reached, driving only. Null for one the engine could not place. */
  arrivals: Map<string, Date | null>;
  /** Consignment ids the engine found no way to. They are last in `ids`, never dropped. */
  unplaced: string[];
}

/**
 * The one way stops are put in order — shared by every new plan and the optimise
 * preview, so a preview proposes exactly the order a fresh route would get.
 *
 *  - Orders at one address merge into one stop (`groupByPin`): the driver parks once.
 *  - **Google Route Optimization picks the order** — with `meetDeadlines` it meets the
 *    Deliver before times first and saves driving second, else it only saves driving;
 *    live traffic, no toll roads, one call. One-way: the end stays open unless the route
 *    names one, so no leg nobody drives is optimised. No time at stops — deliberately basic.
 *  - **The same call draws the line.** The tour comes back with its road line and
 *    totals, so a new route saves them without paying a second time (`tour.points`).
 *  - **There is no second engine.** Unconfigured, over budget, unreachable, or no
 *    usable tour back → 503 and nothing is guessed, for a single address too.
 */
export async function orderStops(
  start: LatLng,
  drops: Drop[],
  end: LatLng | null,
  plan: { meetDeadlines: boolean; departAt: Date | null },
  context: { log: string; unavailable: string },
): Promise<StopOrder> {
  const groups = groupByPin(drops.map(({ lat, lng }) => ({ lat, lng }))).map((g) =>
    g.map((i) => drops[i]),
  );

  let tour: optimizer.TourPlan | null;
  try {
    tour = await optimizer.optimiseTour(
      start,
      groups.map(([first]) => ({ lat: first.lat, lng: first.lng })),
      end,
      {
        departAt: plan.departAt,
        deadlines: plan.meetDeadlines
          ? groups.map((g) => earliest(g.map((d) => d.deliverBefore)))
          : null,
      },
    );
  } catch (err) {
    console.warn(`[routes] Routing engine unavailable while ${context.log}:`, err);
    throw planningFailed(err, context.unavailable);
  }
  if (!tour) {
    console.warn(`[routes] Route Optimization returned no tour while ${context.log}`);
    throw unavailable(context.unavailable);
  }

  const ids = groups.map((g) => g.map((d) => d.id));
  return { ids: tour.order.flatMap((g) => ids[g]), tour, ...timesOf(tour, ids) };
}

/* ------------------------------------------------------------------ */
/* create                                                              */
/* ------------------------------------------------------------------ */

/**
 * Refuse the whole request rather than quietly planning around the problems, and
 * always name the offenders: with fifty selected, "some of these cannot be routed"
 * tells an operator nothing they can act on.
 */
function assertOwnOrders(
  ids: string[],
  orders: repo.RouteOrder[],
  driver: { id: string; name: string },
): void {
  const missing = ids.length - orders.length;
  if (missing > 0) {
    throw AppError.badRequest(`${missing} of the selected orders no longer exist`);
  }

  const refuse = (found: repo.RouteOrder[], why: string) => {
    if (found.length === 0) return;
    throw AppError.conflict(
      `${found.length} order(s) ${why}: ${found.map((o) => o.orderNo).join(', ')}`,
    );
  };
  refuse(
    orders.filter((o) => !plottable(o.receiverLat, o.receiverLng)),
    'have no delivery pin and cannot be routed',
  );
  // Before the driver check: "assign them first" is no help for an order that was
  // closed off, whether or not it kept its driver.
  refuse(
    orders.filter((o) => isClosedOff(o.status)),
    'are marked Failed or Cancelled and cannot be routed',
  );
  refuse(
    orders.filter((o) => o.driverId !== driver.id),
    `are not assigned to ${driver.name} — assign them first`,
  );
  refuse(
    orders.filter((o) => o.status === 'DELIVERED'),
    'are already delivered',
  );
  const [routed] = orders.filter((o) => o.routeId !== null);
  if (routed) {
    refuse(
      orders.filter((o) => o.routeId === routed.routeId),
      `are already on ${routeName(routed.routeNo)}`,
    );
  }
}

/**
 * Plan a run of orders the driver already has. Kept for a console tab that was open when
 * routes got numbers; the console itself plans with POST /plan, which assigns as well
 * (routes.dispatch). It knows nothing of other routes, so it moves nothing from one, and
 * it plans the way it always did: the least driving, whatever the delivery times.
 */
export async function createRoute(input: CreateRouteInput, actorId: string): Promise<RouteDto> {
  const driver = await repo.findDriver(input.driverId);
  assertRoutable(driver);

  const unique = [...new Set(input.consignmentIds)];
  const orders = await repo.findConsignmentsForRoute(unique);

  if (input.clientKey) {
    // A double-tapped Save returns the route the first tap made. Looked up after the
    // orders were read: if the first tap is saved in between, its orders still read as
    // free here, and not as "already on a route".
    const existing = await repo.findByClientKey(input.driverId, input.clientKey);
    if (existing) return present(existing);
  }

  if (!plottable(input.start.lat, input.start.lng)) {
    throw AppError.badRequest('The start location is not a usable coordinate');
  }
  if (input.end && !plottable(input.end.lat, input.end.lng)) {
    throw AppError.badRequest('The end location is not a usable coordinate');
  }

  assertOwnOrders(unique, orders, driver);

  // Selection order, so orders at one address keep the operator's own order.
  const found = new Map(orders.map((o) => [o.id, o]));
  const drops = unique.map((id) => {
    const o = found.get(id)!;
    return {
      id,
      lat: o.receiverLat as number,
      lng: o.receiverLng as number,
      deliverBefore: o.deliverBefore,
    };
  });
  const { ids, tour } = await orderStops(
    { lat: input.start.lat, lng: input.start.lng },
    drops,
    input.end ? { lat: input.end.lat, lng: input.end.lng } : null,
    { meetDeadlines: false, departAt: departureFor(orders, new Date()) },
    {
      log: 'optimising',
      unavailable:
        'The routing engine is unavailable, so an optimal order cannot be worked out right now',
    },
  );

  const at = new Map(drops.map((d) => [d.id, d]));
  const routeId = await repo.createRoute(
    {
      driverId: input.driverId,
      start: input.start,
      end: input.end,
      createdById: actorId,
      clientKey: input.clientKey,
      meetDeadlines: false,
      line: tour.points,
      distanceM: tour.distanceM,
      durationS: tour.durationS,
      stops: ids.map((id) => ({
        consignmentId: id,
        plannedLat: at.get(id)!.lat,
        plannedLng: at.get(id)!.lng,
      })),
    },
    // Everything again, now that nothing can change any more: the engine took its time.
    (driverNow, ordersNow) => {
      assertRoutable(driverNow);
      assertOwnOrders(unique, ordersNow, driver);
      const plain = (o: repo.RouteOrder) => ({ ...o, driverName: null, cancellationOnFile: false });
      const changed = changedOrders(orders.map(plain), ordersNow.map(plain));
      if (changed.length > 0) {
        throw AppError.conflict(
          `${changed.length} order(s) changed while the route was being planned, so nothing was saved. Try again: ` +
            changed.map((o) => o.orderNo).join(', '),
        );
      }
    },
  );
  return presentSaved(routeId);
}

/* ------------------------------------------------------------------ */
/* read, send, recalculate, reorder, remove, optimise                  */
/* ------------------------------------------------------------------ */

/** Midnight in the business zone. A route finished after it is still shown. */
const startOfToday = () => startOfBusinessDay(businessDate(new Date()));

/** What the DRIVERS tab loads: unfinished routes of any day, and those finished today. */
export async function routesForDriver(
  driverId: string,
): Promise<{ routes: RouteDto[]; nextRouteNo: number }> {
  const [routes, nextRouteNo] = await Promise.all([
    repo.findForDriver(driverId, startOfToday()),
    // The list alone cannot tell it: a cancelled route keeps its number.
    repo.nextRouteNo(driverId),
  ]);
  return { routes: routes.map(present), nextRouteNo };
}

/**
 * Hand the plan to the driver — or hand it again (Resend). Until the first Send a
 * route is the dispatcher's sketch and the phone does not see it; every Send
 * snapshots the current order, which the phone keeps until the next one.
 *
 * Pressing it twice sends one message: the second finds nothing new to send.
 */
export async function sendRoute(routeId: string, userId: string): Promise<RouteDto> {
  await openRoute(routeId);
  // Null when the route closed between the read and the write.
  const res = await repo.markSent(routeId, userId);
  if (!res) throw AppError.conflict(CLOSED);

  const { route, sent, first } = res;
  if (sent) {
    const what = { routeId, routeNo: route.routeNo, stops: route.stops.length };
    notifyDriverRoute(
      route.driverId,
      first
        ? { kind: 'route-assigned', ...what, startLabel: route.startLabel }
        : { kind: 'route-updated', ...what },
    );
  }
  return present(route);
}

/**
 * Calculate the road line and km/time for the order as it stands, on request, and name
 * the stops that will be late. Moves nothing.
 */
export async function recalculate(
  routeId: string,
  version: number,
): Promise<RouteDto & PlanFindings> {
  const route = await openRoute(routeId);
  if (route.version !== version) throw AppError.conflict(STALE);

  const { saved, findings } = await calculate(routeId, version);
  if (!saved) throw AppError.conflict(STALE);

  return { ...(await presentSaved(routeId)), ...findings };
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
  clientName: string;
  /** Where the plan put this stop when it was Sent. */
  lat: number;
  lng: number;
  /** Where the order is delivered now, for navigation: a corrected address is already here. */
  pin: { lat: number; lng: number } | null;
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
  /** 1, 2, 3... for this driver on that day. Never changes. */
  routeNo: number;
  /** `YYYY-MM-DD`. */
  routeDate: string;
  status: 'ACTIVE' | 'COMPLETED';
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
 * The line the phone draws: the saved calculation when it belongs to the Sent version, else
 * the one stored with the Send. The calculation can be the newer one: a stop that leaves by
 * itself is gone from the phone without a Resend, and it takes a Recalculate to draw the
 * road without it.
 */
function sentLineOf(route: repo.RouteRow): [number, number][] | null {
  const inStep = route.sentVersion !== null && route.calculatedVersion === route.sentVersion;
  const planned = inStep ? savedLine(route.plannedLine) : [];
  const line = planned.length > 0 ? planned : savedLine(route.sentLine);
  return line.length > 0 ? line : null;
}

const hasText = (s: string | null): s is string => !!s && s.trim() !== '';

/**
 * One Sent route as the driver's phone reads it.
 *
 * The phone polls this, so it makes NO routing-engine call and no totals: the line
 * is the one saved at Send (`sentLineOf`), or null.
 * The order is the one last Sent (`sentStops`), not the console's live plan, so a
 * reorder does not move the driver's list until an operator presses Resend. Orders
 * that have since gone to someone else (or back to the pool), or were marked Failed or
 * Cancelled, are left out and the rest are numbered 1..n.
 */
function forPhone(
  route: repo.RouteRow,
  byId: ReadonlyMap<string, SnapshotConsignment>,
): DriverRouteDto {
  const completed = route.status === 'COMPLETED';
  const start = { lat: route.startLat, lng: route.startLng };

  const stops: DriverRouteStopDto[] = [];
  for (const { consignmentId, lat, lng } of phoneOrderOf(route)) {
    const c = byId.get(consignmentId);
    if (!c || !belongsOnRoute(c, route.driverId)) continue;
    // Put back to work after the route was finished: a normal job now.
    if (completed && c.status !== 'DELIVERED') continue;
    stops.push({
      seq: stops.length + 1,
      consignmentId: c.id,
      orderNo: c.orderNo,
      status: c.status,
      clientName: c.client.name,
      receiverName: c.receiverName,
      receiverLine1: c.receiverLine1,
      receiverCity: c.receiverCity,
      receiverProvince: c.receiverProvince,
      receiverPhone: c.receiverPhone,
      lat,
      lng,
      pin: plottable(c.receiverLat, c.receiverLng)
        ? { lat: c.receiverLat as number, lng: c.receiverLng as number }
        : null,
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
      itemCodes: c.items.map((i) => i.barcode).filter(hasText),
    });
  }

  // From the driver's own stops only — the list returned below — so the count the
  // phone shows never includes an order that has gone to someone else.
  const progress = routeProgress(stops.map((s) => ({ seq: s.seq, status: s.status, mine: true })));

  return {
    id: route.id,
    ...nameOf(route),
    status: completed ? 'COMPLETED' : 'ACTIVE',
    version: route.sentVersion ?? route.version,
    sentAt: route.sentAt,
    start: { ...start, label: route.startLabel },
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
    line: completed ? null : sentLineOf(route),
    stops,
  };
}

/**
 * The stops the phone lists, before those that are no longer his are left out: the order
 * last Sent. The plan itself for a route Sent before copies were kept, and for a finished
 * one: a stop taken off since cannot be cleared from the phone by a Resend any more.
 */
function phoneOrderOf(route: repo.RouteRow) {
  const copy = route.status === 'COMPLETED' ? null : readSentStops(route.sentStops);
  return (
    copy ??
    route.stops.map((s) => ({
      consignmentId: s.consignmentId,
      lat: s.plannedLat,
      lng: s.plannedLng,
    }))
  );
}

async function toPhone(routes: repo.RouteRow[]): Promise<DriverRouteDto[]> {
  const ids = new Set(routes.flatMap(phoneOrderOf).map((s) => s.consignmentId));
  const orders = await repo.findConsignmentsForSnapshot([...ids]);
  const byId = new Map(orders.map((c) => [c.id, c]));
  return routes.map((route) => forPhone(route, byId));
}

/** GET /mine: every route this driver was Sent, unfinished first, then those finished today. */
export async function driverRoutes(driverId: string): Promise<{ data: DriverRouteDto[] }> {
  const routes = await toPhone(await repo.findForDriver(driverId, startOfToday(), true));
  return { data: routes.filter((r) => r.stops.length > 0) };
}

/** A driver's unfinished routes, each with what the phone was given of it. */
async function sharesOf(driverId: string) {
  const routes = await repo.findShares(driverId);
  return routes.map((r) => ({
    ...shareOf(
      r,
      r.stops.map((s) => s.consignmentId),
    ),
    firstSentAt: r.firstSentAt,
  }));
}

/** The one route an app that shows only one is on, or null when nothing Sent is open. */
async function routeOnOldApp(
  driverId: string,
  shares: (RouteShare & { firstSentAt: Date | null })[],
): Promise<string | null> {
  const sent = shares.flatMap((r) => (r.sentAt ? [{ ...r, held: r.sentIds ?? r.stopIds }] : []));
  if (sent.length === 0) return null;

  const orders = await repo.findOrderStates([...new Set(sent.flatMap((r) => r.held))]);
  const statuses = new Map(
    orders.flatMap((o) => (belongsOnRoute(o, driverId) ? [[o.id, o.status] as const] : [])),
  );
  const routes = sent.map((r) => ({ ...r, statuses: r.held.flatMap((id) => statuses.get(id) ?? []) }));
  return routeForOldApp(routes)?.id ?? null;
}

/**
 * GET /me: the one route an app from before 1.2.0 shows. It stays the same one until its
 * work is done. With nothing open it is the last one finished today, so the driver sees
 * that it is complete.
 */
export async function driverRoute(driverId: string): Promise<{ data: DriverRouteDto | null }> {
  const id = await routeOnOldApp(driverId, await sharesOf(driverId));
  const route = id
    ? await repo.findById(id)
    : await repo.findLastSentRoute(driverId, startOfToday());
  // It can be cancelled between the two reads.
  if (!route || route.status === 'SUPERSEDED') return { data: null };
  const [data] = await toPhone([route]);
  return { data };
}

/**
 * Orders the driver's job list must not show yet, because their route was not Sent or
 * they were added since. The caller hides only those not started. `severalRoutes` is
 * false for an app that shows one route: the other routes' orders wait as well, or they
 * would look like loose jobs.
 */
export async function hiddenFromDriver(
  driverId: string,
  severalRoutes: boolean,
): Promise<string[]> {
  const shares = await sharesOf(driverId);
  return severalRoutes
    ? hiddenOrderIds(shares)
    : hiddenOrderIds(shares, await routeOnOldApp(driverId, shares));
}

/**
 * Apply an operator's order.
 *
 * Strictly a permutation: the submitted list must be exactly the current stops,
 * rearranged. Allowing additions or removals here would change what the driver is
 * carrying under the guise of dragging a row.
 *
 * No engine call unless `recalculate` is asked for, and no push: the phone keeps
 * the order it was Sent until the operator presses Resend. `meetDeadlines` comes with an
 * applied proposal only, and is saved as the route's choice.
 */
export async function reorder(
  routeId: string,
  input: ReorderRouteInput,
): Promise<RouteDto & PlanFindings> {
  const route = await openRoute(routeId);
  // A stale screen must hear that, not that its list is wrong.
  if (route.version !== input.version) throw AppError.conflict(STALE);

  const order = input.consignmentIds;
  const current = route.stops.map((s) => s.consignmentId);
  const submitted = new Set(order);
  if (
    submitted.size !== order.length ||
    submitted.size !== current.length ||
    current.some((id) => !submitted.has(id))
  ) {
    throw AppError.badRequest(
      'A reorder must contain exactly the stops already on the route, each once',
    );
  }

  const { meetDeadlines } = input;
  const version = await repo.reorderStops(
    routeId,
    input.version,
    order,
    meetDeadlines === undefined
      ? null
      : { meetDeadlines, sameOrder: order.every((id, i) => id === current[i]) },
  );
  if (version === null) throw AppError.conflict(STALE);

  let findings: PlanFindings | null = null;
  if (input.recalculate) {
    // The reorder already stands; a failed calculation leaves it not `accurate`.
    try {
      const result = await calculate(routeId, version);
      // Not of the route that is answered with, when somebody changed it meanwhile.
      if (result.saved) findings = result.findings;
    } catch (err) {
      console.warn('[routes] Reordered route saved without recalculating:', err);
    }
  }

  return { ...(await presentSaved(routeId)), ...findings };
}

/**
 * Take one order off a live plan. The order keeps its assignment — only its place
 * in the run goes, and it becomes a normal job. He is told of it when his phone did not
 * list it before; a stop he was sent he keeps until the Resend, and that is what he hears.
 * No engine call: the route reads not `accurate` until recalculated.
 */
export async function removeStop(
  routeId: string,
  consignmentId: string,
  version: number,
): Promise<RouteDto> {
  const route = await openRoute(routeId);
  if (route.version !== version) throw AppError.conflict(STALE);
  if (route.stops.length <= 1) throw AppError.conflict('Cancel the route instead');

  const res = await repo.removeStop(routeId, consignmentId, version);
  if (res === 'stale') throw AppError.conflict(STALE);
  if (res === 'not-found') throw AppError.notFound('That order is not on this route');
  if (res.newJob) void notifyAssigned(res.newJob.driverId, res.newJob);

  return presentSaved(routeId);
}

/**
 * Bring routes up to date with orders that changed: those unassigned, re-assigned,
 * failed or cancelled come off the plans they were on, and a route closes when its last
 * stop was delivered or has gone.
 * Called by the modules that change orders after their write has committed, so it NEVER
 * throws: a failure here is logged and the plan merely keeps a stop that should have
 * gone. No engine call and no push.
 */
export async function dropStopsForOrders(consignmentIds: string[]): Promise<void> {
  try {
    if (consignmentIds.length === 0) return;
    await repo.dropStopsForOrders([...new Set(consignmentIds)]);
  } catch (err) {
    console.warn('[routes] Could not take orders off their routes:', err);
  }
}

/**
 * The delivery address of an order was corrected: move its stop there. Called after that
 * edit has committed, so it NEVER throws. The phone keeps its order until a Resend, but
 * navigates to the new pin at once (`pin` on its stops).
 */
export async function moveStopPin(consignmentId: string): Promise<void> {
  try {
    await repo.moveStopPin(consignmentId);
  } catch (err) {
    console.warn('[routes] Could not move the stop of a corrected address:', err);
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
 * the tour's. `meetDeadlines` tries the other choice; absent means the route's own.
 * Finished stops are not sent to the engine. A new order puts them in front; when the work
 * ahead stays as it is, the answer is the saved order, wherever they are in it.
 */
export async function optimisePreview(routeId: string, choice?: boolean) {
  const route = await openRoute(routeId);
  const { finished, open, origin } = workAhead(startOf(route), stopsOf(route));
  if (open.length === 0) throw AppError.conflict(NOTHING_LEFT);

  const meetDeadlines = choice ?? route.meetDeadlines;
  const order = await orderStops(
    origin,
    open.map((s) => ({
      id: s.consignmentId,
      lat: s.lat,
      lng: s.lng,
      deliverBefore: s.deliverBefore,
    })),
    endOf(route),
    { meetDeadlines, departAt: departureFor(open, new Date()) },
    { log: 'previewing an optimisation', unavailable: 'The routing engine is unavailable right now' },
  );

  const byId = new Map(open.map((s) => [s.consignmentId, s]));
  const ahead = order.ids.map((id) => byId.get(id)!);
  const unchanged = ahead.every((s, i) => s === open[i]);

  // The stored totals can be of another run than this one: with the stops that have left the
  // route since, in the order it had, or with those delivered since, which the proposal
  // leaves out. The difference would be sold as a saving, so there is none until a Recalculate.
  const { calculatedAt } = route;
  const comparable =
    isAccurate(route) &&
    finished.every(
      (s) => !s.deliveredAt || (calculatedAt !== null && s.deliveredAt <= calculatedAt),
    );
  const current = {
    distanceM: comparable ? route.plannedDistanceM : null,
    durationS: comparable ? route.plannedDurationS : null,
  };
  const { distanceM, durationS } = order.tour;

  return {
    routeId,
    /** Send this back to PATCH /sequence to accept the proposal. */
    consignmentIds: (unchanged ? route.stops : [...finished, ...ahead]).map((s) => s.consignmentId),
    version: route.version,
    /** Which choice this is the answer to. Accepting it saves the choice as well. */
    meetDeadlines,
    unchanged,
    current,
    proposed: { distanceM, durationS },
    saves: {
      distanceM: current.distanceM === null ? null : current.distanceM - distanceM,
      durationS: current.durationS === null ? null : current.durationS - durationS,
    },
    ...findingsOf(ahead, order),
  };
}
