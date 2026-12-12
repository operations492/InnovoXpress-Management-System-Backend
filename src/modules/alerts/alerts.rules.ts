/*
 * Operator alerts — the rules. Pure: a snapshot of the world and "now" in, the
 * alerts that SHOULD be open out. No database, no clock, no I/O, so every rule
 * is tested with a fixed `now` (tests/alertsRules.test.ts).
 *
 * An alert is a condition, not a message: the checker opens one when its rule
 * starts to hold and resolves it the moment the rule stops holding. The
 * dedupKey names the *situation* (order + driver + the deadline it is about),
 * so editing an order's times or reassigning it is a new situation, while the
 * same problem seen on every 30 s sweep is the same alert.
 */

export const ALERT_RULES = [
  'NEEDS_DRIVER',
  'NOT_STARTED',
  'LATE_PICKUP',
  'LATE_DELIVERY',
  'DRIVER_SILENT',
] as const;
export type AlertRule = (typeof ALERT_RULES)[number];

export type AlertSeverity = 'WARNING' | 'CRITICAL';

export const SEVERITY_RANK: Record<AlertSeverity, number> = { WARNING: 1, CRITICAL: 2 };

/** Starting values (Phase 1 keeps them in code; the operator guide lists them for feedback). */
export const THRESHOLDS = {
  /** Needs a driver: warn this long before the pickup window opens. */
  needsDriverLeadMin: 60,
  /** Driver hasn't started: grace after the pickup window opens. */
  notStartedGraceMin: 10,
  /** Driver silent: Warning after this many minutes without a sign of life… */
  silentWarnMin: 10,
  /** …and Critical after this many. */
  silentCriticalMin: 20,
  /**
   * A deadline (or a silence) that began longer ago than this is history, not
   * something to act on now. Without it the first sweep would raise a Critical
   * for every stale order in the database; those still show under the board's
   * "Overdue" date filter.
   */
  lookbackHours: 24,
} as const;

const MIN_MS = 60_000;

/** The started statuses — "a job in progress" for the silence rule. */
export const STARTED_STATUSES = [
  'EN_ROUTE_TO_PICKUP',
  'AT_PICKUP',
  'PICKED_UP',
  'EN_ROUTE_TO_DELIVERY',
  'AT_DELIVERY',
] as const;

/** Statuses in which the goods have not been collected yet, with a driver attached. */
const BEFORE_PICKUP = new Set<string>(['ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'AT_PICKUP']);

export interface OrderSnap {
  id: string;
  status: string;
  driverId: string | null;
  pickupAfter: Date;
  pickupBefore: Date;
  deliverBefore: Date;
}

export interface DriverSnap {
  driverId: string;
  /** The driver's started orders, most urgent (earliest deliver-by) first. */
  orderIds: string[];
  /** Server receive time of the live position row (`driver_positions.updatedAt`), never the phone's clock. */
  lastPositionAt: Date | null;
  /** Server time of the driver's latest tap on one of those orders (`tracking_events.recordedAt`). */
  lastTapAt: Date | null;
}

export interface Snapshot {
  orders: OrderSnap[];
  drivers: DriverSnap[];
}

export interface AlertFacts {
  /** DRIVER_SILENT: the moment the silence began (ISO). */
  silenceSince?: string;
  /** DRIVER_SILENT: the last position the server received (ISO), if any. */
  lastPositionAt?: string | null;
  /** DRIVER_SILENT: every started order the driver holds, most urgent first. */
  orderIds?: string[];
}

export interface WantedAlert {
  rule: AlertRule;
  severity: AlertSeverity;
  dedupKey: string;
  consignmentId: string | null;
  driverId: string | null;
  facts: AlertFacts;
}

const iso = (d: Date) => d.toISOString();

/** Every alert that should be open at `now`, given the snapshot. */
export function wantedAlerts(snap: Snapshot, now: Date): WantedAlert[] {
  const t = now.getTime();
  const lookback = t - THRESHOLDS.lookbackHours * 60 * MIN_MS;
  const out: WantedAlert[] = [];

  for (const o of snap.orders) {
    if (o.status === 'DELIVERED') continue;
    const pa = o.pickupAfter.getTime();
    const pb = o.pickupBefore.getTime();
    const db = o.deliverBefore.getTime();

    if (o.status === 'UNASSIGNED' || !o.driverId) {
      // 1 · Needs a driver. Stays the one alert for an unassigned order even once
      // its windows close, so an order never carries two Criticals for one cause.
      if (pa - t <= THRESHOLDS.needsDriverLeadMin * MIN_MS && db >= lookback) {
        out.push({
          rule: 'NEEDS_DRIVER',
          severity: t >= pa ? 'CRITICAL' : 'WARNING',
          dedupKey: `NEEDS_DRIVER:${o.id}:${iso(o.pickupAfter)}`,
          consignmentId: o.id,
          driverId: null,
          facts: {},
        });
      }
      continue;
    }

    // 2 · Driver hasn't started — only while the pickup window is still open;
    // once it closes, Late for pickup takes over.
    if (o.status === 'ASSIGNED' && t >= pa + THRESHOLDS.notStartedGraceMin * MIN_MS && t <= pb) {
      out.push({
        rule: 'NOT_STARTED',
        severity: 'WARNING',
        dedupKey: `NOT_STARTED:${o.id}:${o.driverId}:${iso(o.pickupAfter)}`,
        consignmentId: o.id,
        driverId: o.driverId,
        facts: {},
      });
    }

    // 3a · Late for pickup.
    if (BEFORE_PICKUP.has(o.status) && t > pb && pb >= lookback) {
      out.push({
        rule: 'LATE_PICKUP',
        severity: 'CRITICAL',
        dedupKey: `LATE_PICKUP:${o.id}:${o.driverId}:${iso(o.pickupBefore)}`,
        consignmentId: o.id,
        driverId: o.driverId,
        facts: {},
      });
    }

    // 3b · Late delivery.
    if (t > db && db >= lookback) {
      out.push({
        rule: 'LATE_DELIVERY',
        severity: 'CRITICAL',
        dedupKey: `LATE_DELIVERY:${o.id}:${o.driverId}:${iso(o.deliverBefore)}`,
        consignmentId: o.id,
        driverId: o.driverId,
        facts: {},
      });
    }
  }

  // 4 · Driver location not received — one per driver, only while holding a started job.
  for (const d of snap.drivers) {
    if (d.orderIds.length === 0) continue;
    const since = latest(d.lastPositionAt, d.lastTapAt);
    if (!since) continue; // nothing to measure from; cannot happen for a started job
    const s = since.getTime();
    const silentMin = (t - s) / MIN_MS;
    if (silentMin < THRESHOLDS.silentWarnMin || s < lookback) continue;
    out.push({
      rule: 'DRIVER_SILENT',
      severity: silentMin >= THRESHOLDS.silentCriticalMin ? 'CRITICAL' : 'WARNING',
      dedupKey: `DRIVER_SILENT:${d.driverId}:${iso(since)}`,
      consignmentId: d.orderIds[0],
      driverId: d.driverId,
      facts: {
        silenceSince: iso(since),
        lastPositionAt: d.lastPositionAt ? iso(d.lastPositionAt) : null,
        orderIds: d.orderIds,
      },
    });
  }

  return out;
}

function latest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

export interface Milestones {
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  pickupBefore: Date;
  deliverBefore: Date;
}

/**
 * How late a late alert turned out to be, recorded when it resolves. Null when
 * it resolved for another reason (reassigned, times edited) — then there is no
 * honest lateness to record.
 */
export function lateMinutesFor(rule: string, m: Milestones | undefined): number | null {
  if (!m) return null;
  if (rule === 'LATE_PICKUP' && m.pickedUpAt) {
    return Math.max(0, Math.round((m.pickedUpAt.getTime() - m.pickupBefore.getTime()) / MIN_MS));
  }
  if (rule === 'LATE_DELIVERY' && m.deliveredAt) {
    return Math.max(0, Math.round((m.deliveredAt.getTime() - m.deliverBefore.getTime()) / MIN_MS));
  }
  return null;
}
