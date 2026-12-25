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
import { isOpen } from '../../constants/statusFlow.js';
import { pickupModeFor } from '../routes/routes.plan.js';

export const ALERT_RULES = [
  'NEEDS_DRIVER',
  'NOT_STARTED',
  'LATE_PICKUP',
  'LATE_DELIVERY',
  'DRIVER_SILENT',
  'DRIVER_SIGNED_OUT',
  'LONG_WAIT',
] as const;
export type AlertRule = (typeof ALERT_RULES)[number];

export type AlertSeverity = 'WARNING' | 'CRITICAL';

export const SEVERITY_RANK: Record<AlertSeverity, number> = { WARNING: 1, CRITICAL: 2 };

/** Starting values (Phase 1 keeps them in code; the operator guide lists them for feedback). */
export const THRESHOLDS = {
  /** Needs a driver, and driver signed out: warn this long before the pickup window opens. */
  needsDriverLeadMin: 60,
  /** Driver hasn't started: grace after the pickup window opens. */
  notStartedGraceMin: 10,
  /** Driver silent: Warning after this many minutes without a sign of life… */
  silentWarnMin: 10,
  /** …and Critical after this many. */
  silentCriticalMin: 20,
  /** Long wait: this long at a stop without proof. */
  longWaitMin: 30,
} as const;
// No age cut-off, on purpose: a job stuck for days is exactly what an operator
// must see. An abandoned order is silenced by dismissing it with a reason.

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

const STARTED = new Set<string>(STARTED_STATUSES);
export const isStarted = (status: string): boolean => STARTED.has(status);

/** The statuses in which the driver stands at a stop. */
export const AT_STOP: Readonly<Record<string, 'PICKUP' | 'DELIVERY' | undefined>> = {
  AT_PICKUP: 'PICKUP',
  AT_DELIVERY: 'DELIVERY',
};

export interface OrderSnap {
  id: string;
  status: string;
  driverId: string | null;
  pickupAfter: Date;
  pickupBefore: Date;
  deliverBefore: Date;
  /** Only while the order is at a stop: when the driver arrived there, and which place it is (`placeKey`). */
  arrivedAt?: Date | null;
  place?: string;
}

export interface DriverSnap {
  driverId: string;
  /** False after a sign-out, after location was switched off on the phone (the app ends the shift), and once deactivated. */
  onShift: boolean;
  /** The open shift, or the last one: `shiftEndedAt` is null exactly while it is open. */
  shiftStartedAt: Date | null;
  shiftEndedAt: Date | null;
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
  /** Long wait: when each stop's alert was last dismissed, by `waitKey`. */
  waitsDismissedAt?: ReadonlyMap<string, Date>;
}

export interface AlertFacts {
  /** DRIVER_SILENT: the moment the silence began (ISO). */
  silenceSince?: string;
  /** DRIVER_SILENT: the last position the server received (ISO), if any. */
  lastPositionAt?: string | null;
  /** The per-driver rules: every order this is about, most urgent first. */
  orderIds?: string[];
  /** DRIVER_SIGNED_OUT: when the shift ended (ISO). */
  signedOutAt?: string | null;
  /** LONG_WAIT: which stop, and since when (ISO; the earliest arrival of these orders). */
  stop?: 'PICKUP' | 'DELIVERY';
  waitingSince?: string;
}

export interface WantedAlert {
  rule: AlertRule;
  severity: AlertSeverity;
  dedupKey: string;
  consignmentId: string | null;
  driverId: string | null;
  facts: AlertFacts;
  /**
   * LONG_WAIT: the newest arrival that has now waited too long. The key names the
   * stop and not the visit, so an alert announced before it was about an earlier load.
   */
  newestArrival?: Date;
}

/**
 * Which place a pin is, to about 10 m: orders collected or delivered together
 * carry the same pin. An order without one is its own place.
 */
export function placeKey(orderId: string, lat: number | null, lng: number | null): string {
  return lat === null || lng === null ? orderId : `${lat.toFixed(4)},${lng.toFixed(4)}`;
}

export interface Pin {
  lat: number | null;
  lng: number | null;
}

/**
 * Where an order is collected. A route collects everything around its start in one
 * stop, with one tap on Arrived, so those orders stand at the start wherever their
 * own pins were placed. As on the phone, a sender without a pin is one of them.
 */
export function pickupPin(sender: Pin, routeStart: { lat: number; lng: number } | undefined): Pin {
  return routeStart && pickupModeFor(sender, routeStart) !== 'ELSEWHERE' ? routeStart : sender;
}

/** The long wait an order would be part of: one per driver and stop. Null while it stands at none. */
export function waitKey(o: OrderSnap): string | null {
  const stop = AT_STOP[o.status];
  return stop && o.driverId && o.arrivedAt ? `LONG_WAIT:${o.driverId}:${stop}:${o.place ?? o.id}` : null;
}

const iso = (d: Date) => d.toISOString();

/** Every alert that should be open at `now`, given the snapshot. */
export function wantedAlerts(snap: Snapshot, now: Date): WantedAlert[] {
  const t = now.getTime();
  const out: WantedAlert[] = [];

  for (const o of snap.orders) {
    if (!isOpen(o.status)) continue;
    const pa = o.pickupAfter.getTime();
    const pb = o.pickupBefore.getTime();
    const db = o.deliverBefore.getTime();

    if (o.status === 'UNASSIGNED' || !o.driverId) {
      // 1 · Needs a driver. Stays the one alert for an unassigned order even once
      // its windows close, so an order never carries two Criticals for one cause.
      if (pa - t <= THRESHOLDS.needsDriverLeadMin * MIN_MS) {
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
    if (BEFORE_PICKUP.has(o.status) && t > pb) {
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
    if (t > db) {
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
  // Off shift the phone is not meant to report, and rule 5 speaks for that driver. Counted from
  // the shift's start at the earliest, so signing back in is not an alarm.
  for (const d of snap.drivers) {
    if (d.orderIds.length === 0 || !d.onShift) continue;
    const since = latest(latest(d.lastPositionAt, d.lastTapAt), d.shiftStartedAt);
    if (!since) continue;
    const s = since.getTime();
    const silentMin = (t - s) / MIN_MS;
    if (silentMin < THRESHOLDS.silentWarnMin) continue;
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

  // 5 · Driver signed out — one per driver, while off shift with a job that is started or
  // opens within the lead. Keyed on the sign-out: the next one is a new situation.
  for (const d of snap.drivers) {
    if (d.onShift) continue;
    const jobs = snap.orders
      .filter(
        (o) =>
          o.driverId === d.driverId &&
          isOpen(o.status) &&
          (isStarted(o.status) || o.pickupAfter.getTime() - t <= THRESHOLDS.needsDriverLeadMin * MIN_MS),
      )
      .sort(byUrgency);
    if (jobs.length === 0) continue;
    const urgent = jobs.some((o) => isStarted(o.status) || t >= o.pickupAfter.getTime());
    const signedOutAt = d.shiftEndedAt ? iso(d.shiftEndedAt) : null;
    out.push({
      rule: 'DRIVER_SIGNED_OUT',
      severity: urgent ? 'CRITICAL' : 'WARNING',
      dedupKey: `DRIVER_SIGNED_OUT:${d.driverId}:${signedOutAt ?? 'never'}`,
      consignmentId: jobs[0].id,
      driverId: d.driverId,
      facts: { signedOutAt, orderIds: jobs.map((o) => o.id) },
    });
  }

  // 6 · Long wait at a stop — one per driver and stop, however many orders are signed there.
  // It goes by the order: one the driver left behind has no proof either, so it counts.
  const visits = new Map<string, OrderSnap[]>();
  for (const o of snap.orders) {
    const key = waitKey(o);
    if (!key) continue;
    // A dismissal is about the orders that were there, never about the next load at the same
    // dock. Left in, one abandoned order would date every later wait and hold its alert open.
    const dismissedAt = snap.waitsDismissedAt?.get(key);
    if (dismissedAt && o.arrivedAt!.getTime() <= dismissedAt.getTime()) continue;
    const visit = visits.get(key);
    if (visit) visit.push(o);
    else visits.set(key, [o]);
  }
  for (const [dedupKey, visit] of visits) {
    visit.sort((a, b) => a.arrivedAt!.getTime() - b.arrivedAt!.getTime() || byId(a, b));
    const long = visit.filter((o) => t - o.arrivedAt!.getTime() >= THRESHOLDS.longWaitMin * MIN_MS);
    if (long.length === 0) continue;
    const first = visit[0];
    out.push({
      rule: 'LONG_WAIT',
      severity: 'WARNING',
      dedupKey,
      consignmentId: first.id,
      driverId: first.driverId,
      facts: { stop: AT_STOP[first.status], waitingSince: iso(first.arrivedAt!), orderIds: visit.map((o) => o.id) },
      newestArrival: long[long.length - 1].arrivedAt!,
    });
  }

  return out;
}

// Every list ends on the id: the same orders must always give the same facts,
// or each sweep would see a change and broadcast it.
const byId = (a: OrderSnap, b: OrderSnap) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Started jobs first, by their deadline; then the rest, by when their pickup opens. */
function byUrgency(a: OrderSnap, b: OrderSnap): number {
  const sa = isStarted(a.status);
  const sb = isStarted(b.status);
  if (sa !== sb) return sa ? -1 : 1;
  const due = (o: OrderSnap) => (sa ? o.deliverBefore : o.pickupAfter).getTime();
  return due(a) - due(b) || byId(a, b);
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
