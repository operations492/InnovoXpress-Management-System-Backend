import { env } from '../../config/env.js';
import type { RecordLocationsInput, LatestLocationsQuery } from '../../schemas/driver.schema.js';
import { AppError } from '../../utils/httpError.js';
import * as repo from './locations.repository.js';

/**
 * GPS tracking: positions are kept as one live row per driver, and no movement history is stored.
 */

/**
 * Record a batch of pings for one driver — only the newest becomes the live position.
 *
 * Pings are expected in chronological order — a phone buffers while offline and
 * flushes oldest-first.
 *
 * Any ping without its own timestamp is stamped one millisecond apart, ending at
 * "now", rather than giving the whole batch an identical time. Identical
 * timestamps make "the driver's latest position" ambiguous, and the live map
 * would then show an arbitrary point from the batch instead of the newest one.
 */
export async function recordLocations(driverId: string, input: RecordLocationsInput) {
  const now = Date.now();
  const total = input.pings.length;

  const rows = input.pings.map((p, i) => ({
    driverId,
    lat: p.lat,
    lng: p.lng,
    accuracyM: p.accuracyM ?? null,
    speedMps: p.speedMps ?? null,
    headingDeg: p.headingDeg ?? null,
    consignmentId: p.consignmentId ?? null,
    // A device clock can be wrong or deliberately set forward; never accept a
    // timestamp from the future.
    recordedAt:
      p.recordedAt && p.recordedAt.getTime() <= now
        ? p.recordedAt
        : new Date(now - (total - 1 - i)),
  }));

  /*
   * The LIVE POSITION takes the newest fix unconditionally. It is the answer to
   * "is this driver online", so filtering it is what made a parked courier vanish.
   */
  const newest = rows[rows.length - 1];
  await repo.upsertPosition(newest);

  return {
    // The GPS trail was removed, so nothing is kept as history; the field stays at 0
    // so installed driver apps that read it keep working.
    accepted: 0,
    position: { lat: newest.lat, lng: newest.lng, recordedAt: newest.recordedAt },
  };
}

/**
 * Who is out there right now — the console's live map.
 *
 * "Live" needs BOTH halves and neither is sufficient alone. `onShift` is intent,
 * but it goes stale: a driver can clock on, close the app and walk away, leaving
 * a flag set and a frozen pin. Recency is evidence the app is genuinely open and
 * reporting, but says nothing about whether they meant to be working. Together
 * they mean "clocked on and actually reporting", and the map self-heals — stop
 * reporting and you drop off within the window.
 *
 * Recency is now a real signal rather than a proxy for movement. It reads
 * `driver_positions`, which is overwritten on every report, so a stationary driver
 * stays live — under the old history-backed version they went quiet and vanished.
 *
 * `withinMinutes` stays for callers that pass it; the default comes from
 * POSITION_LIVE_SECONDS, which is expressed in seconds because the meaningful
 * window is now well under a minute of reporting interval.
 */
export async function latestLocations(q?: LatestLocationsQuery) {
  const windowMs = q?.withinMinutes
    ? q.withinMinutes * 60_000
    : env.POSITION_LIVE_SECONDS * 1000;
  const onShiftOnly = (q?.onShiftOnly ?? 'true') === 'true';

  const cutoff = new Date(Date.now() - windowMs);
  return {
    data: await repo.findLivePositions(cutoff, onShiftOnly),
    meta: { withinSeconds: Math.round(windowMs / 1000), onShiftOnly },
  };
}

/**
 * One driver's last known position, whatever its age — the console's
 * live-location window falls back to this when the driver has dropped off the
 * live list, so a driver who went quiet is still shown where they were last seen.
 * Read straight from `driver_positions`: no routing engine, nothing metered.
 *
 * `data: null` when the driver has never reported; 404 for an unknown driver.
 */
export async function lastPosition(driverId: string) {
  const row = await repo.findLastPosition(driverId);
  if (!row) throw AppError.notFound('Driver not found');
  if (row.lat === null || row.lng === null || row.recordedAt === null) return { data: null };
  return {
    data: {
      driverId: row.driverId,
      name: row.name,
      lat: row.lat,
      lng: row.lng,
      accuracyM: row.accuracyM,
      speedMps: row.speedMps,
      headingDeg: row.headingDeg,
      recordedAt: row.recordedAt,
    },
  };
}
