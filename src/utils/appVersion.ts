import { AppError } from './httpError.js';

/**
 * Minimum driver-app version gate.
 *
 * The driver app sends its installed version as `X-App-Version` (the store
 * version from app config, e.g. "1.1.0"). When `MIN_DRIVER_APP_VERSION` is set,
 * a DRIVER request whose version is missing or lower is refused with 426
 * `UPGRADE_REQUIRED`. A missing header counts as too old on purpose: builds from
 * before this gate send no version at all, and they are exactly the ones to stop.
 *
 * Only `role === 'driver'` is checked — the dispatcher console sends no version
 * and must never be refused. Role, not `driverId`, so a driver login with no
 * roster link is still gated.
 *
 * The message is what a pre-gate build shows on screen (its client displays
 * `error.message`), so it has to stand on its own.
 */

export const UPGRADE_REQUIRED = 'UPGRADE_REQUIRED';

export const UPGRADE_MESSAGE =
  'This version of the Innovo Xpress driver app is no longer supported. ' +
  'Please update it from the App Store or Google Play to continue.';

/** "1.2.3" → [1, 2, 3]; null when it is not dot-separated whole numbers. */
export function parseVersion(raw: string | undefined | null): number[] | null {
  const text = (raw ?? '').trim();
  if (!/^\d+(\.\d+)*$/.test(text)) return null;
  return text.split('.').map(Number);
}

/** Numeric, part by part; a missing part is 0, so "1.1" equals "1.1.0". */
export function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The first build that lists every route of the driver. 1.1.0 sends its version too, but shows one. */
const SEVERAL_ROUTES_SINCE = [1, 2, 0];

/** Whether the app asking lists every route of the driver. */
export function showsSeveralRoutes(header: string | undefined): boolean {
  const current = parseVersion(header);
  return current !== null && compareVersions(current, SEVERAL_ROUTES_SINCE) >= 0;
}

/**
 * The refusal for this request, or null to let it through. Pure, so it is
 * tested on its own — several suites replace `authenticate` wholesale.
 */
export function driverAppVersionError(
  role: string,
  header: string | undefined,
  minimum: string,
): AppError | null {
  if (role !== 'driver') return null;
  const min = parseVersion(minimum);
  if (!min) return null; // gate off (unset) — env validation rejects a malformed value
  const current = parseVersion(header);
  if (current && compareVersions(current, min) >= 0) return null;
  return new AppError(426, UPGRADE_REQUIRED, UPGRADE_MESSAGE, {
    minVersion: minimum.trim(),
    currentVersion: header?.trim() || null,
  });
}
