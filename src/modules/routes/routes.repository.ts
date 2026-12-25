import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { businessToday } from '../../utils/businessTime.js';
import { plottable } from '../../utils/geo.js';
import { lockDriverTx, lockOrdersTx } from '../consignments/consignments.repository.js';
import { belongsOnRoute, isOnPhone, readSentStops, shareOf } from './routes.plan.js';

/**
 * All Prisma access for planned routes.
 *
 * The functions ending in `Tx` run inside the caller's transaction, so that planning
 * and cancelling (routes.dispatch) can change orders and routes in one piece. Locks are
 * always taken in the same order, or two actions wait for each other for ever: the
 * driver, then orders by id, then routes by id.
 */

type Tx = Prisma.TransactionClient;

/** Everything runs on the server between the first lock and the commit; no Google call. */
const TX = { maxWait: 5_000, timeout: 30_000 } as const;

/** What a stop shows about its order — the console's stops; the phone's snapshot extends it. */
const stopConsignmentSelect = {
  id: true,
  orderNo: true,
  clientReference: true,
  status: true,
  driverId: true,
  priority: true,
  receiverName: true,
  receiverLine1: true,
  receiverProvince: true,
  receiverCity: true,
  receiverLat: true,
  receiverLng: true,
  pickupAfter: true,
  pickupBefore: true,
  deliverAfter: true,
  deliverBefore: true,
  deliveredAt: true,
} satisfies Prisma.ConsignmentSelect;

/**
 * What the driver's phone needs on top of a stop to run the route: who to call at
 * the door, where the goods are collected, and every code a parcel of the order can
 * be scanned by. Used only by `findConsignmentsForSnapshot`, so console reads stay
 * as narrow as they were.
 */
const snapshotConsignmentSelect = {
  ...stopConsignmentSelect,
  receiverPhone: true,
  senderName: true,
  senderLine1: true,
  senderCity: true,
  senderLat: true,
  senderLng: true,
  client: { select: { name: true } },
  items: { select: { barcode: true, qty: true } },
} satisfies Prisma.ConsignmentSelect;

export type SnapshotConsignmentRow = Prisma.ConsignmentGetPayload<{
  select: typeof snapshotConsignmentSelect;
}>;

const stopSelect = {
  id: true,
  consignmentId: true,
  seq: true,
  plannedLat: true,
  plannedLng: true,
  consignment: { select: stopConsignmentSelect },
} satisfies Prisma.RouteStopSelect;

const routeSelect = {
  id: true,
  driverId: true,
  status: true,
  version: true,
  routeNo: true,
  routeDate: true,
  startLat: true,
  startLng: true,
  startLabel: true,
  endLat: true,
  endLng: true,
  endLabel: true,
  sequenceSource: true,
  optimisedAt: true,
  meetDeadlines: true,
  plannedDistanceM: true,
  plannedDurationS: true,
  calculatedVersion: true,
  calculatedAt: true,
  plannedLine: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  sentAt: true,
  sentById: true,
  sentVersion: true,
  firstSentAt: true,
  sentStops: true,
  sentLine: true,
  driver: { select: { id: true, name: true, code: true, mapColorIndex: true } },
  stops: { select: stopSelect, orderBy: { seq: 'asc' } },
} satisfies Prisma.RouteSelect;

export type RouteRow = Prisma.RouteGetPayload<{ select: typeof routeSelect }>;
export type RouteStopRow = RouteRow['stops'][number];

/* ------------------------------------------------------------------ */
/* reads                                                               */
/* ------------------------------------------------------------------ */

/**
 * A driver's unfinished routes of any day, and those finished since a moment: nothing
 * is written on a finished route, so `updatedAt` is when it was. Unfinished first (the
 * status enum lists ACTIVE first), then by day and number.
 */
export function findForDriver(driverId: string, finishedSince: Date, sentOnly = false) {
  return prisma.route.findMany({
    where: {
      driverId,
      ...(sentOnly ? { sentAt: { not: null } } : {}),
      OR: [{ status: 'ACTIVE' }, { status: 'COMPLETED', updatedAt: { gte: finishedSince } }],
    },
    select: routeSelect,
    orderBy: [{ status: 'asc' }, { routeDate: 'asc' }, { routeNo: 'asc' }, { createdAt: 'asc' }],
  });
}

export function findById(routeId: string) {
  return prisma.route.findUnique({ where: { id: routeId }, select: routeSelect });
}

/** The Sent route that was finished last, or is about to be closed: nothing on it is open. */
export function findLastSentRoute(driverId: string, finishedSince: Date) {
  return prisma.route.findFirst({
    where: {
      driverId,
      sentAt: { not: null },
      OR: [{ status: 'ACTIVE' }, { status: 'COMPLETED', updatedAt: { gte: finishedSince } }],
    },
    select: routeSelect,
    orderBy: { updatedAt: 'desc' },
  });
}

/** What each unfinished route holds and what the phone was given of it, without the orders. */
export function findShares(driverId: string) {
  return prisma.route.findMany({
    where: { driverId, status: 'ACTIVE' },
    select: {
      id: true,
      sentAt: true,
      firstSentAt: true,
      sentStops: true,
      stops: { select: { consignmentId: true } },
    },
  });
}

export function findOrderStates(ids: string[]) {
  return prisma.consignment.findMany({
    where: { id: { in: ids } },
    select: { id: true, driverId: true, status: true },
  });
}

/**
 * The number the next route of this driver gets on that day. Every route counts, a
 * cancelled one too: a number is never used twice. Inside a transaction the driver has
 * to be locked first, or two routes get the same one.
 */
export async function nextRouteNo(
  driverId: string,
  day: Date = businessToday(),
  db: Tx = prisma,
): Promise<number> {
  const { _max } = await db.route.aggregate({
    where: { driverId, routeDate: day },
    _max: { routeNo: true },
  });
  return (_max.routeNo ?? 0) + 1;
}

/**
 * The orders behind a Sent snapshot, with the fields a stop carries plus what the
 * phone needs to run the route, so it sees each order's status and owner as they
 * are now.
 */
export function findConsignmentsForSnapshot(ids: string[]): Promise<SnapshotConsignmentRow[]> {
  return prisma.consignment.findMany({
    where: { id: { in: ids } },
    select: snapshotConsignmentSelect,
  });
}

/** An earlier save with the same key — how a double-tapped Save stays harmless. */
export function findByClientKey(driverId: string, clientKey: string, db: Tx = prisma) {
  return db.route.findFirst({
    where: { driverId, clientKey },
    select: routeSelect,
  });
}

/** The orders being routed, with everything needed to validate and plan them. */
export async function findConsignmentsForRoute(ids: string[], db: Tx = prisma) {
  const orders = await db.consignment.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      orderNo: true,
      clientReference: true,
      status: true,
      driverId: true,
      receiverLat: true,
      receiverLng: true,
      pickupAfter: true,
      deliverBefore: true,
      routeStops: {
        where: { route: { status: 'ACTIVE' } },
        select: { route: { select: { id: true, routeNo: true, driverId: true } } },
      },
    },
  });
  return orders.map(({ routeStops, ...order }) => {
    // A stop on a route of someone else's is a leftover, not a place on a route.
    const on = routeStops.find((s) => s.route.driverId === order.driverId)?.route;
    return { ...order, routeId: on?.id ?? null, routeNo: on?.routeNo ?? null };
  });
}

export type RouteOrder = Awaited<ReturnType<typeof findConsignmentsForRoute>>[number];

export function findDriver(driverId: string) {
  return prisma.driver.findUnique({
    where: { id: driverId },
    select: { id: true, name: true, active: true, onShift: true },
  });
}

// Mirrors consignments.repository's findDriverPushToken so the routes module stays self-contained.
export async function findDriverPushToken(driverId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { driverId },
    select: { pushToken: true, active: true },
  });
  return user?.active ? user.pushToken : null;
}

/* ------------------------------------------------------------------ */
/* building blocks for one transaction                                 */
/* ------------------------------------------------------------------ */

export interface LockedRoute {
  id: string;
  driverId: string;
  status: 'ACTIVE' | 'SUPERSEDED' | 'COMPLETED';
  version: number;
  routeNo: number | null;
  sentAt: Date | null;
  sentVersion: number | null;
  sentStops: Prisma.JsonValue;
}

/**
 * Lock these routes and read what they are now, by id. Always in a statement of its own:
 * one that waits for a lock and decides as well still sees the stops from before the wait.
 */
export async function lockRoutesTx(tx: Tx, ids: readonly string[]): Promise<LockedRoute[]> {
  if (ids.length === 0) return [];
  return tx.$queryRaw<LockedRoute[]>`
    SELECT id, "driverId", status::text AS status, version, "routeNo", "sentAt", "sentVersion", "sentStops"
    FROM routes WHERE id = ANY(${[...ids]}::text[]) ORDER BY id FOR UPDATE
  `;
}

/**
 * The unfinished routes these orders are on, or were on when the phone was last sent one:
 * a stop taken off with × is only in that copy until the next Send.
 */
export async function findRoutesHolding(
  orderIds: readonly string[],
  db: Tx = prisma,
): Promise<string[]> {
  if (orderIds.length === 0) return [];
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM routes r
    WHERE r.status = 'ACTIVE' AND (
      EXISTS (
        SELECT 1 FROM route_stops s
        WHERE s."routeId" = r.id AND s."consignmentId" = ANY(${[...orderIds]}::text[])
      ) OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(r."sentStops") = 'array' THEN r."sentStops" ELSE '[]'::jsonb END
        ) sent
        WHERE sent->>'consignmentId' = ANY(${[...orderIds]}::text[])
      )
    )
    ORDER BY r.id
  `;
  return rows.map((r) => r.id);
}

/**
 * Put the stops of a route in this order, in one write: a long route written stop by stop
 * would run out of time. Works because (routeId, seq) is only checked at the commit.
 * Returns how many stops moved.
 */
export function writeSequenceTx(tx: Tx, routeId: string, orderIds: readonly string[]) {
  return tx.$executeRaw`
    UPDATE route_stops s SET seq = v.n::int
    FROM unnest(${[...orderIds]}::text[]) WITH ORDINALITY AS v(id, n)
    WHERE s."routeId" = ${routeId} AND s."consignmentId" = v.id AND s.seq <> v.n::int
  `;
}

/** Close the gaps in the numbering, 1..n. */
function renumberTx(tx: Tx, routeId: string) {
  return tx.$executeRaw`
    UPDATE route_stops s SET seq = n.no
    FROM (
      SELECT id, row_number() OVER (ORDER BY seq)::int AS no
      FROM route_stops WHERE "routeId" = ${routeId}
    ) n
    WHERE s.id = n.id AND s.seq <> n.no
  `;
}

/**
 * Close the routes that are over: SUPERSEDED with no stops left, COMPLETED when every one
 * left is delivered. The caller has them locked. Only an ACTIVE route closes, and none is
 * ever opened again.
 */
export async function closeIfFinishedTx(tx: Tx, routeIds: readonly string[]): Promise<void> {
  if (routeIds.length === 0) return;
  // `updatedAt` by hand, because raw SQL leaves it: it says when the route was finished.
  await tx.$executeRaw`
    UPDATE routes r
    SET status = (CASE WHEN now_on.stops > 0 THEN 'COMPLETED' ELSE 'SUPERSEDED' END)::"RouteStatus",
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    FROM (
      SELECT x.id, count(s.id) AS stops, count(s.id) FILTER (WHERE c.status <> 'DELIVERED') AS undelivered
      FROM routes x
      LEFT JOIN route_stops s ON s."routeId" = x.id
      LEFT JOIN consignments c ON c.id = s."consignmentId"
      WHERE x.id = ANY(${[...routeIds]}::text[])
      GROUP BY x.id
    ) now_on
    WHERE r.id = now_on.id AND r.status = 'ACTIVE' AND now_on.undelivered = 0
  `;
}

/** One route that lost orders. */
export interface TakenOff {
  routeId: string;
  driverId: string;
  routeNo: number | null;
  /** The driver has this route on his phone. */
  sent: boolean;
  /** How many of the stops he was last sent are gone. 0 for a route that was not sent. */
  removed: number;
}

/**
 * Take orders off one route that is locked, and close it when nothing is left to do.
 * Null when none of them is on it.
 *
 * They go from the copy last Sent as well. The phone's list is that copy minus the orders
 * that do not belong, so one left in it would show on two routes of the same driver, or be
 * back the moment it was restarted. The phone is then in step without a Resend, so when it
 * was in step before, `sentVersion` goes up with `version`.
 */
async function takeOffTx(
  tx: Tx,
  route: LockedRoute,
  orderIds: ReadonlySet<string>,
): Promise<TakenOff | null> {
  const { count } = await tx.routeStop.deleteMany({
    where: { routeId: route.id, consignmentId: { in: [...orderIds] } },
  });
  const copy = readSentStops(route.sentStops);
  const left = copy?.filter((s) => !orderIds.has(s.consignmentId));
  const goneFromCopy = copy && left ? copy.length - left.length : 0;
  if (count === 0 && goneFromCopy === 0) return null;

  if (count > 0) await renumberTx(tx, route.id);
  const inStep = route.sentVersion === route.version;
  await tx.route.update({
    where: { id: route.id },
    data: {
      ...(count > 0 ? { version: { increment: 1 } } : {}),
      ...(count > 0 && inStep ? { sentVersion: { increment: 1 } } : {}),
      ...(left && goneFromCopy > 0 ? { sentStops: left as unknown as Prisma.InputJsonArray } : {}),
    },
  });
  await closeIfFinishedTx(tx, [route.id]);

  return {
    routeId: route.id,
    driverId: route.driverId,
    routeNo: route.routeNo,
    sent: route.sentAt !== null,
    // A route sent before copies were kept shows its live stops.
    removed: route.sentAt === null ? 0 : copy ? goneFromCopy : count,
  };
}

/**
 * Take orders off every unfinished route, except the one they are being added to. The
 * caller has locked the orders; the routes are locked here.
 */
export async function takeOffRoutesTx(
  tx: Tx,
  orderIds: readonly string[],
  exceptRouteId?: string,
): Promise<TakenOff[]> {
  const holding = await findRoutesHolding(orderIds, tx);
  const routes = await lockRoutesTx(
    tx,
    holding.filter((id) => id !== exceptRouteId),
  );
  const ids = new Set(orderIds);
  const off: TakenOff[] = [];
  for (const route of routes) {
    // Closed while we waited for the lock.
    if (route.status !== 'ACTIVE') continue;
    const taken = await takeOffTx(tx, route, ids);
    if (taken) off.push(taken);
  }
  return off;
}

export interface NewRoute {
  driverId: string;
  start: { lat: number; lng: number; label?: string };
  end?: { lat: number; lng: number; label?: string };
  createdById: string;
  clientKey?: string;
  meetDeadlines: boolean;
  /** The road line and its totals, calculated for exactly these stops. */
  line: [number, number][];
  distanceM: number;
  durationS: number;
  /** Already in visiting order — index 0 is stop 1. */
  stops: { consignmentId: string; plannedLat: number; plannedLng: number }[];
}

/** Insert a route with its number, its stops and its line. The caller has locked the driver. */
export async function createRouteTx(tx: Tx, input: NewRoute): Promise<string> {
  const now = new Date();
  const routeDate = businessToday(now);
  const route = await tx.route.create({
    data: {
      driverId: input.driverId,
      routeNo: await nextRouteNo(input.driverId, routeDate, tx),
      routeDate,
      startLat: input.start.lat,
      startLng: input.start.lng,
      startLabel: input.start.label ?? null,
      endLat: input.end?.lat ?? null,
      endLng: input.end?.lng ?? null,
      endLabel: input.end?.label ?? null,
      sequenceSource: 'OPTIMISED',
      optimisedAt: now,
      meetDeadlines: input.meetDeadlines,
      version: 1,
      calculatedVersion: 1,
      calculatedAt: now,
      plannedLine: input.line,
      plannedDistanceM: input.distanceM,
      plannedDurationS: input.durationS,
      createdById: input.createdById,
      clientKey: input.clientKey ?? null,
      stops: { createMany: { data: input.stops.map((s, i) => ({ ...s, seq: i + 1 })) } },
    },
    select: { id: true },
  });
  return route.id;
}

/* ------------------------------------------------------------------ */
/* writes, each a transaction of its own                               */
/* ------------------------------------------------------------------ */

/**
 * Save a new route for orders this driver already has. The checks ran before the engine
 * call, which can take two minutes, so `judge` looks again at the driver and the orders
 * once they are locked, and throws to save nothing.
 *
 * Answers with the first route when another request with the same key got there first.
 */
export function createRoute(
  input: NewRoute,
  judge: (
    driver: { name: string; active: boolean; onShift: boolean } | null,
    orders: RouteOrder[],
  ) => void,
): Promise<string> {
  const ids = input.stops.map((s) => s.consignmentId);
  return prisma.$transaction(async (tx) => {
    const driver = await lockDriverTx(tx, input.driverId);
    if (input.clientKey) {
      const first = await findByClientKey(input.driverId, input.clientKey, tx);
      if (first) return first.id;
    }
    await lockOrdersTx(tx, ids);
    judge(driver, await findConsignmentsForRoute(ids, tx));

    // None of them is on a route of this driver now. What is left of them elsewhere is a
    // stop on another driver's plan, or one taken off with × that his phone still lists.
    await takeOffRoutesTx(tx, ids);
    return createRouteTx(tx, input);
  }, TX);
}

export interface SendResult {
  route: RouteRow;
  /** False when the phone already had exactly this: nothing was written. */
  sent: boolean;
  first: boolean;
}

/**
 * Send a plan to the driver's phone: stamp who sent it, when, and which version.
 * Null when the route is missing or no longer ACTIVE.
 *
 * The lock comes first, so a reorder racing this Send waits for it and what is stored is
 * exactly what was sent; and so a second press of Send finds that the first one did it.
 *
 * `sentStops` is the order the phone keeps until the next Send: the stops in seq
 * order with the pins the plan put them at. Later edits change the live stops only.
 *
 * `sentLine` is the road line that goes with that order — copied only when the saved
 * calculation belongs to exactly the version being sent, else cleared, so the phone
 * never draws a line through an order it was not given.
 */
export function markSent(routeId: string, userId: string): Promise<SendResult | null> {
  return prisma.$transaction(async (tx) => {
    const [locked] = await lockRoutesTx(tx, [routeId]);
    if (!locked || locked.status !== 'ACTIVE') return null;

    const route = await tx.route.findUniqueOrThrow({ where: { id: routeId }, select: routeSelect });
    const first = route.sentAt === null;
    if (!first && route.sentVersion === route.version) return { route, sent: false, first };

    const now = new Date();
    const { calculatedVersion, plannedLine } = route;
    const sentLine =
      calculatedVersion === route.version && Array.isArray(plannedLine) && plannedLine.length > 0
        ? (plannedLine as Prisma.InputJsonValue)
        : Prisma.DbNull;
    const sent = await tx.route.update({
      where: { id: routeId },
      data: {
        sentAt: now,
        firstSentAt: route.firstSentAt ?? now,
        sentById: userId,
        sentVersion: route.version,
        sentStops: route.stops.map((s) => ({
          consignmentId: s.consignmentId,
          lat: s.plannedLat,
          lng: s.plannedLng,
        })),
        sentLine,
      },
      select: routeSelect,
    });
    return { route: sent, sent: true, first };
  }, TX);
}

/**
 * Rewrite the visiting order. Returns the version the route has now, or null when someone
 * else changed it first.
 *
 * `version` is checked in the same statement that increments it, so two dispatchers
 * reordering at once cannot both win: the loser updates zero rows and gets a 409.
 *
 * With `meetDeadlines` this is a proposal of the optimiser that was applied, and the choice
 * is saved with it. `sameOrder` is one that moves nothing: the version stays, or the panel
 * would ask to send the driver an order he already has.
 */
export async function reorderStops(
  routeId: string,
  expectedVersion: number,
  orderedConsignmentIds: string[],
  applied: { meetDeadlines: boolean; sameOrder: boolean } | null = null,
): Promise<number | null> {
  const moves = !applied?.sameOrder;
  return prisma.$transaction(async (tx) => {
    const bumped = await tx.route.updateMany({
      where: { id: routeId, version: expectedVersion, status: 'ACTIVE' },
      data: {
        ...(moves ? { version: { increment: 1 } } : {}),
        ...(applied
          ? {
              sequenceSource: 'OPTIMISED',
              optimisedAt: new Date(),
              meetDeadlines: applied.meetDeadlines,
            }
          : { sequenceSource: 'MANUAL' }),
      },
    });
    if (bumped.count === 0) return null;
    if (!moves) return expectedVersion;

    await writeSequenceTx(tx, routeId, orderedConsignmentIds);
    return expectedVersion + 1;
  }, TX);
}

export interface RemovedStop {
  /**
   * The order, when it is a job his phone lists only now: until here its route kept it
   * from him, because that was not sent, or not with this stop.
   */
  newJob: {
    driverId: string;
    id: string;
    orderNo: string;
    clientReference: string | null;
  } | null;
}

/** Thrown inside the transaction purely to roll back the version bump. */
class StopNotOnRoute extends Error {}

/**
 * Take one stop off an ACTIVE plan and close the gap in the numbering.
 *
 * Same optimistic lock as `reorderStops`: the version is checked in the statement
 * that bumps it, so a stale screen gets 'stale' before anything else is looked at.
 * A stop that is not on the route throws to undo that bump.
 *
 * The sent copy keeps it: this is the operator's edit of the plan, and the phone follows
 * on Resend. Unlike `takeOffRoutesTx`, where the order itself has gone.
 */
export async function removeStop(
  routeId: string,
  consignmentId: string,
  expectedVersion: number,
): Promise<RemovedStop | 'stale' | 'not-found'> {
  try {
    return await prisma.$transaction(async (tx) => {
      const bumped = await tx.route.updateMany({
        where: { id: routeId, version: expectedVersion, status: 'ACTIVE' },
        data: { version: { increment: 1 } },
      });
      if (bumped.count === 0) return 'stale' as const;

      const removed = await tx.routeStop.deleteMany({ where: { routeId, consignmentId } });
      if (removed.count === 0) throw new StopNotOnRoute();

      await renumberTx(tx, routeId);
      await closeIfFinishedTx(tx, [routeId]);

      const [route] = await lockRoutesTx(tx, [routeId]);
      const { driverId, ...order } = await tx.consignment.findUniqueOrThrow({
        where: { id: consignmentId },
        select: { id: true, orderNo: true, clientReference: true, status: true, driverId: true },
      });
      const isNew =
        driverId === route!.driverId && !isOnPhone(order, shareOf(route!, [consignmentId]));
      return { newJob: isNew ? { driverId, ...order } : null };
    }, TX);
  } catch (err) {
    if (err instanceof StopNotOnRoute) return 'not-found';
    throw err;
  }
}

/**
 * Store a road calculation: the line, its totals, and the version they belong to.
 *
 * Guarded on the version it was calculated for, so a calculation that finishes
 * after someone reordered the stops is thrown away instead of stamping a line
 * through the old order onto the new one. Returns the rows written (0 or 1).
 */
export async function saveCalculation(
  routeId: string,
  version: number,
  line: [number, number][],
  distanceM: number | null,
  durationS: number | null,
): Promise<number> {
  const res = await prisma.route.updateMany({
    where: { id: routeId, version, status: 'ACTIVE' },
    data: {
      plannedLine: line,
      plannedDistanceM: distanceM,
      plannedDurationS: durationS,
      calculatedVersion: version,
      calculatedAt: new Date(),
    },
  });
  return res.count;
}

/**
 * Bring the routes these orders are on up to date with what became of them: a stop goes
 * when its order is no longer this driver's, or was Failed or Cancelled, and a route with
 * nothing left to do closes. An order still with the same driver keeps its place,
 * delivered ones included.
 *
 * Every stop is looked at, not only those of these orders. This runs after the change of an
 * order has committed, so a restart in between leaves a stop behind that nobody asks about
 * again, and the route could never finish.
 *
 * One transaction per route, each decided under its lock, so that one failing (its own
 * transaction rolled back) does not strand the rest.
 */
export async function dropStopsForOrders(orderIds: string[]): Promise<void> {
  for (const routeId of await findRoutesHolding(orderIds)) {
    try {
      await prisma.$transaction(async (tx) => {
        const [route] = await lockRoutesTx(tx, [routeId]);
        if (!route || route.status !== 'ACTIVE') return;

        const planned = await tx.routeStop.findMany({
          where: { routeId },
          select: { consignmentId: true },
        });
        const held = new Set(
          [...planned, ...(readSentStops(route.sentStops) ?? [])].map((s) => s.consignmentId),
        );
        const orders = await tx.consignment.findMany({
          where: { id: { in: [...held] } },
          select: { id: true, driverId: true, status: true },
        });
        for (const o of orders) if (belongsOnRoute(o, route.driverId)) held.delete(o.id);
        if (held.size > 0) await takeOffTx(tx, route, held);
        await closeIfFinishedTx(tx, [routeId]);
      }, TX);
    } catch (err) {
      console.warn(`[routes] Could not update route ${routeId}:`, err);
    }
  }
}

/**
 * Move an order's stop to where the order is delivered now. A stop keeps the pin it was
 * planned at, so without this a corrected address would be driven to at the old one for
 * ever. The version goes up: the line is of the old address, and the phone was sent it.
 */
export async function moveStopPin(orderId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const stops = await tx.routeStop.findMany({
      where: { consignmentId: orderId, route: { status: 'ACTIVE' } },
      select: { routeId: true },
    });
    const routes = await lockRoutesTx(
      tx,
      stops.map((s) => s.routeId),
    );
    if (routes.length === 0) return;

    const order = await tx.consignment.findUnique({
      where: { id: orderId },
      select: { receiverLat: true, receiverLng: true },
    });
    const { receiverLat: lat, receiverLng: lng } = order ?? {};
    // A pin that was taken away leaves the stop where it was planned.
    if (lat == null || lng == null || !plottable(lat, lng)) return;

    for (const route of routes) {
      if (route.status !== 'ACTIVE') continue;
      const { count } = await tx.routeStop.updateMany({
        where: {
          routeId: route.id,
          consignmentId: orderId,
          OR: [{ plannedLat: { not: lat } }, { plannedLng: { not: lng } }],
        },
        data: { plannedLat: lat, plannedLng: lng },
      });
      if (count > 0) {
        await tx.route.update({ where: { id: route.id }, data: { version: { increment: 1 } } });
      }
    }
  }, TX);
}
