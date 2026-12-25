/*
 * Operator alerts — the checker. Every 30 s it takes a snapshot, asks the rules
 * what should be open, and writes only the difference. It runs in the API
 * process and is started from server.ts (never app.ts), so tests that import
 * the app never start a timer.
 *
 * It only reads the order, driver, position, tracking and route tables; it writes nothing
 * but its own three tables. A failure is caught, recorded in the heartbeat and
 * logged at most every 10 minutes — it never takes the server down, including
 * before alerts.sql has been applied.
 */
import * as repo from './alerts.repository.js';
import {
  AT_STOP,
  isStarted,
  lateMinutesFor,
  pickupPin,
  placeKey,
  THRESHOLDS,
  waitKey,
  wantedAlerts,
  type DriverSnap,
  type OrderSnap,
} from './alerts.rules.js';
import { planSweep } from './alerts.evaluate.js';

export const SWEEP_INTERVAL_MS = 30_000;
const FIRST_SWEEP_DELAY_MS = 5_000;
const ERROR_LOG_EVERY_MS = 10 * 60_000;

let inFlight: Promise<{ ran: boolean }> | null = null;
let lastErrorLoggedAt = 0;

/**
 * Run one sweep now. A call while one is already running joins it rather than
 * queueing a second, so a burst of "check now" clicks costs one sweep.
 */
export function checkNow(): Promise<{ ran: boolean }> {
  if (!inFlight) {
    inFlight = sweep(new Date()).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

async function sweep(now: Date): Promise<{ ran: boolean }> {
  try {
    const result = await repo.withSweepLock(async (db) => {
      const t = now.getTime();
      const soon = new Date(t + THRESHOLDS.needsDriverLeadMin * 60_000);

      const rows = await repo.loadOrderCandidates(db, soon);

      // Every driver holding one of them, each with their started jobs (often none).
      const byDriver = new Map<string, string[]>();
      for (const o of rows) {
        if (!o.driverId) continue;
        const list = byDriver.get(o.driverId) ?? [];
        if (isStarted(o.status)) list.push(o.id);
        byDriver.set(o.driverId, list);
      }
      const states = await repo.loadDriverStates(db, [...byDriver.keys()]);
      const taps = await repo.loadLastTaps(db, [...byDriver.values()].flat());
      const tapAt = new Map(taps.map((x) => [x.driverId, x.at]));

      const drivers: DriverSnap[] = states.map((d) => ({
        driverId: d.id,
        onShift: d.onShift,
        shiftStartedAt: d.shiftStartedAt,
        shiftEndedAt: d.shiftEndedAt,
        orderIds: byDriver.get(d.id) ?? [],
        lastPositionAt: d.position?.updatedAt ?? null,
        lastTapAt: tapAt.get(d.id) ?? null,
      }));

      const arrivals = await repo.loadArrivals(db, rows.filter((o) => AT_STOP[o.status]));
      const routeStarts = await repo.loadRouteStarts(
        db,
        rows.filter((o) => o.status === 'AT_PICKUP').map((o) => o.id),
      );
      const orders: OrderSnap[] = rows.map((o) => {
        const pin =
          o.status === 'AT_PICKUP'
            ? pickupPin({ lat: o.senderLat, lng: o.senderLng }, routeStarts.get(o.id))
            : { lat: o.receiverLat, lng: o.receiverLng };
        return { ...o, arrivedAt: arrivals.get(o.id) ?? null, place: placeKey(o.id, pin.lat, pin.lng) };
      });

      // What is open first, what was dismissed after it: read the other way round, an alert
      // dismissed in between would be in neither, and open again at once.
      const open = await repo.loadOpenAlerts(db);
      const waits = new Set(orders.map(waitKey).filter((k) => k !== null));
      const waitsDismissedAt = await repo.loadLastDismissals(db, [...waits]);
      const wanted = wantedAlerts({ orders, drivers, waitsDismissedAt }, now);
      // Long wait is left out: its rule has already dropped the orders that were dismissed.
      const dismissed = await repo.loadDismissed(
        db,
        wanted.filter((w) => w.rule !== 'LONG_WAIT').map((w) => w.dedupKey),
      );
      const plan = planSweep(wanted, open, dismissed, now);

      // Record how late each late alert turned out to be as it resolves.
      const openById = new Map(open.map((a) => [a.id, a]));
      const lateCids = plan.resolve
        .map((r) => openById.get(r.id))
        .filter((a) => a && (a.rule === 'LATE_PICKUP' || a.rule === 'LATE_DELIVERY') && a.consignmentId)
        .map((a) => a!.consignmentId as string);
      const milestones = new Map((await repo.loadMilestones(db, lateCids)).map((m) => [m.id, m]));

      const consignmentOf = new Map(open.map((a) => [a.id, a.consignmentId]));
      await repo.applySweep(
        db,
        {
          ...plan,
          resolve: plan.resolve.map((r) => {
            const a = openById.get(r.id);
            const m = a?.consignmentId ? milestones.get(a.consignmentId) : undefined;
            return { ...r, lateMinutes: a ? lateMinutesFor(a.rule, m) : null };
          }),
        },
        consignmentOf,
        now,
      );
      await repo.writeHeartbeat(db, now, null);
      return true;
    });
    return { ran: result !== null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await repo.writeHeartbeat(null, now, message.slice(0, 500));
    } catch {
      // Table missing (alerts.sql not applied yet) — nothing more to record.
    }
    if (Date.now() - lastErrorLoggedAt > ERROR_LOG_EVERY_MS) {
      lastErrorLoggedAt = Date.now();
      // eslint-disable-next-line no-console
      console.warn(`[alerts] sweep failed: ${message}`);
    }
    return { ran: false };
  }
}

/** Start the 30 s sweep. Returns a stop function for shutdown. */
export function startAlertChecker(): () => void {
  const first = setTimeout(() => void checkNow(), FIRST_SWEEP_DELAY_MS);
  const timer = setInterval(() => void checkNow(), SWEEP_INTERVAL_MS);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
