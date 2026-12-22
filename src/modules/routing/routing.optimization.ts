/**
 * Google Route Optimization (`optimizeTours`) — picks the visiting order of a planned route.
 *
 * It replaces the Routes API's `optimizeWaypointOrder` for ordering, for three reasons:
 * that moved at most 25 stops, knew nothing about deadlines, and needed a local
 * nearest-neighbour guess to pick the last stop of a one-way run. This takes up to
 * `ROUTE_MAX_STOPS`, weighs live traffic, treats each stop's "deliver before" as a
 * **soft** deadline (lateness costs; a stop is never dropped), and leaves the end open
 * when the route names none.
 *
 * Auth is a service account (OAuth 2 JWT bearer), not the Routes API key:
 * `GOOGLE_APPLICATION_CREDENTIALS` (path to the JSON key) + `GOOGLE_CLOUD_PROJECT`
 * (else the key's own `project_id`). Unconfigured → `isConfigured()` is false and
 * callers keep the old Routes path, capped at 25.
 *
 * Calls count against the same `GOOGLE_ROUTES_DAILY_BUDGET` as the Routes client, and
 * every failure surfaces as `RoutingUnavailableError`, exactly like the Routes client.
 */
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';
import { env } from '../../config/env.js';
import type { LatLng } from '../../utils/geo.js';
import { RoutingUnavailableError, chargeRoutingCall, seconds } from './routing.google.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const OPTIMIZE_URL = 'https://routeoptimization.googleapis.com/v1/projects';
/** Optimising 100 stops takes seconds, not milliseconds — the Routes timeout is far too short. */
const TIMEOUT_MS = 30_000;
/** Time spent at each stop, so deadlines later in the run are judged realistically. */
const STOP_SERVICE_S = 180;
/** Planning horizon. A deadline beyond it cannot bind today's run and is left out. */
const HORIZON_MS = 48 * 3600_000;
/** Cost of driving one hour (the vehicle's `costPerHour`) … */
const COST_PER_HOUR = 1;
/** … versus one hour late at a stop: ten hours of driving, so deadlines usually win. */
const LATE_COST_PER_HOUR = 10;

export interface TourStop extends LatLng {
  /** The order's "deliver before". Missing → no deadline for this stop. */
  deliverBefore?: Date | null;
}

export interface TourPlan {
  /** Indices into the `stops` passed in, in visiting order. Always a full permutation. */
  order: number[];
  /** The road line, `[lat, lng]` pairs, start → last stop (→ end). Empty if Google sent none. */
  points: [number, number][];
  /** Driving only: metres and seconds, excluding time spent at stops. */
  distanceM: number;
  durationS: number;
}

// ── Credentials ─────────────────────────────────────────────────────────────

interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
}

let account: ServiceAccount | null | undefined;

function loadAccount(): ServiceAccount | null {
  if (account !== undefined) return account;
  const path = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!path) return (account = null);
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ServiceAccount>;
    account =
      raw.client_email && raw.private_key
        ? { client_email: raw.client_email, private_key: raw.private_key, project_id: raw.project_id }
        : null;
    if (!account) console.error('[route-optimization] credentials file has no client_email/private_key');
  } catch (err) {
    // Never log the file's contents — only that it could not be read.
    console.error('[route-optimization] cannot read GOOGLE_APPLICATION_CREDENTIALS:', (err as Error).message);
    account = null;
  }
  return account;
}

function projectId(): string {
  return env.GOOGLE_CLOUD_PROJECT || loadAccount()?.project_id || '';
}

/** True when a service account and project are available, so ordering can use this API. */
export function isConfigured(): boolean {
  return loadAccount() !== null && projectId() !== '';
}

let token: { value: string; expiresAt: number } | null = null;
let tokenInFlight: Promise<string> | null = null;

async function fetchToken(sa: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({
    iss: sa.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  })}`;
  const assertion = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url')}`;

  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new RoutingUnavailableError('Route optimisation sign-in is unreachable', err);
  }
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!res.ok || !body.access_token) {
    throw new RoutingUnavailableError(`Route optimisation sign-in failed (${res.status})`);
  }
  token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return token.value;
}

/** A cached OAuth token, renewed a minute before it expires; concurrent callers share one fetch. */
async function accessToken(): Promise<string> {
  if (token && Date.now() < token.expiresAt - 60_000) return token.value;
  const sa = loadAccount();
  if (!sa) throw new RoutingUnavailableError('Route optimisation is not configured');
  tokenInFlight ??= fetchToken(sa).finally(() => {
    tokenInFlight = null;
  });
  return tokenInFlight;
}

// ── Request / response (pure, unit-tested) ──────────────────────────────────

/** RFC 3339 with whole seconds — the API rejects fractional seconds ("nanos must be unset"). */
const rfc3339 = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

const waypoint = (p: LatLng) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });

/**
 * The `optimizeTours` body for one vehicle leaving `start` at `now`.
 * - One delivery per stop, label = its index.
 * - A deadline in the past is clamped to `now` ("as soon as possible").
 * - A deadline beyond the horizon is left out.
 * - No `endWaypoint` unless the route names an End, so a one-way run stays open.
 */
export function buildTourRequest(start: LatLng, stops: TourStop[], end: LatLng | null, now: Date) {
  const startMs = Math.floor(now.getTime() / 1000) * 1000;
  const endMs = startMs + HORIZON_MS;
  return {
    considerRoadTraffic: true,
    populatePolylines: true,
    model: {
      globalStartTime: rfc3339(startMs),
      globalEndTime: rfc3339(endMs),
      vehicles: [
        {
          startWaypoint: waypoint(start),
          ...(end ? { endWaypoint: waypoint(end) } : {}),
          // Same rule as every other route call here: no toll roads.
          routeModifiers: { avoidTolls: true },
          costPerHour: COST_PER_HOUR,
        },
      ],
      shipments: stops.map((s, i) => {
        const due = s.deliverBefore?.getTime();
        const window =
          due !== undefined && Number.isFinite(due) && due <= endMs
            ? [{ softEndTime: rfc3339(Math.max(due, startMs)), costPerHourAfterSoftEndTime: LATE_COST_PER_HOUR }]
            : undefined;
        return {
          label: String(i),
          deliveries: [
            {
              arrivalWaypoint: waypoint(s),
              duration: `${STOP_SERVICE_S}s`,
              ...(window ? { timeWindows: window } : {}),
            },
          ],
        };
      }),
    },
  };
}

interface TourResponse {
  routes?: Array<{
    visits?: Array<{ shipmentIndex?: number }>;
    routePolyline?: { points?: string };
    metrics?: { travelDistanceMeters?: number; travelDuration?: string };
  }>;
}

/**
 * The visiting order, line and totals from a response. `shipmentIndex` 0 is OMITTED
 * from the JSON (proto3 default), so a missing index means 0. A stop the solver skipped
 * is appended at the end rather than dropped — the operator decides, not the computer.
 * Null when the solver visited nothing at all.
 */
export function parseTour(body: unknown, count: number): TourPlan | null {
  const route = (body as TourResponse | null)?.routes?.[0];
  const visits = route?.visits ?? [];
  if (count > 0 && visits.length === 0) return null;
  const seen = new Set<number>();
  const order: number[] = [];
  for (const v of visits) {
    const i = v.shipmentIndex ?? 0;
    if (Number.isInteger(i) && i >= 0 && i < count && !seen.has(i)) {
      seen.add(i);
      order.push(i);
    }
  }
  for (let i = 0; i < count; i += 1) if (!seen.has(i)) order.push(i);
  const encoded = route?.routePolyline?.points;
  return {
    order,
    points: encoded ? decodePolyline(encoded) : [],
    distanceM: route?.metrics?.travelDistanceMeters ?? 0,
    durationS: seconds(route?.metrics?.travelDuration),
  };
}

/**
 * Google's encoded polyline (precision 5) → `[lat, lng]` pairs. Lat comes first in the
 * encoding, so — unlike GeoJSON — there is nothing to flip.
 */
export function decodePolyline(encoded: string): [number, number][] {
  const out: [number, number][] = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = (): number => {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(i++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && i < encoded.length);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < encoded.length) {
    lat += next();
    if (i >= encoded.length) break;
    lng += next();
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

// ── The call ────────────────────────────────────────────────────────────────

/**
 * Best visiting order for `stops`, leaving `start` now. Throws `RoutingUnavailableError`
 * when unconfigured, over budget, unreachable or refused; null when nothing was planned.
 */
export async function optimiseTour(start: LatLng, stops: TourStop[], end: LatLng | null): Promise<TourPlan | null> {
  if (stops.length === 0) return { order: [], points: [], distanceM: 0, durationS: 0 };
  if (!isConfigured()) throw new RoutingUnavailableError('Route optimisation is not configured');
  chargeRoutingCall();

  const body = buildTourRequest(start, stops, end, new Date());
  const send = async () =>
    fetch(`${OPTIMIZE_URL}/${encodeURIComponent(projectId())}:optimizeTours`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  let res: Response;
  try {
    res = await send();
    if (res.status === 401) {
      token = null; // revoked or expired early — sign in once more
      res = await send();
    }
  } catch (err) {
    if (err instanceof RoutingUnavailableError) throw err;
    throw new RoutingUnavailableError('Route optimisation is unreachable', err);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    console.error('[route-optimization] optimizeTours', res.status, detail.slice(0, 300));
    throw new RoutingUnavailableError(`Route optimisation failed (${res.status})`);
  }
  return parseTour(await res.json(), stops.length);
}
