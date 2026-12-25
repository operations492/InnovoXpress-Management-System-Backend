import { AppError } from '../../utils/httpError.js';
import { plottable, type LatLng } from '../../utils/geo.js';
import type { CancelRouteInput, PlanRouteInput } from '../../schemas/route.schema.js';
import { driverRefusal } from '../consignments/consignments.assign.rules.js';
import {
  noteRemoved,
  notifyRemovedJobs,
  type RemovedJobs,
} from '../consignments/consignments.notify.js';
import {
  cancelRouteTx,
  findPlanningOrders,
  ordersChanged,
  routeChanged,
  savePlan,
  type Actor,
  type LostJob,
  type PlanningOrder,
} from './routes.dispatch.repository.js';
import { notifyDriverRoute } from './routes.notify.js';
import { departureFor, sortPlanOrders, workAhead } from './routes.plan.js';
import { findByClientKey, findById, findDriver } from './routes.repository.js';
import {
  endOf,
  findingsOf,
  orderStops,
  present,
  presentSaved,
  stopsOf,
  type PlanFindings,
  type RouteDto,
} from './routes.service.js';

/*
 * What an operator does with orders and a route in one step: Assign & route, and
 * Cancel route. Apart from routes.service because both change orders, and the
 * consignments module calls routes.service.
 *
 * One action sends each driver at most one message, and none about work his phone
 * never showed him.
 */

/* ------------------------------------------------------- assign and route */

/** Without the findings when this answer did not ask Google. */
export interface PlannedRoute extends PlanFindings {
  /** True for a new route. False when added to one, or when the request was a repeat. */
  created: boolean;
  route: RouteDto;
}

/** A stop as planning sees it, whether it is on the route already or about to join. */
type PlanStop = ReturnType<typeof stopsOf>[number];

/** Requests under way, by everything they ask for: the `clientKey` is in it. */
const underWay = new Map<string, Promise<PlannedRoute>>();

/**
 * Give these orders to a driver and put them on a route: a new one, or one he has.
 *
 * The second click of a double click waits for the answer to the first. The save would
 * find the first one's route anyway, but by then Google had been asked, and paid, twice.
 */
export async function planRoute(input: PlanRouteInput, actor: Actor): Promise<PlannedRoute> {
  const request = JSON.stringify(input);
  const first = underWay.get(request);
  if (first) return { ...(await first), created: false };

  const answer = planOnce(input, actor).finally(() => underWay.delete(request));
  underWay.set(request, answer);
  return answer;
}

/**
 * Check everything, ask Google, then save orders and route together (`savePlan`, which
 * checks again). Whatever fails, nothing is saved.
 *
 * A request that arrives twice, by a double click or because its answer got lost, is
 * answered with the route it made. That comes before every check: what the first one did
 * would fail them. And it is looked up AFTER the orders were read, or a first one saved
 * in between would show in the orders only, and they would read as taken.
 */
async function planOnce(input: PlanRouteInput, actor: Actor): Promise<PlannedRoute> {
  const { driverId, routeId, clientKey } = input;

  const target = routeId ? await findById(routeId) : null;
  if (routeId && target?.driverId !== driverId) throw AppError.notFound('Route not found');

  const ids = [...new Set(input.consignmentIds)];
  const orders = await findPlanningOrders(ids);
  if (!routeId) {
    const same = await findByClientKey(driverId, clientKey);
    if (same) return { created: false, route: present(same) };
  }

  const sorted = sortPlanOrders(
    ids,
    orders,
    { driverId, routeId: target?.id ?? null },
    input.moveIds,
  );
  if (target && sorted.onTarget.length === ids.length) {
    // Read again: the first one may have added them after `target` was read.
    return { created: false, route: await presentSaved(target.id) };
  }

  const driver = await findDriver(driverId);
  if (!driver) throw AppError.notFound('Driver not found');
  const offDuty = driverRefusal(driver);
  if (offDuty) throw offDuty;
  if (target && (target.status !== 'ACTIVE' || target.version !== input.version)) {
    throw routeChanged();
  }
  // A route keeps the start and end it was made with, whatever is added to it.
  const start = target
    ? { lat: target.startLat, lng: target.startLng }
    : placeOf(input.start, 'start');
  const end = target ? endOf(target) : input.end ? placeOf(input.end, 'end') : null;
  if (sorted.refused.length > 0) throw ordersChanged(sorted.refused);

  // In the order they were selected, which orders at one address keep.
  const there = new Set(sorted.onTarget.map((o) => o.id));
  const byId = new Map(orders.map((o) => [o.id, o]));
  const added = ids.filter((id) => !there.has(id)).map((id) => byId.get(id)!);

  const meetDeadlines = input.meetDeadlines ?? target?.meetDeadlines ?? true;
  const plan = await planStops(start, end, target ? stopsOf(target) : [], added, meetDeadlines);

  const saved = await savePlan({
    driverId,
    ...(target
      ? { target: { routeId: target.id, version: target.version } }
      : { create: { start: input.start!, end: input.end, clientKey } }),
    added,
    sequence: plan.sequence,
    meetDeadlines,
    line: plan.line,
    actor,
  });

  tellRemoved(saved.lost);
  if (saved.left.length > 0) {
    notifyDriverRoute(driverId, {
      kind: 'route-updated',
      left: saved.left,
      jobs: saved.held.length,
    });
  } else {
    tellRemoved(saved.held);
  }

  return {
    created: saved.saved && !target,
    route: await presentSaved(saved.routeId),
    ...plan.findings,
  };
}

/** Where a new route starts or ends. (0,0) is in range but nobody's depot. */
function placeOf(place: PlanRouteInput['start'], which: 'start' | 'end'): LatLng {
  if (!place || !plottable(place.lat, place.lng)) {
    throw AppError.badRequest(`The ${which} location is not a usable coordinate`);
  }
  return { lat: place.lat, lng: place.lng };
}

const stopToAdd = (o: PlanningOrder): PlanStop => ({
  consignmentId: o.id,
  orderNo: o.orderNo,
  clientReference: o.clientReference,
  status: o.status,
  deliveredAt: null,
  pickupAfter: o.pickupAfter,
  deliverBefore: o.deliverBefore,
  // Orders without a pin were refused before this.
  lat: o.receiverLat!,
  lng: o.receiverLng!,
});

/** Ask Google for the order. Finished stops stay in front and are not sent. */
async function planStops(
  start: LatLng,
  end: LatLng | null,
  onRoute: PlanStop[],
  added: PlanningOrder[],
  meetDeadlines: boolean,
) {
  const joining = added.map(stopToAdd);
  const { finished, open, origin } = workAhead(start, onRoute, joining);
  const toDrive = [...open, ...joining];

  const order = await orderStops(
    origin,
    toDrive.map(({ consignmentId, lat, lng, deliverBefore }) => ({
      id: consignmentId,
      lat,
      lng,
      deliverBefore,
    })),
    end,
    { meetDeadlines, departAt: departureFor(toDrive, new Date()) },
    {
      log: 'planning a route',
      unavailable:
        'Route planning is not available right now. Nothing was saved. Try again in a few minutes.',
    },
  );

  const byId = new Map(toDrive.map((s) => [s.consignmentId, s]));
  const visits = order.ids.map((id) => byId.get(id)!);

  return {
    sequence: [...finished, ...visits].map((s) => ({
      consignmentId: s.consignmentId,
      plannedLat: s.lat,
      plannedLng: s.lng,
    })),
    line: order.tour,
    findings: findingsOf(visits, order),
  };
}

/* ----------------------------------------------------------- cancel a route */

export interface CancelledRouteDto {
  routeId: string;
  routeNo: number;
  /** Back to the queue. */
  unassigned: number;
  cancelled: number;
  /** Already collected, and still the driver's to deliver. */
  kept: number;
}

/** Cancel one route. Its orders go back to the queue, or are cancelled with it. */
export async function cancelRoute(
  routeId: string,
  input: CancelRouteInput,
  actor: Actor,
): Promise<CancelledRouteDto> {
  const { driverId, routeNo, sent, gone, ...counts } = await cancelRouteTx({
    routeId,
    version: input.version,
    orders: input.orders,
    reason: input.reason,
    actor,
  });
  const ordersCancelled = input.orders === 'cancel';

  if (sent) {
    const removed = gone.uncollected.length;
    const onVan = gone.onVan.length;
    // Nothing left of what he was sent: to him the route was finished.
    if (removed + onVan > 0) {
      notifyDriverRoute(driverId, {
        kind: 'route-cancelled',
        routeId,
        routeNo,
        removed,
        onVan,
        ordersCancelled,
      });
    }
  } else {
    // He never saw this route, only the jobs on it that he had begun before.
    tellRemoved(ordersCancelled ? [...gone.uncollected, ...gone.onVan] : gone.uncollected);
  }

  return { routeId, routeNo: routeNo ?? 1, ...counts };
}

/** "4 jobs removed": one message for each driver who lost some. */
function tellRemoved(jobs: LostJob[]): void {
  const removed = new Map<string, RemovedJobs>();
  for (const { driverId, ...job } of jobs) noteRemoved(removed, driverId, job);
  notifyRemovedJobs(removed);
}
