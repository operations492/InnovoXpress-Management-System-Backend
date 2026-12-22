import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';

/** All Prisma access for planned routes. */

/** What a stop shows about its order — the console's stops; the phone's snapshot extends it. */
const stopConsignmentSelect = {
  id: true,
  orderNo: true,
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
  clientReference: true,
  senderName: true,
  senderLine1: true,
  senderCity: true,
  senderLat: true,
  senderLng: true,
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
  startLat: true,
  startLng: true,
  startLabel: true,
  endLat: true,
  endLng: true,
  endLabel: true,
  sequenceSource: true,
  optimisedAt: true,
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
  sentStops: true,
  sentLine: true,
  driver: { select: { id: true, name: true, code: true, mapColorIndex: true } },
  stops: { select: stopSelect, orderBy: { seq: 'asc' } },
} satisfies Prisma.RouteSelect;

export type RouteRow = Prisma.RouteGetPayload<{ select: typeof routeSelect }>;
export type RouteStopRow = RouteRow['stops'][number];

export function findActiveByDriver(driverId: string) {
  return prisma.route.findFirst({
    where: { driverId, status: 'ACTIVE' },
    select: routeSelect,
  });
}

/**
 * What the driver app reads: the driver's active plan, but only once an operator has
 * Sent it. An unsent plan is still the dispatcher's working document.
 */
export function findSentActiveRouteForDriver(driverId: string) {
  return prisma.route.findFirst({
    where: { driverId, status: 'ACTIVE', sentAt: { not: null } },
    select: routeSelect,
  });
}

export function findById(routeId: string) {
  return prisma.route.findUnique({ where: { id: routeId }, select: routeSelect });
}

/**
 * Send a plan to the driver's phone: stamp who sent it, when, and which version.
 * Null when the route is missing or no longer ACTIVE.
 *
 * The guarded UPDATE comes first because it both checks ACTIVE and takes the row
 * lock, so a reorder racing this Send waits for it — the version and stops read
 * next are exactly what was sent.
 *
 * `sentStops` is the order the phone keeps until the next Send: the stops in seq
 * order with the pins the plan put them at. Later edits change the live stops only.
 *
 * `sentLine` is the road line that goes with that order — copied only when the saved
 * calculation belongs to exactly the version being sent, else cleared, so the phone
 * never draws a line through an order it was not given.
 */
export async function markSent(routeId: string, userId: string) {
  return prisma.$transaction(async (tx) => {
    const marked = await tx.route.updateMany({
      where: { id: routeId, status: 'ACTIVE' },
      data: { sentAt: new Date(), sentById: userId },
    });
    if (marked.count === 0) return null;

    const { version, calculatedVersion, plannedLine } = await tx.route.findUniqueOrThrow({
      where: { id: routeId },
      select: { version: true, calculatedVersion: true, plannedLine: true },
    });
    const stops = await tx.routeStop.findMany({
      where: { routeId },
      orderBy: { seq: 'asc' },
      select: { consignmentId: true, plannedLat: true, plannedLng: true },
    });
    const sentLine =
      calculatedVersion === version && Array.isArray(plannedLine) && plannedLine.length > 0
        ? (plannedLine as Prisma.InputJsonValue)
        : Prisma.DbNull;
    return tx.route.update({
      where: { id: routeId },
      data: {
        sentVersion: version,
        sentStops: stops.map((s) => ({
          consignmentId: s.consignmentId,
          lat: s.plannedLat,
          lng: s.plannedLng,
        })),
        sentLine,
      },
      select: routeSelect,
    });
  });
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
export function findByClientKey(driverId: string, clientKey: string) {
  return prisma.route.findFirst({
    where: { driverId, clientKey },
    select: routeSelect,
  });
}

/** The orders being routed, with everything needed to validate and plan them. */
export function findConsignmentsForRoute(ids: string[]) {
  return prisma.consignment.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      orderNo: true,
      status: true,
      driverId: true,
      receiverLat: true,
      receiverLng: true,
      senderLat: true,
      senderLng: true,
      senderLine1: true,
      // Route Optimization weighs each stop's deadline when it picks the order.
      deliverBefore: true,
    },
  });
}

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

export interface CreateRouteInput {
  driverId: string;
  start: { lat: number; lng: number; label?: string };
  end?: { lat: number; lng: number; label?: string };
  createdById: string;
  clientKey?: string;
  plannedDistanceM: number | null;
  plannedDurationS: number | null;
  /** Already in visiting order — index 0 is stop 1. */
  stops: { consignmentId: string; plannedLat: number; plannedLng: number }[];
}

/**
 * Save a plan, retiring whatever the driver had before.
 *
 * One transaction, because the partial unique index allows exactly one ACTIVE route
 * per driver: the old one must be superseded and the new one inserted together, or
 * the insert collides with a row that has not moved yet.
 */
export async function createRoute(input: CreateRouteInput) {
  return prisma.$transaction(async (tx) => {
    await tx.route.updateMany({
      where: { driverId: input.driverId, status: 'ACTIVE' },
      data: { status: 'SUPERSEDED' },
    });

    const route = await tx.route.create({
      data: {
        driverId: input.driverId,
        startLat: input.start.lat,
        startLng: input.start.lng,
        startLabel: input.start.label ?? null,
        endLat: input.end?.lat ?? null,
        endLng: input.end?.lng ?? null,
        endLabel: input.end?.label ?? null,
        sequenceSource: 'OPTIMISED',
        optimisedAt: new Date(),
        plannedDistanceM: input.plannedDistanceM,
        plannedDurationS: input.plannedDurationS,
        createdById: input.createdById,
        clientKey: input.clientKey ?? null,
        stops: {
          create: input.stops.map((s, i) => ({
            consignmentId: s.consignmentId,
            seq: i + 1,
            plannedLat: s.plannedLat,
            plannedLng: s.plannedLng,
          })),
        },
      },
      select: { id: true },
    });

    return route.id;
  });
}

/**
 * Rewrite the visiting order.
 *
 * Every row is updated inside one transaction, which only works because the
 * (routeId, seq) constraint is DEFERRABLE — moving stop 7 to position 3 shifts four
 * other rows, and an immediately-checked constraint would reject the first write
 * against a row that has not moved yet.
 *
 * `version` is checked in the same statement that increments it, so two dispatchers
 * reordering at once cannot both win: the loser updates zero rows and gets a 409.
 */
export async function reorderStops(
  routeId: string,
  expectedVersion: number,
  orderedConsignmentIds: string[],
  manual: boolean,
) {
  return prisma.$transaction(async (tx) => {
    const bumped = await tx.route.updateMany({
      where: { id: routeId, version: expectedVersion, status: 'ACTIVE' },
      data: {
        version: { increment: 1 },
        sequenceSource: manual ? 'MANUAL' : 'OPTIMISED',
        ...(manual ? {} : { optimisedAt: new Date() }),
      },
    });
    if (bumped.count === 0) return false;

    for (let i = 0; i < orderedConsignmentIds.length; i += 1) {
      await tx.routeStop.updateMany({
        where: { routeId, consignmentId: orderedConsignmentIds[i] },
        data: { seq: i + 1 },
      });
    }
    return true;
  });
}

export type RemoveStopOutcome = 'ok' | 'stale' | 'not-found';

/** Thrown inside the transaction purely to roll back the version bump. */
class StopNotOnRoute extends Error {}

/**
 * Take one stop off an ACTIVE plan and close the gap in the numbering.
 *
 * Same optimistic lock as `reorderStops`: the version is checked in the statement
 * that bumps it, so a stale screen gets 'stale' before anything else is looked at.
 * A stop that is not on the route throws to undo that bump. Renumbering 1..n in one
 * transaction relies on the DEFERRABLE (routeId, seq) constraint, as reorder does.
 */
export async function removeStop(
  routeId: string,
  consignmentId: string,
  expectedVersion: number,
): Promise<RemoveStopOutcome> {
  try {
    return await prisma.$transaction(async (tx) => {
      const bumped = await tx.route.updateMany({
        where: { id: routeId, version: expectedVersion, status: 'ACTIVE' },
        data: { version: { increment: 1 } },
      });
      if (bumped.count === 0) return 'stale' as const;

      const removed = await tx.routeStop.deleteMany({ where: { routeId, consignmentId } });
      if (removed.count === 0) throw new StopNotOnRoute();

      const remaining = await tx.routeStop.findMany({
        where: { routeId },
        orderBy: { seq: 'asc' },
        select: { consignmentId: true, seq: true },
      });
      for (let i = 0; i < remaining.length; i += 1) {
        if (remaining[i].seq === i + 1) continue;
        await tx.routeStop.updateMany({
          where: { routeId, consignmentId: remaining[i].consignmentId },
          data: { seq: i + 1 },
        });
      }
      return 'ok' as const;
    });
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

/** Thrown inside a drop transaction purely to roll back its version bump. */
class NothingToDrop extends Error {}

/**
 * Take orders off the ACTIVE plans they no longer belong to — called after an
 * unassign or a re-assign. A stop goes only when its order's current driver is not
 * the route's driver; an order still with the same driver keeps its place.
 *
 * One transaction per route: bump the version (which takes the row lock and checks
 * ACTIVE), re-check which stops still qualify under that lock, delete them, close
 * the numbering 1..n as `removeStop` does, and retire the plan if nothing is left
 * on it. Returns the ids of the routes that changed.
 */
export async function dropStopsForOrders(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];

  const candidates = await prisma.routeStop.findMany({
    where: { consignmentId: { in: ids }, route: { status: 'ACTIVE' } },
    select: {
      routeId: true,
      consignmentId: true,
      route: { select: { driverId: true } },
      consignment: { select: { driverId: true } },
    },
  });

  const byRoute = new Map<string, string[]>();
  for (const s of candidates) {
    // Unassigned (null) never equals the route's driver, so it is dropped too.
    if (s.consignment.driverId === s.route.driverId) continue;
    const list = byRoute.get(s.routeId);
    if (list) list.push(s.consignmentId);
    else byRoute.set(s.routeId, [s.consignmentId]);
  }

  const affected: string[] = [];
  for (const [routeId, consignmentIds] of byRoute) {
    try {
      const changed = await prisma.$transaction(async (tx) => {
        const bumped = await tx.route.updateMany({
          where: { id: routeId, status: 'ACTIVE' },
          data: { version: { increment: 1 } },
        });
        if (bumped.count === 0) return false;

        const { driverId } = await tx.route.findUniqueOrThrow({
          where: { id: routeId },
          select: { driverId: true },
        });
        const still = await tx.routeStop.findMany({
          where: { routeId, consignmentId: { in: consignmentIds } },
          select: { consignmentId: true, consignment: { select: { driverId: true } } },
        });
        const drop = still
          .filter((s) => s.consignment.driverId !== driverId)
          .map((s) => s.consignmentId);
        if (drop.length === 0) throw new NothingToDrop();

        await tx.routeStop.deleteMany({ where: { routeId, consignmentId: { in: drop } } });

        const remaining = await tx.routeStop.findMany({
          where: { routeId },
          orderBy: { seq: 'asc' },
          select: { consignmentId: true, seq: true },
        });
        for (let i = 0; i < remaining.length; i += 1) {
          if (remaining[i].seq === i + 1) continue;
          await tx.routeStop.updateMany({
            where: { routeId, consignmentId: remaining[i].consignmentId },
            data: { seq: i + 1 },
          });
        }

        // An empty plan is no plan: retire it as clearing a route does.
        if (remaining.length === 0) {
          await tx.route.update({ where: { id: routeId }, data: { status: 'SUPERSEDED' } });
        }
        return true;
      });
      if (changed) affected.push(routeId);
    } catch (err) {
      if (err instanceof NothingToDrop) continue;
      // One route failing (its own transaction rolled back) must not strand the rest.
      console.warn(`[routes] Could not drop stops from route ${routeId}:`, err);
      continue;
    }
  }
  return affected;
}

export function closeActiveForDriver(driverId: string) {
  return prisma.route.updateMany({
    where: { driverId, status: 'ACTIVE' },
    data: { status: 'SUPERSEDED' },
  });
}
