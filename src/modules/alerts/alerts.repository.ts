/*
 * Operator alerts — every query. The sweep runs inside one transaction holding
 * a transaction-scoped advisory lock: session locks do not survive the pooler,
 * and a transaction lock releases itself however the sweep ends.
 *
 * The snapshot reads consignments, consignment_notes (only to skip orders with
 * a standing customer cancellation), driver_positions and tracking_events; it
 * writes only alerts, alert_events and alert_engine_state.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { STARTED_STATUSES, type AlertFacts, type AlertSeverity, type WantedAlert } from './alerts.rules.js';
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
 * Orders a rule could care about: not delivered, pickup opening within the
 * lead (however old), and not cancelled by the customer in the Ops Log.
 */
export function loadOrderCandidates(db: Db, soon: Date) {
  return db.consignment.findMany({
    where: {
      status: { not: 'DELIVERED' },
      pickupAfter: { lte: soon },
      ...NO_STANDING_CANCELLATION,
    },
    select: {
      id: true,
      status: true,
      driverId: true,
      pickupAfter: true,
      pickupBefore: true,
      deliverBefore: true,
    },
  });
}

/** Every started job with its driver, most urgent first (customer-cancelled ones excluded). */
export function loadStartedJobs(db: Db) {
  return db.consignment.findMany({
    where: {
      status: { in: [...STARTED_STATUSES] },
      driverId: { not: null },
      ...NO_STANDING_CANCELLATION,
    },
    select: { id: true, driverId: true },
    orderBy: [{ deliverBefore: 'asc' }, { id: 'asc' }],
  });
}

/** Server receive time of each driver's live position row. */
export function loadPositions(db: Db, driverIds: string[]) {
  if (driverIds.length === 0) return Promise.resolve([]);
  return db.driverPosition.findMany({
    where: { driverId: { in: driverIds } },
    select: { driverId: true, updatedAt: true },
  });
}

/** Latest tap per driver on the given orders (server time). */
export async function loadLastTaps(db: Db, consignmentIds: string[]) {
  if (consignmentIds.length === 0) return [];
  const rows = await db.trackingEvent.groupBy({
    by: ['driverId'],
    where: { consignmentId: { in: consignmentIds }, driverId: { not: null } },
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
  refresh: { id: string; facts: AlertFacts }[];
  resolve: { id: string; resolution: AutoResolution; lateMinutes: number | null }[];
}

export async function applySweep(db: Db, plan: ApplyInput, consignmentOf: Map<string, string | null>, now: Date) {
  for (const w of plan.create) {
    const created = await db.alert.create({
      data: {
        rule: w.rule,
        severity: w.severity,
        status: 'OPEN',
        consignmentId: w.consignmentId,
        driverId: w.driverId,
        dedupKey: w.dedupKey,
        facts: w.facts as Prisma.InputJsonValue,
        openedAt: now,
        notifiedAt: now,
      },
      select: { id: true },
    });
    await addEvent(db, created.id, w.consignmentId, 'OPENED', now);
  }

  for (const e of plan.escalate) {
    // Rising severity wakes a snoozed alert; a claim stands.
    const a = await db.alert.findUnique({ where: { id: e.id }, select: { status: true } });
    await db.alert.update({
      where: { id: e.id },
      data: {
        severity: e.severity,
        notifiedAt: now,
        ...(a?.status === 'SNOOZED' ? { status: 'OPEN', snoozedUntil: null } : {}),
      },
    });
    await addEvent(db, e.id, consignmentOf.get(e.id) ?? null, 'ESCALATED', now);
  }

  for (const id of plan.wake) {
    await db.alert.update({ where: { id }, data: { status: 'OPEN', snoozedUntil: null, notifiedAt: now } });
    await addEvent(db, id, consignmentOf.get(id) ?? null, 'REOPENED', now);
  }

  for (const r of plan.refresh) {
    await db.alert.update({ where: { id: r.id }, data: { facts: r.facts as Prisma.InputJsonValue } });
  }

  for (const r of plan.resolve) {
    await db.alert.update({
      where: { id: r.id },
      data: {
        status: 'RESOLVED',
        resolution: r.resolution,
        resolvedAt: now,
        lateMinutes: r.lateMinutes,
        snoozedUntil: null,
      },
    });
    await addEvent(db, r.id, consignmentOf.get(r.id) ?? null, 'RESOLVED', now);
  }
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
  db: Db | typeof prisma,
  alertId: string,
  consignmentId: string | null,
  kind: EventKind,
  at: Date,
  actor?: { id: string; name: string | null },
  note?: string,
) {
  await db.alertEvent.create({
    data: {
      alertId,
      consignmentId,
      kind,
      at,
      actorUserId: actor?.id ?? null,
      actorName: actor?.name ?? null,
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

export function listOpen(): Promise<AlertRow[]> {
  return prisma.alert.findMany({
    where: { status: { not: 'RESOLVED' } },
    select: alertSelect,
    orderBy: [{ notifiedAt: 'desc' }],
    take: 500,
  });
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
  return prisma.driver.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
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
