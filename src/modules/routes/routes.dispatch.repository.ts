import { ConsignmentStatus, type Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { isOpen } from '../../constants/statusFlow.js';
import { AppError } from '../../utils/httpError.js';
import { mainNumber } from '../../utils/orderNumber.js';
import { driverRefusal, isStartedNotCollected } from '../consignments/consignments.assign.rules.js';
import {
  assignOrdersTx,
  changeStatusManyTx,
  findStandingCancellationsTx,
  lockDriverTx,
  lockOrdersTx,
  unassignOrdersTx,
  type LockedOrder,
} from '../consignments/consignments.repository.js';
import type { RouteLeft } from './routes.notify.js';
import {
  belongsOnRoute,
  changedOrders,
  COLLECTED,
  isOnPhone,
  routeName,
  shareOf,
  type PlanOrder,
  type PlanRefusal,
} from './routes.plan.js';
import {
  createRouteTx,
  findByClientKey,
  findConsignmentsForRoute,
  findRoutesHolding,
  lockRoutesTx,
  takeOffRoutesTx,
  writeSequenceTx,
  type LockedRoute,
} from './routes.repository.js';

/*
 * The two writes that change orders AND a route: saving a plan, and cancelling one.
 * Each is one transaction, so there is never a route without its orders or orders
 * given away without a route.
 *
 * Rows are locked in the same order everywhere: the driver, the orders by id, the
 * routes by id. Whatever was read before the locks is read again under them.
 */

type Tx = Prisma.TransactionClient;

const TX = { maxWait: 5_000, timeout: 30_000 } as const;

export interface Actor {
  id: string;
  email: string;
}

/* ------------------------------------------------------------- refusals */

/** So many orders fit in a sentence; all of them are in `details`. */
const NAMED = 5;

/** The plan and the orders no longer fit together. Nothing was saved. */
export function ordersChanged(orders: PlanRefusal[]): AppError {
  const nameOf = ({ orderNo, clientReference }: PlanRefusal) =>
    orderNo === null ? 'A deleted order' : mainNumber({ orderNo, clientReference });
  const named = orders
    .slice(0, NAMED)
    .map((o) => `${nameOf(o)} (${o.reason})`)
    .join(', ');
  const more = orders.length > NAMED ? ` and ${orders.length - NAMED} more` : '';
  return new AppError(
    409,
    'ORDERS_CHANGED',
    `Nothing was saved. These orders cannot go on the route: ${named}${more}`,
    { orders },
  );
}

/** Somebody else changed or closed the route first. Nothing was saved. */
export const routeChanged = (): AppError =>
  new AppError(
    409,
    'ROUTE_CHANGED',
    'This route has changed or was closed. You now see the latest version: check it and try again.',
  );

function assertUnchanged(route: LockedRoute | undefined, version: number): void {
  if (!route || route.status !== 'ACTIVE' || route.version !== version) throw routeChanged();
}

/* --------------------------------------------------------------- orders */

/** One order of a plan request: what decides whether it may go, and what it is planned on. */
export interface PlanningOrder extends PlanOrder {
  status: ConsignmentStatus;
  pickupAfter: Date;
  deliverBefore: Date;
}

export async function findPlanningOrders(
  ids: string[],
  db: Tx = prisma,
): Promise<PlanningOrder[]> {
  const orders = await findConsignmentsForRoute(ids, db);
  const cancelled = await findStandingCancellationsTx(db, ids);
  const drivers = await db.driver.findMany({
    where: { id: { in: [...new Set(orders.flatMap((o) => o.driverId ?? []))] } },
    select: { id: true, name: true },
  });
  const names = new Map(drivers.map((d) => [d.id, d.name]));
  return orders.map((o) => ({
    ...o,
    driverName: names.get(o.driverId ?? '') ?? null,
    cancellationOnFile: cancelled.has(o.id),
  }));
}

/* ------------------------------------------------------------ save a plan */

interface Place {
  lat: number;
  lng: number;
  label?: string;
}

/** The route being added to, at the version the operator saw. */
export interface PlanOnto {
  routeId: string;
  version: number;
}

export interface PlanAnew {
  start: Place;
  end?: Place;
  clientKey?: string;
}

interface Planned {
  driverId: string;
  /** The orders that join, exactly as they were checked before Google was asked. */
  added: PlanningOrder[];
  /** Every stop of the route in visiting order, finished ones first. */
  sequence: { consignmentId: string; plannedLat: number; plannedLng: number }[];
  meetDeadlines: boolean;
  line: { points: [number, number][]; distanceM: number; durationS: number };
  actor: Actor;
}

export type SavePlanInput = Planned &
  ({ target: PlanOnto; create?: undefined } | { create: PlanAnew; target?: undefined });

/** A job that left a driver's phone. */
export interface LostJob {
  driverId: string;
  id: string;
  orderNo: string;
  clientReference: string | null;
}

const lostJob = (
  { id, orderNo, clientReference }: Omit<LostJob, 'driverId'>,
  driverId: string,
): LostJob => ({ driverId, id, orderNo, clientReference });

export interface SavedPlan {
  routeId: string;
  /** False when the same request had already been saved: nothing was written now. */
  saved: boolean;
  /** Taken from other drivers. */
  lost: LostJob[];
  /** Other routes of this driver, already sent, that lost stops. */
  left: RouteLeft[];
  /** Jobs this driver had begun that are gone from his phone and not counted in `left`. */
  held: LostJob[];
}

/**
 * Give the driver the orders and put them on the route, or do nothing at all.
 *
 * Planning can take Google two minutes, so everything that was checked before it is
 * checked again here, under lock.
 */
export function savePlan(input: SavePlanInput): Promise<SavedPlan> {
  const { driverId, target, create, added, actor } = input;
  const ids = added.map((o) => o.id);
  const nothing = (routeId: string): SavedPlan => ({
    routeId,
    saved: false,
    lost: [],
    left: [],
    held: [],
  });

  return prisma.$transaction(async (tx) => {
    // First, so that two plans for one driver take turns: the number, the key and the
    // orders on his routes all depend on what the other one wrote.
    const driver = await lockDriverTx(tx, driverId);

    if (create?.clientKey) {
      const same = await findByClientKey(driverId, create.clientKey, tx);
      if (same) return nothing(same.id);
    }

    await lockOrdersTx(tx, ids);
    const now = await findPlanningOrders(ids, tx);
    if (target && now.length === ids.length && now.every((o) => o.routeId === target.routeId)) {
      return nothing(target.routeId);
    }

    // He may have gone home meanwhile.
    const unavailable = driverRefusal(driver);
    if (unavailable) throw unavailable;
    const changed = changedOrders(added, now);
    if (changed.length > 0) throw ordersChanged(changed);

    // All in one go: taken one after the other, two plans that swap orders between two
    // drivers' routes would each hold the route the other one waits for.
    const holding = await findRoutesHolding(ids, tx);
    const routes = await lockRoutesTx(tx, target ? [...holding, target.routeId] : holding);
    if (target) assertUnchanged(routes.find((r) => r.id === target.routeId), target.version);

    const shares = new Map(routes.map((r) => [r.id, shareOf(r, ids)]));
    const lost = added.flatMap((o) =>
      o.driverId !== null &&
      o.driverId !== driverId &&
      isOnPhone(o, shares.get(o.routeId ?? '') ?? null)
        ? [lostJob(o, o.driverId)]
        : [],
    );

    const taken = await takeOffRoutesTx(tx, ids, target?.routeId);
    const left = taken
      .filter((r) => r.driverId === driverId && r.removed > 0)
      .map(({ routeId, routeNo, removed }) => ({ routeId, routeNo, removed }));

    // Orders he has already keep their status, except one begun on another route: its
    // arrival there would be billed as waiting here.
    const toAssign = added.filter(
      (o) => o.driverId !== driverId || (o.routeId !== null && isStartedNotCollected(o.status)),
    );
    // Begun again, a job waits for the Send of the route it is on now, like the others there.
    const waits = (o: PlanningOrder, routeId: string | null) => {
      const share = routeId === null ? null : shares.get(routeId);
      return !share || !isOnPhone({ id: o.id, status: 'ASSIGNED' }, share);
    };
    const held = toAssign
      .filter((o) => o.driverId === driverId && waits(o, o.routeId) && waits(o, target?.routeId ?? null))
      .map((o) => lostJob(o, driverId));

    const { refused } = await assignOrdersTx(tx, {
      ids: toAssign.map((o) => o.id),
      driver,
      startedToo: true,
      actorId: actor.id,
      actorEmail: actor.email,
    });
    if (refused.length > 0) {
      throw ordersChanged(
        refused.map(({ id, orderNo, clientReference, message }) => ({
          id,
          orderNo,
          clientReference,
          reason: message,
        })),
      );
    }

    const routeId = create ? await createTx(tx, input, create) : await extendTx(tx, input, target);
    return { routeId, saved: true, lost, left, held };
  }, TX);
}

function createTx(tx: Tx, input: Planned, anew: PlanAnew): Promise<string> {
  const { line } = input;
  return createRouteTx(tx, {
    ...anew,
    driverId: input.driverId,
    createdById: input.actor.id,
    meetDeadlines: input.meetDeadlines,
    line: line.points,
    distanceM: line.distanceM,
    durationS: line.durationS,
    stops: input.sequence,
  });
}

/** Start and end stay as they are; the phone keeps the stops it was sent. */
async function extendTx(
  tx: Tx,
  input: Planned,
  { routeId, version }: PlanOnto,
): Promise<string> {
  const { sequence, line } = input;
  const joins = new Set(input.added.map((o) => o.id));
  await tx.routeStop.createMany({
    data: sequence.flatMap((stop, i) =>
      joins.has(stop.consignmentId) ? [{ routeId, ...stop, seq: i + 1 }] : [],
    ),
  });
  await writeSequenceTx(
    tx,
    routeId,
    sequence.map((s) => s.consignmentId),
  );

  const now = new Date();
  await tx.route.update({
    where: { id: routeId },
    data: {
      version: version + 1,
      sequenceSource: 'OPTIMISED',
      optimisedAt: now,
      meetDeadlines: input.meetDeadlines,
      plannedLine: line.points,
      plannedDistanceM: line.distanceM,
      plannedDurationS: line.durationS,
      calculatedVersion: version + 1,
      calculatedAt: now,
    },
    select: { id: true },
  });
  return routeId;
}

/* ----------------------------------------------------------- cancel a route */

export interface CancelRouteTxInput {
  routeId: string;
  /** What the operator was looking at: a colleague's added stops are not cancelled unseen. */
  version: number;
  orders: 'unassign' | 'cancel';
  reason?: string;
  actor: Actor;
}

export interface CancelledRoute {
  driverId: string;
  routeNo: number | null;
  sent: boolean;
  unassigned: number;
  cancelled: number;
  kept: number;
  /** Orders that left his phone, by whether he had collected them. */
  gone: { uncollected: LostJob[]; onVan: LostJob[] };
}

/**
 * Close a route and take its orders off the driver, or cancel them.
 *
 * `unassign`: what is not collected goes back to the queue; parcels already in the van
 * stay with him as ordinary jobs, because someone still has to deliver them. `cancel`:
 * everything not delivered is Cancelled and keeps its driver, as any correction does.
 * An order that is no longer his, or was closed off, is left alone.
 */
export function cancelRouteTx(input: CancelRouteTxInput): Promise<CancelledRoute> {
  const { routeId, actor } = input;

  return prisma.$transaction(async (tx) => {
    const planned = await tx.routeStop.findMany({
      where: { routeId },
      select: { consignmentId: true },
    });
    const orders = await lockOrdersTx(
      tx,
      planned.map((s) => s.consignmentId),
    );
    const [route] = await lockRoutesTx(tx, [routeId]);
    if (!route) throw AppError.notFound('Route not found');
    // The version also proves that the orders locked above are still the ones on it.
    assertUnchanged(route, input.version);

    const held = orders.filter((o) => belongsOnRoute(o, route.driverId) && isOpen(o.status));
    const uncollected = held.filter((o) => !COLLECTED.has(o.status));
    const onVan = held.filter((o) => COLLECTED.has(o.status));
    const cancelToo = input.orders === 'cancel';

    if (cancelToo) {
      const at = new Date();
      await changeStatusManyTx(tx, {
        next: ConsignmentStatus.CANCELLED,
        rows: held.map((o) => ({
          id: o.id,
          from: o.status,
          driverId: o.driverId,
          at,
          note: input.reason ?? null,
          isOverride: true,
        })),
        actorId: actor.id,
        actorEmail: actor.email,
      });
    } else {
      const { refused } = await unassignOrdersTx(tx, {
        ids: uncollected.map((o) => o.id),
        startedToo: true,
        note: `${routeName(route.routeNo)} cancelled`,
        actorId: actor.id,
        actorEmail: actor.email,
      });
      // Under the lock this cannot happen, so it is a fault here and not a conflict.
      if (refused.length > 0) throw new Error(`Could not unassign: ${refused[0]!.message}`);
    }
    await tx.route.update({
      where: { id: routeId },
      data: { status: 'SUPERSEDED' },
      select: { id: true },
    });

    const share = shareOf(
      route,
      held.map((o) => o.id),
    );
    const seen = (list: LockedOrder[]) =>
      list.filter((o) => isOnPhone(o, share)).map((o) => lostJob(o, route.driverId));

    return {
      driverId: route.driverId,
      routeNo: route.routeNo,
      sent: route.sentAt !== null,
      unassigned: cancelToo ? 0 : uncollected.length,
      cancelled: cancelToo ? held.length : 0,
      kept: cancelToo ? 0 : onVan.length,
      gone: { uncollected: seen(uncollected), onVan: seen(onVan) },
    };
  }, TX);
}
