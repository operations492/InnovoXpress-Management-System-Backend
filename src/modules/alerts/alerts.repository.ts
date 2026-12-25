/*
 * Operator alerts — every query. The sweep runs inside one transaction holding
 * a transaction-scoped advisory lock: session locks do not survive the pooler,
 * and a transaction lock releases itself however the sweep ends.
 *
 * The snapshot reads consignments, consignment_notes (only to skip orders with
 * a standing customer cancellation), drivers, driver_positions, tracking_events
 * and routes with their stops; it writes only alerts, alert_events and
 * alert_engine_state.
 */
import { Prisma, type ConsignmentStatus } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { OPEN_STATUSES } from '../../constants/statusFlow.js';
import { STARTED_STATUSES, type AlertFacts, type AlertSeverity, type WantedAlert } from './alerts.rules.js';
import type { OrderMessageDto, ProofRow } from './alerts.updates.js';
import type { AutoResolution, DismissedRow, OpenAlertRow, OpenStatus } from './alerts.evaluate.js';

type Db = Prisma.TransactionClient;

export type EventKind =
  | 'OPENED'
  | 'ESCALATED'
  | 'CLAIMED'
  | 'SNOOZED'
  | 'REOPENED'
  | 'DISMISSED'
  | 'RESOLVED';

const LOCK_KEY = 'alerts:checker';

/** Run `fn` under the checker lock. Returns null when another sweep holds it. */
export async function withSweepLock<T>(fn: (db: Db) => Promise<T>): Promise<T | null> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${LOCK_KEY})) AS locked`;
      if (!rows[0]?.locked) return null;
      return fn(tx);
    },
    { maxWait: 5_000, timeout: 20_000 },
  );
}

// ---------------------------------------------------------------------------
// Snapshot (read-only)
// ---------------------------------------------------------------------------

/**
 * A customer cancellation that stands (not withdrawn, not retracted) in the
 * order's Ops Log. Such an order is out of the sweep's world: it drops from
 * the candidate sets below, so its open alerts auto-resolve on the next sweep,
 * and it comes back on its own once the cancellation is reinstated.
 */
const NO_STANDING_CANCELLATION = {
  opsNotes: { none: { kind: 'CANCELLATION', withdrawnAt: null, retractedAt: null } },
} satisfies Prisma.ConsignmentWhereInput;

/**
 * Orders a rule could care about: started, or still open with pickup opening
 * within the lead (however old), and not cancelled by the customer in the Ops
 * Log. Most urgent first, always in the same order.
 */
export function loadOrderCandidates(db: Db, soon: Date) {
  return db.consignment.findMany({
    where: {
      status: { in: OPEN_STATUSES },
      OR: [{ pickupAfter: { lte: soon } }, { status: { in: [...STARTED_STATUSES] } }],
      ...NO_STANDING_CANCELLATION,
    },
    select: {
      id: true,
      status: true,
      driverId: true,
      pickupAfter: true,
      pickupBefore: true,
      deliverBefore: true,
      senderLat: true,
      senderLng: true,
      receiverLat: true,
      receiverLng: true,
    },
    orderBy: [{ deliverBefore: 'asc' }, { id: 'asc' }],
  });
}

/** Shift, and server receive time of the live position row, of each driver. */
export function loadDriverStates(db: Db, driverIds: string[]) {
  if (driverIds.length === 0) return Promise.resolve([]);
  return db.driver.findMany({
    where: { id: { in: driverIds } },
    select: {
      id: true,
      onShift: true,
      shiftStartedAt: true,
      shiftEndedAt: true,
      position: { select: { updatedAt: true } },
    },
  });
}

/**
 * When each of these orders, all standing at a stop now, got there: its latest
 * event with the status it is in. Steps dispatch set by hand count, as they do
 * for billed waiting.
 */
export async function loadArrivals(db: Db, orders: { id: string; status: ConsignmentStatus }[]) {
  if (orders.length === 0) return new Map<string, Date | null>();
  const rows = await db.trackingEvent.groupBy({
    by: ['consignmentId', 'toStatus'],
    where: { consignmentId: { in: orders.map((o) => o.id) }, toStatus: { in: ['AT_PICKUP', 'AT_DELIVERY'] } },
    _max: { recordedAt: true },
  });
  const at = new Map(rows.map((r) => [`${r.consignmentId}:${r.toStatus}`, r._max.recordedAt]));
  return new Map(orders.map((o) => [o.id, at.get(`${o.id}:${o.status}`) ?? null]));
}

/** The start of the unfinished route each of these orders is on, for those that are on one. */
export async function loadRouteStarts(db: Db, consignmentIds: string[]) {
  if (consignmentIds.length === 0) return new Map<string, { lat: number; lng: number }>();
  const stops = await db.routeStop.findMany({
    where: { consignmentId: { in: consignmentIds }, route: { status: 'ACTIVE' } },
    select: { consignmentId: true, route: { select: { startLat: true, startLng: true } } },
    // Should an order ever be on two, every sweep must pick the same one.
    orderBy: { id: 'asc' },
  });
  return new Map(stops.map((s) => [s.consignmentId, { lat: s.route.startLat, lng: s.route.startLng }]));
}

/** Latest tap per driver on the given orders: when they tapped, for one the phone sent later. */
export async function loadLastTaps(db: Db, consignmentIds: string[]) {
  if (consignmentIds.length === 0) return [];
  const rows = await db.trackingEvent.groupBy({
    by: ['driverId'],
    // A step dispatch set by hand carries the driver, but it is not their tap.
    where: { consignmentId: { in: consignmentIds }, driverId: { not: null }, isOverride: false },
    _max: { recordedAt: true },
  });
  return rows.map((r) => ({ driverId: r.driverId as string, at: r._max.recordedAt }));
}

export async function loadOpenAlerts(db: Db): Promise<OpenAlertRow[]> {
  const rows = await db.alert.findMany({
    where: { status: { not: 'RESOLVED' } },
    select: {
      id: true,
      rule: true,
      severity: true,
      status: true,
      dedupKey: true,
      consignmentId: true,
      notifiedAt: true,
      claimedAt: true,
      snoozedUntil: true,
      facts: true,
    },
  });
  return rows.map((r) => ({
    ...r,
    severity: r.severity as AlertSeverity,
    status: r.status as OpenStatus,
  }));
}

export async function loadDismissed(db: Db, keys: string[]): Promise<DismissedRow[]> {
  if (keys.length === 0) return [];
  const rows = await db.alert.findMany({
    where: { status: 'RESOLVED', resolution: 'DISMISSED', dedupKey: { in: keys } },
    select: { dedupKey: true, severity: true },
  });
  return rows.map((r) => ({ dedupKey: r.dedupKey, severity: r.severity as AlertSeverity }));
}

/** When each of these situations was last dismissed, for those that ever were. */
export async function loadLastDismissals(db: Db, keys: string[]) {
  const last = new Map<string, Date>();
  if (keys.length === 0) return last;
  const rows = await db.alert.groupBy({
    by: ['dedupKey'],
    where: { status: 'RESOLVED', resolution: 'DISMISSED', dedupKey: { in: keys } },
    _max: { resolvedAt: true },
  });
  for (const r of rows) if (r._max.resolvedAt) last.set(r.dedupKey, r._max.resolvedAt);
  return last;
}

export function loadMilestones(db: Db, consignmentIds: string[]) {
  if (consignmentIds.length === 0) return Promise.resolve([]);
  return db.consignment.findMany({
    where: { id: { in: consignmentIds } },
    select: { id: true, pickedUpAt: true, deliveredAt: true, pickupBefore: true, deliverBefore: true },
  });
}

// ---------------------------------------------------------------------------
// Sweep writes
// ---------------------------------------------------------------------------

export interface ApplyInput {
  create: WantedAlert[];
  escalate: { id: string; severity: AlertSeverity }[];
  wake: string[];
  refresh: { id: string; facts: AlertFacts; severity?: AlertSeverity }[];
  resolve: { id: string; resolution: AutoResolution; lateMinutes: number | null }[];
}

/**
 * Write the difference. Everything but `refresh` goes in groups: hundreds of
 * orders can become due in the same minute (one spreadsheet, one pickup time),
 * and one trip per alert would run past the transaction's time limit. The next
 * sweep would find the same work and fail the same way, for every alert there is.
 */
export async function applySweep(db: Db, plan: ApplyInput, consignmentOf: Map<string, string | null>, now: Date) {
  const about = (ids: string[]) => ids.map((id) => ({ id, consignmentId: consignmentOf.get(id) ?? null }));

  if (plan.create.length > 0) {
    const created = await db.alert.createManyAndReturn({
      data: plan.create.map((w) => ({
        rule: w.rule,
        severity: w.severity,
        status: 'OPEN',
        consignmentId: w.consignmentId,
        driverId: w.driverId,
        dedupKey: w.dedupKey,
        facts: w.facts as Prisma.InputJsonValue,
        openedAt: now,
        notifiedAt: now,
      })),
      select: { id: true, consignmentId: true },
    });
    await addEvents(db, created, 'OPENED', now);
  }

  for (const severity of new Set(plan.escalate.map((e) => e.severity))) {
    const ids = plan.escalate.filter((e) => e.severity === severity).map((e) => e.id);
    const raised = { severity, notifiedAt: now };
    // Rising severity wakes a snoozed alert; a claim stands. The two statements never
    // write the same row, so each alert still sends one signal.
    await db.alert.updateMany({
      where: { id: { in: ids }, status: 'SNOOZED' },
      data: { ...raised, status: 'OPEN', snoozedUntil: null },
    });
    await db.alert.updateMany({ where: { id: { in: ids }, severity: { not: severity } }, data: raised });
    await addEvents(db, about(ids), 'ESCALATED', now);
  }

  if (plan.wake.length > 0) {
    await db.alert.updateMany({
      where: { id: { in: plan.wake } },
      // A claim was about the load before this one (a snooze has let go of its own).
      data: { status: 'OPEN', snoozedUntil: null, claimedById: null, claimedAt: null, notifiedAt: now },
    });
    await addEvents(db, about(plan.wake), 'REOPENED', now);
  }

  // One by one: each has its own facts, and only the few per-driver alerts have any.
  for (const r of plan.refresh) {
    await db.alert.update({
      where: { id: r.id },
      data: { facts: r.facts as Prisma.InputJsonValue, severity: r.severity },
    });
  }

  if (plan.resolve.length > 0) {
    const ids = plan.resolve.map((r) => r.id);
    // Raw, because each late alert keeps its own minutes; so `updatedAt` is set here too.
    // As text: a timestamp column keeps the UTC reading, whatever zone the session is in.
    const at = now.toISOString();
    // One an operator dismissed since it was read keeps their name and reason.
    const closed = await db.$queryRaw<{ id: string }[]>`
      UPDATE public.alerts AS a
      SET "status" = 'RESOLVED', "resolution" = v.resolution, "lateMinutes" = v.late,
          "resolvedAt" = ${at}::timestamp, "updatedAt" = ${at}::timestamp, "snoozedUntil" = NULL
      FROM unnest(
        ${ids}::text[],
        ${plan.resolve.map((r) => r.resolution)}::text[],
        ${plan.resolve.map((r) => r.lateMinutes)}::int[]
      ) AS v(id, resolution, late)
      WHERE a.id = v.id AND a."status" <> 'RESOLVED'
      RETURNING a.id`;
    await addEvents(db, about(closed.map((c) => c.id)), 'RESOLVED', now);
  }
}

/** The sweep's own events: nobody's name on them. */
async function addEvents(db: Db, alerts: { id: string; consignmentId: string | null }[], kind: EventKind, at: Date) {
  await db.alertEvent.createMany({
    data: alerts.map((a) => ({ alertId: a.id, consignmentId: a.consignmentId, kind, at })),
  });
}

/** Pass the sweep's transaction, or nothing to write on a fresh connection (the failure path). */
export async function writeHeartbeat(db: Db | null, now: Date, error: string | null) {
  await (db ?? prisma).alertEngineState.upsert({
    where: { id: 1 },
    create: { id: 1, lastRunAt: error ? null : now, lastError: error },
    update: error ? { lastError: error } : { lastRunAt: now, lastError: null },
  });
}

async function addEvent(
  db: Db,
  alertId: string,
  consignmentId: string | null,
  kind: EventKind,
  at: Date,
  actor: Actor,
  note?: string,
) {
  await db.alertEvent.create({
    data: {
      alertId,
      consignmentId,
      kind,
      at,
      actorUserId: actor.id,
      actorName: actor.name,
      note: note ?? null,
    },
  });
}

// ---------------------------------------------------------------------------
// Reads for the console
// ---------------------------------------------------------------------------

const alertSelect = {
  id: true,
  rule: true,
  severity: true,
  status: true,
  consignmentId: true,
  driverId: true,
  facts: true,
  openedAt: true,
  notifiedAt: true,
  claimedById: true,
  claimedAt: true,
  snoozedUntil: true,
  resolvedAt: true,
  resolution: true,
  resolvedById: true,
  resolutionNote: true,
  lateMinutes: true,
} satisfies Prisma.AlertSelect;

export type AlertRow = Prisma.AlertGetPayload<{ select: typeof alertSelect }>;

const OPEN_LIMIT = 500;
/** What Warnings may always fill: one that just opened must show however many orders are late. */
const WARNING_ROOM = 200;

/** The open alerts, Critical first, each kind newest first. Past the limit only Warnings make way. */
export async function listOpen(): Promise<AlertRow[]> {
  const newest = (severity: AlertSeverity, take: number) =>
    prisma.alert.findMany({
      where: { status: { not: 'RESOLVED' }, severity },
      select: alertSelect,
      orderBy: { notifiedAt: 'desc' },
      take,
    });
  const critical = await newest('CRITICAL', OPEN_LIMIT);
  return [...critical, ...(await newest('WARNING', Math.max(WARNING_ROOM, OPEN_LIMIT - critical.length)))];
}

export function listResolvedSince(since: Date): Promise<AlertRow[]> {
  return prisma.alert.findMany({
    where: { status: 'RESOLVED', resolvedAt: { gte: since } },
    select: alertSelect,
    orderBy: [{ resolvedAt: 'desc' }],
    take: 200,
  });
}

export function findAlert(id: string): Promise<AlertRow | null> {
  return prisma.alert.findUnique({ where: { id }, select: alertSelect });
}

export function engineState() {
  return prisma.alertEngineState.findUnique({ where: { id: 1 }, select: { lastRunAt: true, lastError: true } });
}

export function ordersByIds(ids: string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return prisma.consignment.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      orderNo: true,
      status: true,
      driverId: true,
      pickupAfter: true,
      pickupBefore: true,
      deliverBefore: true,
      client: { select: { name: true } },
    },
  });
}

export function driversByIds(ids: string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return prisma.driver.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, mobile: true } });
}

/** The app login behind each driver — Chat needs a user id, not a driver id. */
export function loginsForDrivers(driverIds: string[]) {
  if (driverIds.length === 0) return Promise.resolve([]);
  return prisma.user.findMany({
    where: { driverId: { in: driverIds }, active: true },
    select: { id: true, driverId: true },
  });
}

export function usersByIds(ids: string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
}

export function eventsForConsignment(consignmentId: string) {
  return prisma.alertEvent.findMany({
    where: { consignmentId },
    orderBy: [{ at: 'desc' }],
    take: 200,
    select: {
      id: true,
      kind: true,
      at: true,
      actorName: true,
      note: true,
      alert: { select: { rule: true, severity: true, lateMinutes: true, resolution: true } },
    },
  });
}

/** The day's proofs, oldest first. Current ones only: an archived proof is no longer a completion. */
export async function proofsSince(since: Date): Promise<ProofRow[]> {
  const rows = await prisma.proofOfDelivery.findMany({
    where: { capturedAt: { gte: since }, supersededAt: null },
    select: {
      id: true,
      leg: true,
      batchId: true,
      capturedAt: true,
      capturedByDriver: { select: { id: true, name: true } },
      consignment: { select: { id: true, orderNo: true, client: { select: { name: true } } } },
    },
    orderBy: [{ capturedAt: 'asc' }, { id: 'asc' }],
  });
  return rows.map((r) => ({
    id: r.id,
    leg: r.leg,
    batchId: r.batchId,
    capturedAt: r.capturedAt,
    driver: r.capturedByDriver,
    order: { id: r.consignment.id, orderNo: r.consignment.orderNo, clientName: r.consignment.client.name },
  }));
}

/**
 * The order chats a driver wrote in since then and no operator has read, newest first.
 * What counts as unread is the rule of the order list's badge (`unreadForOperators` in
 * chat.order.repository.ts): the two must say the same number, so older messages count too.
 *
 * `lastMessageAt` of a chat moves with every message, so it rules out the chats of earlier
 * days cheaply. That message may be an operator's, hence the HAVING.
 */
export function unreadChatsSince(since: Date) {
  return prisma.$queryRaw<(Omit<OrderMessageDto, 'lastMessageAt'> & { lastMessageAt: Date })[]>`
    SELECT c.id AS "consignmentId", c."orderNo", c."clientReference",
           (array_agg(COALESCE(d.name, u.name) ORDER BY m."createdAt" DESC))[1] AS "driverName",
           count(*)::int AS unread, max(m."createdAt") AS "lastMessageAt"
    FROM chat_conversations conv
    JOIN consignments c  ON c.id = conv."consignmentId"
    JOIN chat_messages m ON m."conversationId" = conv.id
    JOIN users u         ON u.id = m."senderId" AND u.role = 'driver'
    LEFT JOIN drivers d  ON d.id = u."driverId"
    WHERE conv."lastMessageAt" >= ${since}::timestamp(3)
      AND m.type = 'TEXT' AND m."deletedAt" IS NULL
      AND m."createdAt" > COALESCE(conv."opsLastReadAt", '-infinity'::timestamp)
    GROUP BY c.id
    HAVING max(m."createdAt") >= ${since}::timestamp(3)
    ORDER BY max(m."createdAt") DESC, c.id
  `;
}

// ---------------------------------------------------------------------------
// Operator actions. Each is a guarded single-row update plus one event, in a
// transaction so the alert and its history never disagree.
// ---------------------------------------------------------------------------

export interface Actor {
  id: string;
  name: string | null;
}

/** I'm on it. First claimant wins; returns false when the guard did not match. */
export function claim(id: string, actor: Actor, now: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const res = await tx.alert.updateMany({
      where: { id, status: { in: ['OPEN', 'SNOOZED'] }, claimedById: null },
      data: { status: 'CLAIMED', claimedById: actor.id, claimedAt: now, snoozedUntil: null },
    });
    if (res.count === 0) return false;
    const a = await tx.alert.findUnique({ where: { id }, select: { consignmentId: true } });
    await addEvent(tx, id, a?.consignmentId ?? null, 'CLAIMED', now, actor);
    return true;
  });
}

/** Snooze: hidden until `until`; a snooze lets go of any claim, so it returns to everyone. */
export function snooze(id: string, until: Date, actor: Actor, now: Date, note: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const res = await tx.alert.updateMany({
      where: { id, status: { not: 'RESOLVED' } },
      data: { status: 'SNOOZED', snoozedUntil: until, claimedById: null, claimedAt: null },
    });
    if (res.count === 0) return false;
    const a = await tx.alert.findUnique({ where: { id }, select: { consignmentId: true } });
    await addEvent(tx, id, a?.consignmentId ?? null, 'SNOOZED', now, actor, note);
    return true;
  });
}

/** Dismiss with a reason: resolved without the problem being fixed. */
export function dismiss(id: string, reason: string, actor: Actor, now: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const res = await tx.alert.updateMany({
      where: { id, status: { not: 'RESOLVED' } },
      data: {
        status: 'RESOLVED',
        resolution: 'DISMISSED',
        resolvedAt: now,
        resolvedById: actor.id,
        resolutionNote: reason,
        snoozedUntil: null,
      },
    });
    if (res.count === 0) return false;
    const a = await tx.alert.findUnique({ where: { id }, select: { consignmentId: true } });
    await addEvent(tx, id, a?.consignmentId ?? null, 'DISMISSED', now, actor, reason);
    return true;
  });
}
