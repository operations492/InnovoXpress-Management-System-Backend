import { prisma } from '../../config/prisma.js';

/** All Prisma access for GPS tracking: one live position row per driver, no movement history stored. */

export interface LatestLocationRow {
  driverId: string;
  name: string;
  lat: number;
  lng: number;
  accuracyM: number | null;
  speedMps: number | null;
  headingDeg: number | null;
  recordedAt: Date;
  /** The driver's colour on the maps, an index into the console's palette. */
  mapColorIndex: number | null;
}

/**
 * Where everyone is now.
 *
 * Reads `driver_positions`, which holds exactly one row per driver — so this is a
 * scan of the roster, not a DISTINCT ON over a history table that grows by
 * millions of rows. It stays this cheap at two hundred drivers.
 *
 * `onShiftOnly` is bound as a parameter rather than concatenated into the WHERE
 * clause, so this remains one prepared statement and cannot become an injection
 * site.
 *
 * Both conditions still matter, and they mean different things: `d."onShift"` is
 * the driver's stated intent, `recordedAt >= cutoff` is evidence the app is
 * actually running. A driver who clocks on and closes the app has the first and
 * not the second, and must not sit frozen on an operations map.
 */
export function findLivePositions(cutoff: Date, onShiftOnly = true) {
  return prisma.$queryRaw<LatestLocationRow[]>`
    SELECT
      p."driverId", d.name, p.lat, p.lng, p."accuracyM", p."speedMps",
      p."headingDeg", p."recordedAt", d."mapColorIndex"
    FROM driver_positions p
    JOIN drivers d ON d.id = p."driverId"
    WHERE p."recordedAt" >= ${cutoff}
      AND d.active
      AND (${onShiftOnly} = false OR d."onShift")
    ORDER BY d.name
  `;
}

/**
 * Overwrite a driver's current position.
 *
 * Always writes, whatever the fix says, because this row IS the liveness signal —
 * the moment we start filtering it, a parked driver disappears again. Guarded on
 * `recordedAt` so a late-arriving buffered fix cannot overwrite a newer one: a
 * phone that reconnects and flushes out of order would otherwise drag the pin
 * backwards in time.
 */
export function upsertPosition(row: {
  driverId: string;
  lat: number;
  lng: number;
  accuracyM: number | null;
  speedMps: number | null;
  headingDeg: number | null;
  consignmentId: string | null;
  recordedAt: Date;
}) {
  return prisma.$executeRaw`
    INSERT INTO driver_positions
      ("driverId", lat, lng, "accuracyM", "speedMps", "headingDeg",
       "consignmentId", "recordedAt", "updatedAt")
    VALUES
      (${row.driverId}, ${row.lat}, ${row.lng}, ${row.accuracyM}, ${row.speedMps},
       ${row.headingDeg}, ${row.consignmentId}, ${row.recordedAt},
       now() AT TIME ZONE 'utc')
    ON CONFLICT ("driverId") DO UPDATE SET
      lat             = EXCLUDED.lat,
      lng             = EXCLUDED.lng,
      "accuracyM"     = EXCLUDED."accuracyM",
      "speedMps"      = EXCLUDED."speedMps",
      "headingDeg"    = EXCLUDED."headingDeg",
      "consignmentId" = EXCLUDED."consignmentId",
      "recordedAt"    = EXCLUDED."recordedAt",
      "updatedAt"     = now() AT TIME ZONE 'utc'
    WHERE driver_positions."recordedAt" <= EXCLUDED."recordedAt"
  `;
}

/** A driver and their stored position; the position half is null if they never reported. */
export interface LastPositionRow {
  driverId: string;
  name: string;
  lat: number | null;
  lng: number | null;
  accuracyM: number | null;
  speedMps: number | null;
  headingDeg: number | null;
  recordedAt: Date | null;
}

/**
 * Where one driver was last heard from, however long ago.
 *
 * Unlike findLivePositions there is no recency, shift or active filter: this
 * answers "where did we last see them?", which matters most exactly when they
 * have gone quiet. No row means the driver does not exist.
 */
export async function findLastPosition(driverId: string): Promise<LastPositionRow | null> {
  const rows = await prisma.$queryRaw<LastPositionRow[]>`
    SELECT
      d.id AS "driverId", d.name, p.lat, p.lng, p."accuracyM", p."speedMps",
      p."headingDeg", p."recordedAt"
    FROM drivers d
    LEFT JOIN driver_positions p ON p."driverId" = d.id
    WHERE d.id = ${driverId}
  `;
  return rows[0] ?? null;
}
