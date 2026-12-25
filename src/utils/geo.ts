/**
 * Straight-line geometry.
 *
 * This is the fallback, never the answer. Roads do not go straight: a driver 2 km
 * away on the wrong side of the Lahore Canal has to reach a crossing and come
 * back, so crow-flies distance can be a third of the real drive. Use OSRM for
 * anything an operator acts on, and this only when OSRM cannot be reached.
 */

const EARTH_RADIUS_M = 6_371_008.8;

const toRad = (deg: number) => (deg * Math.PI) / 180;

export interface LatLng {
  lat: number;
  lng: number;
}

/** Great-circle distance in metres. */
export function haversineMetres(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Is this a coordinate we can actually use?
 *
 * (0, 0) is in the Gulf of Guinea and is what a half-filled form or a failed
 * geocode leaves behind, so it is treated as absent rather than plotted.
 */
export function plottable(lat: number | null, lng: number | null): boolean {
  if (lat === null || lng === null) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat === 0 && lng === 0) return false;
  return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

/** `450 m` under a kilometre, `1.4 km` from there up. For people, not maths. */
export function formatDistance(metres: number): string {
  const m = Math.round(metres);
  if (m < 1000) return `${m} m`;
  return `${(m / 1000).toFixed(1)} km`;
}

/**
 * Arrival geofence: how close (metres) a DRIVER's latest fix must be to a stop
 * before they may mark AT_PICKUP / AT_DELIVERY. Fixed in code on purpose — not
 * an env setting, so no deploy config can widen it. A weak fix's accuracy (capped
 * at ARRIVAL_MAX_ACCURACY_BONUS_M) is added as benefit of the doubt. Operators
 * and admins are not fenced: dispatch is the backup for a stuck driver.
 * Freshness reuses POSITION_LIVE_SECONDS. Sent to the app by /auth/me.
 */
export const ARRIVAL_RADIUS_M = 100;

/** Hard ceiling on the arrival allowance, however weak the fix. */
export const ARRIVAL_MAX_ALLOWED_M = 500;
/** The most GPS inaccuracy that is given as benefit of the doubt. */
export const ARRIVAL_MAX_ACCURACY_BONUS_M = 100;

export interface ArrivalFix {
  lat: number;
  lng: number;
  accuracyM: number | null;
  recordedAt: Date;
}

export type ArrivalVerdict =
  | { ok: true; distanceM: number; accuracyM: number | null }
  | { ok: false; reason: 'NO_PIN' }
  | { ok: false; reason: 'NO_FIX' }
  | { ok: false; reason: 'TOO_FAR'; distanceM: number; allowedM: number };

/**
 * Arrival geofence: may a driver whose latest fix is `fix` say they are at `stop`?
 * `now` is the moment being judged: the server's, or the tap's when it was sent late.
 *
 * Pure — the caller loads the stop and the fix. A stop with no usable pin cannot be
 * checked (NO_PIN); a missing fix, an unusable one, or one more than `maxAgeS` away
 * is NO_FIX. The allowance is the radius plus the fix's own accuracy (capped at
 * 100 m), never more than 500 m in total.
 */
export function arrivalVerdict(input: {
  stop: { lat: number | null; lng: number | null } | null;
  fix: ArrivalFix | null;
  now: Date;
  radiusM: number;
  maxAgeS: number;
}): ArrivalVerdict {
  const { stop, fix, now, radiusM, maxAgeS } = input;

  if (!stop || !plottable(stop.lat, stop.lng)) return { ok: false, reason: 'NO_PIN' };

  if (!fix || !plottable(fix.lat, fix.lng)) return { ok: false, reason: 'NO_FIX' };
  const ageMs = now.getTime() - fix.recordedAt.getTime();
  // Both ways: a position from long after a tap says nothing about it either.
  if (!Number.isFinite(ageMs) || Math.abs(ageMs) > maxAgeS * 1000) {
    return { ok: false, reason: 'NO_FIX' };
  }

  const distanceM = haversineMetres(
    { lat: stop.lat as number, lng: stop.lng as number },
    { lat: fix.lat, lng: fix.lng },
  );
  const accuracy =
    fix.accuracyM !== null && Number.isFinite(fix.accuracyM) && fix.accuracyM > 0
      ? fix.accuracyM
      : 0;
  const allowedM = Math.min(
    radiusM + Math.min(accuracy, ARRIVAL_MAX_ACCURACY_BONUS_M),
    ARRIVAL_MAX_ALLOWED_M,
  );

  if (distanceM > allowedM) return { ok: false, reason: 'TOO_FAR', distanceM, allowedM };
  return { ok: true, distanceM, accuracyM: fix.accuracyM };
}
