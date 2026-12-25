/**
 * Google Route Optimization (`optimizeTours`) — the engine for planned routes.
 *
 * One API answers both of a planned route's questions:
 * - `optimiseTour` — the fastest visiting order by driving time, and its road line.
 * - `fixedTour` — the road line, km and time for an order the operator chose. Same call, with
 *   that order injected as a constraint (`RELAX_VISIT_TIMES_AFTER_THRESHOLD` from visit 0: the
 *   sequence is kept, only the times are worked out).
 *
 * Deliberately basic: traffic, no toll roads, minimise driving time. A stop may carry a
 * "deliver before", sent as a SOFT deadline: arriving late costs far more than driving, but a
 * stop is never left out for it. No time at stops, no capacity, and no stop limit of ours —
 * Google gets longer to answer as the route grows (`solveSeconds`). The line comes back whole.
 * The end stays open unless the route names one.
 *
 * Auth is a service account (OAuth 2 JWT bearer), not the Routes API key:
 * `GOOGLE_APPLICATION_CREDENTIALS` (path to the JSON key) + `GOOGLE_CLOUD_PROJECT`
 * (else the key's own `project_id`). Google charges per stop, so the daily limit counts stops
 * (`ROUTE_OPTIMIZATION_DAILY_STOPS`), apart from the Routes client's budget of calls. Every
 * failure surfaces as `RoutingUnavailableError`, like the Routes client.
 */
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';
import { env } from '../../config/env.js';
import { businessDate } from '../../utils/businessTime.js';
import type { LatLng } from '../../utils/geo.js';
import { RoutingUnavailableError, seconds } from './routing.google.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const OPTIMIZE_URL = 'https://routeoptimization.googleapis.com/v1/projects';
/** Planning horizon: every arrival and deadline must fall inside it. */
const HORIZON_MS = 48 * 3600_000;
/** A very long route needs more than 48 h of driving; short of room, Google leaves stops out. */
const HORIZON_PER_STOP_MS = 10 * 60_000;
/** Cost of an hour late, against 1 for an hour of driving: one minute late outweighs 16 h. */
const LATE_COST_PER_HOUR = 1_000;

/** How long Google may search, by route size (it usually stops well before). */
export function solveSeconds(stops: number): number {
  if (stops <= 100) return 30;
  return stops <= 1_000 ? 45 : 120;
}

export interface TourPlan {
  /** Indices into the `stops` passed in, in visiting order. Always a full permutation. */
  order: number[];
  /** The road line, `[lat, lng]` pairs, start → last stop (→ end). */
  points: [number, number][];
  /** Driving only: metres and seconds. */
  distanceM: number;
  durationS: number;
  /** When each stop is reached, by its index in `stops`: driving time only. Null for `unplaced`. */
  arrivals: (Date | null)[];
  /** Indices of the stops Google left out. They are last in `order`, never dropped. */
  unplaced: number[];
}

export interface TourOptions {
  /** Leave at this time instead of now. Ignored when it is already past. */
  departAt?: Date | null;
  /** "Deliver before" per stop, same order as `stops`. Absent = fastest route. */
  deadlines?: (Date | null)[] | null;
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
 * The `optimizeTours` body for one vehicle leaving `start` at `departAt`: one delivery per
 * stop (label = its index), traffic, no tolls, cost = driving time. No `endWaypoint` unless
 * the route names an End. `keepOrder` pins the visits to the order given.
 *
 * The departure is pinned: left free, Google may start the van later at no cost, and every
 * arrival time read back would be later than the driver's. Google refuses a deadline outside
 * the horizon, so one already passed is sent as the start time (the stop then goes as early
 * as it can) and one beyond the end is left out.
 */
export function buildTourRequest(
  start: LatLng,
  stops: LatLng[],
  end: LatLng | null,
  departAt: Date,
  keepOrder = false,
  deadlines: (Date | null)[] | null = null,
) {
  const startMs = Math.floor(departAt.getTime() / 1000) * 1000;
  const endMs = startMs + Math.max(HORIZON_MS, stops.length * HORIZON_PER_STOP_MS);
  const timeWindows = (due: Date | null | undefined) =>
    due && due.getTime() <= endMs
      ? {
          timeWindows: [
            {
              softEndTime: rfc3339(Math.max(due.getTime(), startMs)),
              costPerHourAfterSoftEndTime: LATE_COST_PER_HOUR,
            },
          ],
        }
      : {};
  return {
    considerRoadTraffic: true,
    populatePolylines: true,
    timeout: `${solveSeconds(stops.length)}s`,
    model: {
      globalStartTime: rfc3339(startMs),
      globalEndTime: rfc3339(endMs),
      vehicles: [
        {
          startWaypoint: waypoint(start),
          startTimeWindows: [{ startTime: rfc3339(startMs), endTime: rfc3339(startMs) }],
          ...(end ? { endWaypoint: waypoint(end) } : {}),
          routeModifiers: { avoidTolls: true },
          costPerHour: 1,
        },
      ],
      shipments: stops.map((s, i) => ({
        label: String(i),
        deliveries: [{ arrivalWaypoint: waypoint(s), ...timeWindows(deadlines?.[i]) }],
      })),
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
    visits?: Array<{ shipmentIndex?: number; startTime?: string }>;
    routePolyline?: { points?: string };
    metrics?: { travelDistanceMeters?: number; travelDuration?: string };
  }>;
}

/**
 * The visiting order, arrival times, line and totals from a response. `shipmentIndex` 0 is
 * OMITTED from the JSON (proto3 default), so a missing index means 0. A stop the solver skipped
 * is appended at the end rather than dropped, and listed in `unplaced`. Null when nothing was
 * visited or no line came back.
 */
export function parseTour(body: unknown, count: number): TourPlan | null {
  const route = (body as TourResponse | null)?.routes?.[0];
  const visits = route?.visits ?? [];
  if (count > 0 && visits.length === 0) return null;
  const seen = new Set<number>();
  const order: number[] = [];
  const arrivals: (Date | null)[] = Array.from({ length: count }, () => null);
  for (const v of visits) {
    const i = v.shipmentIndex ?? 0;
    if (Number.isInteger(i) && i >= 0 && i < count && !seen.has(i)) {
      seen.add(i);
      order.push(i);
      const at = Date.parse(v.startTime ?? '');
      if (!Number.isNaN(at)) arrivals[i] = new Date(at);
    }
  }
  const unplaced = arrivals.map((_, i) => i).filter((i) => !seen.has(i));
  order.push(...unplaced);
  const points = route?.routePolyline?.points ? decodePolyline(route.routePolyline.points) : [];
  if (points.length < 2) return null;
  return {
    order,
    points,
    distanceM: route?.metrics?.travelDistanceMeters ?? 0,
    durationS: seconds(route?.metrics?.travelDuration),
    arrivals,
    unplaced,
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

/**
 * A business day's stops, counted in process — a circuit breaker like the Routes client's
 * budget, not a billing guarantee. Stops and not calls, because Google charges per stop.
 */
let stopsOn = '';
let stopsSent = 0;

function chargeStops(count: number): void {
  const today = businessDate(new Date());
  if (today !== stopsOn) {
    stopsOn = today;
    stopsSent = 0;
  }
  if (stopsSent + count > env.ROUTE_OPTIMIZATION_DAILY_STOPS) {
    throw new RoutingUnavailableError(
      `Route planning limit for today is reached (${env.ROUTE_OPTIMIZATION_DAILY_STOPS} stops)`,
      undefined,
      'BUDGET',
    );
  }
  stopsSent += count;
}

const inFlight = new Map<string, Promise<TourPlan | null>>();

/**
 * One `optimizeTours` call; identical concurrent calls (a double-click) share it. Other
 * deadlines or another future departure make another call, but leaving now is always the same
 * "now": two clicks are never in the same millisecond.
 */
function solve(
  start: LatLng,
  stops: LatLng[],
  end: LatLng | null,
  keepOrder: boolean,
  { departAt, deadlines = null }: TourOptions,
): Promise<TourPlan | null> {
  const now = new Date();
  const later = departAt && departAt > now ? departAt : null;
  const key = JSON.stringify([
    keepOrder,
    start.lat,
    start.lng,
    end?.lat,
    end?.lng,
    stops.map((s) => [s.lat, s.lng]),
    later,
    deadlines,
  ]);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const body = buildTourRequest(start, stops, end, later ?? now, keepOrder, deadlines);
  const call = send(body, stops.length).finally(() => inFlight.delete(key));
  inFlight.set(key, call);
  return call;
}

async function send(body: object, count: number): Promise<TourPlan | null> {
  if (!isConfigured()) throw new RoutingUnavailableError('Route optimisation is not configured');
  // Before counting: no stop reaches Google when the sign-in fails.
  await accessToken();
  chargeStops(count);
  const solveS = solveSeconds(count);
  const post = async () =>
    fetch(`${OPTIMIZE_URL}/${encodeURIComponent(projectId())}:optimizeTours`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await accessToken()}`,
        'content-type': 'application/json',
        // Google cuts a request off after 60 s unless a longer deadline is asked for.
        ...(solveS >= 60 ? { 'x-server-timeout': String(solveS + 10) } : {}),
      },
      body: JSON.stringify(body),
      // Our own wait for the reply: the search limit plus the network.
      signal: AbortSignal.timeout((solveS + 15) * 1000),
    });

  let res: Response;
  let reply: unknown = null;
  try {
    res = await post();
    if (res.status === 401) {
      token = null; // revoked or expired early — sign in once more
      res = await post();
    }
    // Inside the try: on a big route the wait can also run out while the body is still arriving.
    if (res.ok) reply = await res.json();
  } catch (err) {
    if (err instanceof RoutingUnavailableError) throw err;
    if ((err as Error).name === 'TimeoutError') {
      throw new RoutingUnavailableError('Route optimisation ran out of time', err, 'TIMEOUT');
    }
    throw new RoutingUnavailableError('Route optimisation is unreachable', err);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    console.error('[route-optimization] optimizeTours', res.status, detail.slice(0, 300));
    throw new RoutingUnavailableError(
      `Route optimisation failed (${res.status})`,
      undefined,
      res.status === 504 ? 'TIMEOUT' : undefined,
    );
  }
  return parseTour(reply, count);
}

/**
 * The best order to visit `stops`, with its line and arrival times. With `deadlines`, meeting
 * them comes first and driving time second; without, driving time alone. Throws
 * `RoutingUnavailableError` when unconfigured, over the daily limit, out of time, unreachable
 * or refused; null when Google planned nothing usable.
 */
export function optimiseTour(
  start: LatLng,
  stops: LatLng[],
  end: LatLng | null,
  options: TourOptions = {},
): Promise<TourPlan | null> {
  return solve(start, stops, end, false, options);
}

/** The line, km, time and arrivals for visiting `stops` in exactly the order given. Same errors. */
export function fixedTour(
  start: LatLng,
  stops: LatLng[],
  end: LatLng | null,
  options: Pick<TourOptions, 'departAt'> = {},
): Promise<TourPlan | null> {
  return solve(start, stops, end, true, options);
}
