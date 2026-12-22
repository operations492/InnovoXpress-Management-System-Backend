/**
 * Google Route Optimization (`optimizeTours`) — the engine for planned routes.
 *
 * One API answers both of a planned route's questions:
 * - `optimiseTour` — the fastest visiting order by driving time, and its road line.
 * - `fixedTour` — the road line, km and time for an order the operator chose. Same call, with
 *   that order injected as a constraint (`RELAX_VISIT_TIMES_AFTER_THRESHOLD` from visit 0: the
 *   sequence is kept, only the times are worked out).
 *
 * Deliberately basic: live traffic, no toll roads, minimise driving time. No time windows,
 * no time at stops, no capacity. Up to `ROUTE_MAX_STOPS` stops in one call, and the line comes
 * back whole, so there is no 25-stop chunking. The end stays open unless the route names one.
 *
 * Auth is a service account (OAuth 2 JWT bearer), not the Routes API key:
 * `GOOGLE_APPLICATION_CREDENTIALS` (path to the JSON key) + `GOOGLE_CLOUD_PROJECT`
 * (else the key's own `project_id`). Calls count against `GOOGLE_ROUTES_DAILY_BUDGET`, and
 * every failure surfaces as `RoutingUnavailableError`, like the Routes client.
 */
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';
import { env } from '../../config/env.js';
import type { LatLng } from '../../utils/geo.js';
import { RoutingUnavailableError, chargeRoutingCall, seconds } from './routing.google.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const OPTIMIZE_URL = 'https://routeoptimization.googleapis.com/v1/projects';
/** How long Google may search for an order (it usually stops well before). */
const SOLVE_LIMIT = '30s';
/** Our own wait for the reply: the search limit plus the network. */
const TIMEOUT_MS = 45_000;
/** Planning horizon. Generous: nothing here has a deadline, it only bounds the run. */
const HORIZON_MS = 48 * 3600_000;

export interface TourPlan {
  /** Indices into the `stops` passed in, in visiting order. Always a full permutation. */
  order: number[];
  /** The road line, `[lat, lng]` pairs, start → last stop (→ end). */
  points: [number, number][];
  /** Driving only: metres and seconds. */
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

/** True when a service account and project are available. */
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
 * The `optimizeTours` body for one vehicle leaving `start` at `now`: one delivery per stop
 * (label = its index), live traffic, no tolls, cost = driving time. No `endWaypoint` unless
 * the route names an End. `keepOrder` pins the visits to the order given.
 */
export function buildTourRequest(start: LatLng, stops: LatLng[], end: LatLng | null, now: Date, keepOrder = false) {
  const startMs = Math.floor(now.getTime() / 1000) * 1000;
  return {
    considerRoadTraffic: true,
    populatePolylines: true,
    timeout: SOLVE_LIMIT,
    model: {
      globalStartTime: rfc3339(startMs),
      globalEndTime: rfc3339(startMs + HORIZON_MS),
      vehicles: [
        {
          startWaypoint: waypoint(start),
          ...(end ? { endWaypoint: waypoint(end) } : {}),
          routeModifiers: { avoidTolls: true },
          costPerHour: 1,
        },
      ],
      shipments: stops.map((s, i) => ({ label: String(i), deliveries: [{ arrivalWaypoint: waypoint(s) }] })),
    },
    ...(keepOrder
      ? {
          injectedSolutionConstraint: {
            routes: [{ vehicleIndex: 0, visits: stops.map((_, i) => ({ shipmentIndex: i })) }],
            constraintRelaxations: [
              { relaxations: [{ level: 'RELAX_VISIT_TIMES_AFTER_THRESHOLD', thresholdVisitCount: 0 }] },
            ],
          },
        }
      : {}),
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
 * is appended at the end rather than dropped. Null when nothing was visited or no line came back.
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
  const points = route?.routePolyline?.points ? decodePolyline(route.routePolyline.points) : [];
  if (points.length < 2) return null;
  return {
    order,
    points,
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

// ── The calls ───────────────────────────────────────────────────────────────

const inFlight = new Map<string, Promise<TourPlan | null>>();

/** One `optimizeTours` call; identical concurrent calls (a double-click) share it. */
function solve(start: LatLng, stops: LatLng[], end: LatLng | null, keepOrder: boolean): Promise<TourPlan | null> {
  const key = JSON.stringify([keepOrder, start.lat, start.lng, end?.lat, end?.lng, stops.map((s) => [s.lat, s.lng])]);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const call = send(buildTourRequest(start, stops, end, new Date(), keepOrder), stops.length).finally(() =>
    inFlight.delete(key),
  );
  inFlight.set(key, call);
  return call;
}

async function send(body: object, count: number): Promise<TourPlan | null> {
  if (!isConfigured()) throw new RoutingUnavailableError('Route optimisation is not configured');
  chargeRoutingCall();
  const post = async () =>
    fetch(`${OPTIMIZE_URL}/${encodeURIComponent(projectId())}:optimizeTours`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  let res: Response;
  try {
    res = await post();
    if (res.status === 401) {
      token = null; // revoked or expired early — sign in once more
      res = await post();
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
  return parseTour(await res.json(), count);
}

/**
 * The fastest order to visit `stops` leaving `start` now, with its line. Throws
 * `RoutingUnavailableError` when unconfigured, over budget, unreachable or refused; null
 * when Google planned nothing usable.
 */
export function optimiseTour(start: LatLng, stops: LatLng[], end: LatLng | null): Promise<TourPlan | null> {
  return solve(start, stops, end, false);
}

/** The line, km and time for visiting `stops` in exactly the order given. Same errors. */
export function fixedTour(start: LatLng, stops: LatLng[], end: LatLng | null): Promise<TourPlan | null> {
  return solve(start, stops, end, true);
}
