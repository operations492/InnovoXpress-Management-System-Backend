// Database-free, and Google is never called: the request/response helpers of the Route
// Optimization client, then its calls against a stubbed `fetch`.
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTourRequest,
  decodePolyline,
  parseTour,
  solveSeconds,
} from '../src/modules/routing/routing.optimization.js';

const START = { lat: 43.7315, lng: -79.7624 };
const NOW = new Date('2026-12-22T15:30:12.345Z');
const STOPS = [
  { lat: 43.71, lng: -79.73 },
  { lat: 43.69, lng: -79.76 },
  { lat: 43.67, lng: -79.74 },
];

describe('decodePolyline', () => {
  it('decodes Google’s documented example to [lat, lng]', () => {
    expect(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@')).toEqual([
      [38.5, -120.2],
      [40.7, -120.95],
      [43.252, -126.453],
    ]);
  });

  it('returns nothing for an empty string', () => {
    expect(decodePolyline('')).toEqual([]);
  });
});

describe('buildTourRequest', () => {
  const body = buildTourRequest(START, STOPS, null, NOW);

  it('uses whole-second timestamps (the API refuses fractional ones)', () => {
    expect(body.model.globalStartTime).toBe('2026-12-22T15:30:12Z');
    expect(body.model.globalEndTime).toBe('2026-12-24T15:30:12Z');
  });

  it('keeps to the basics: traffic, no tolls, driving time, the line', () => {
    expect(body.considerRoadTraffic).toBe(true);
    expect(body.populatePolylines).toBe(true);
    expect(body.model.vehicles[0]).toMatchObject({ routeModifiers: { avoidTolls: true }, costPerHour: 1 });
    expect(body.model.shipments.map((s) => s.label)).toEqual(['0', '1', '2']);
    for (const s of body.model.shipments) expect(Object.keys(s.deliveries[0]!)).toEqual(['arrivalWaypoint']);
  });

  it('leaves the end open unless the route names one', () => {
    expect(body.model.vehicles[0]).not.toHaveProperty('endWaypoint');
    expect(buildTourRequest(START, STOPS, { lat: 43.6, lng: -79.6 }, NOW).model.vehicles[0]).toHaveProperty(
      'endWaypoint',
    );
  });

  it('is free to reorder unless asked to keep the order', () => {
    expect(body).not.toHaveProperty('injectedSolutionConstraint');
    const fixed = buildTourRequest(START, STOPS, null, NOW, true);
    expect(fixed.injectedSolutionConstraint).toEqual({
      routes: [{ vehicleIndex: 0, visits: [{ shipmentIndex: 0 }, { shipmentIndex: 1 }, { shipmentIndex: 2 }] }],
      constraintRelaxations: [
        { relaxations: [{ level: 'RELAX_VISIT_TIMES_AFTER_THRESHOLD', thresholdVisitCount: 0 }] },
      ],
    });
  });

  it('pins the departure, or a van that leaves hours later would cost the same', () => {
    const leaves = [{ startTime: '2026-12-22T15:30:12Z', endTime: '2026-12-22T15:30:12Z' }];
    expect(body.model.vehicles[0]).toMatchObject({ startTimeWindows: leaves });
    expect(buildTourRequest(START, STOPS, null, NOW, true).model.vehicles[0]).toMatchObject({
      startTimeWindows: leaves,
    });
  });

  it('gives a long route a longer period: Google leaves out stops that do not fit', () => {
    const endFor = (n: number) =>
      buildTourRequest(START, Array.from({ length: n }, () => STOPS[0]!), null, NOW).model.globalEndTime;
    expect(endFor(288)).toBe('2026-12-24T15:30:12Z');
    expect(endFor(600)).toBe('2026-12-26T19:30:12Z'); // 600 x 10 min
  });

  it('asks Google to search longer as the route grows', () => {
    expect([1, 100, 101, 1000, 1001].map(solveSeconds)).toEqual([30, 30, 45, 45, 120]);
    expect(body.timeout).toBe('30s');
    expect(buildTourRequest(START, Array.from({ length: 101 }, () => STOPS[0]!), null, NOW).timeout).toBe('45s');
  });
});

describe('buildTourRequest with deadlines', () => {
  /** The time windows of each stop, for these deadlines. */
  const windows = (deadlines: (Date | null)[], stops = STOPS) =>
    buildTourRequest(START, stops, null, NOW, false, deadlines).model.shipments.map(
      (s) => (s.deliveries[0] as { timeWindows?: unknown[] }).timeWindows,
    );
  const soft = (softEndTime: string) => [{ softEndTime, costPerHourAfterSoftEndTime: 1000 }];

  it('sends a deadline as soft, so a stop is late rather than left out', () => {
    expect(windows([new Date('2026-12-22T17:00:00Z'), null, null])).toEqual([
      soft('2026-12-22T17:00:00Z'),
      undefined,
      undefined,
    ]);
  });

  it('sends a passed deadline as the start time: that stop goes as early as it can', () => {
    expect(windows([new Date('2026-12-20T09:00:00Z'), new Date('2026-12-22T15:30:12.100Z'), null])).toEqual([
      soft('2026-12-22T15:30:12Z'),
      soft('2026-12-22T15:30:12Z'),
      undefined,
    ]);
  });

  it('leaves out a deadline beyond the planning period, which Google would refuse', () => {
    expect(
      windows([new Date('2026-12-24T15:30:12Z'), new Date('2026-12-24T15:30:13Z'), new Date('2027-01-05T09:00:00Z')]),
    ).toEqual([soft('2026-12-24T15:30:12Z'), undefined, undefined]);
  });

  it('measures "passed" and "beyond" from the departure, not from now', () => {
    const tomorrow = new Date('2026-12-23T14:00:00Z');
    const [a, b] = buildTourRequest(START, STOPS, null, tomorrow, false, [
      new Date('2026-12-23T09:00:00Z'),
      new Date('2026-12-25T13:59:00Z'),
      null,
    ]).model.shipments.map((s) => s.deliveries[0]);
    expect(a).toMatchObject({ timeWindows: soft('2026-12-23T14:00:00Z') });
    expect(b).toMatchObject({ timeWindows: soft('2026-12-25T13:59:00Z') });
  });

  it('keeps each deadline with its own stop, also for several at one address', () => {
    const [here, there] = [STOPS[0]!, STOPS[1]!];
    expect(
      windows([new Date('2026-12-22T21:00:00Z'), null, new Date('2026-12-22T16:00:00Z')], [here, there, here]),
    ).toEqual([soft('2026-12-22T21:00:00Z'), undefined, soft('2026-12-22T16:00:00Z')]);
  });
});

describe('parseTour', () => {
  it('reads an omitted shipmentIndex as 0 and appends skipped stops instead of dropping them', () => {
    const plan = parseTour(
      {
        routes: [
          {
            visits: [{ startTime: '2026-12-22T15:40:00Z' }, { shipmentIndex: 2, startTime: '2026-12-22T15:55:30Z' }],
            routePolyline: { points: '_p~iF~ps|U_ulLnnqC' },
            metrics: { travelDistanceMeters: 9009, travelDuration: '922s' },
          },
        ],
      },
      3,
    );
    expect(plan).toEqual({
      order: [0, 2, 1],
      points: [
        [38.5, -120.2],
        [40.7, -120.95],
      ],
      distanceM: 9009,
      durationS: 922,
      // By stop, not in visiting order; the one Google left out has none and is named.
      arrivals: [new Date('2026-12-22T15:40:00Z'), null, new Date('2026-12-22T15:55:30Z')],
      unplaced: [1],
    });
  });

  it('puts each arrival with its stop whatever the visiting order, and survives a missing time', () => {
    const plan = parseTour(
      {
        routes: [
          {
            visits: [
              { shipmentIndex: 2, startTime: '2026-12-22T15:40:00Z' },
              { startTime: '2026-12-22T15:50:00Z' },
              { shipmentIndex: 1 },
            ],
            routePolyline: { points: '_p~iF~ps|U_ulLnnqC' },
          },
        ],
      },
      3,
    );
    expect(plan).toMatchObject({
      order: [2, 0, 1],
      arrivals: [new Date('2026-12-22T15:50:00Z'), null, new Date('2026-12-22T15:40:00Z')],
      unplaced: [], // visited, only without a time
    });
  });

  it('is null when nothing was visited or no line came back', () => {
    expect(parseTour({ routes: [{ visits: [] }] }, 2)).toBeNull();
    expect(parseTour({}, 2)).toBeNull();
    expect(parseTour({ routes: [{ visits: [{}, { shipmentIndex: 1 }] }] }, 2)).toBeNull();
  });
});

describe('the calls', () => {
  interface Sent {
    headers: Record<string, string>;
    waitMs: number;
    body: ReturnType<typeof buildTourRequest>;
  }
  type Client = typeof import('../src/modules/routing/routing.optimization.js');

  let dir = '';
  let keyFile = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tour-'));
    keyFile = join(dir, 'account.json');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const private_key = privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeFileSync(keyFile, JSON.stringify({ client_email: 'planner@test.local', private_key, project_id: 'test' }));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  let client: Client;
  let sent: Sent[];
  /** What Google does with the next requests. */
  let answer: (body: Sent['body']) => Response | Promise<Response>;
  let dailyStops: (n: number) => void;
  const signedIn = () => Response.json({ access_token: 'fake' });
  let signIn: () => Response;

  /** Every stop in the order sent, ten minutes apart. */
  const planned = (body: Sent['body']) =>
    Response.json({
      routes: [
        {
          visits: body.model.shipments.map((_, i) => ({
            shipmentIndex: i,
            startTime: new Date(Date.parse(body.model.globalStartTime) + (i + 1) * 600_000).toISOString(),
          })),
          routePolyline: { points: '_p~iF~ps|U_ulLnnqC' },
        },
      ],
    });
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ lat: 43 + i / 10_000, lng: -79 }));

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    vi.resetModules(); // a fresh daily count, token and list of open calls for every test
    const { env } = await import('../src/config/env.js');
    env.GOOGLE_APPLICATION_CREDENTIALS = keyFile;
    env.GOOGLE_CLOUD_PROJECT = '';
    dailyStops = (n) => {
      env.ROUTE_OPTIMIZATION_DAILY_STOPS = n;
    };
    dailyStops(10_000);
    client = await import('../src/modules/routing/routing.optimization.js');

    sent = [];
    answer = planned;
    signIn = signedIn;
    const waits = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url === 'https://oauth2.googleapis.com/token') return signIn();
      const body = JSON.parse(init.body as string) as Sent['body'];
      sent.push({ headers: init.headers as Record<string, string>, waitMs: waits.mock.lastCall![0], body });
      return answer(body);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('leaves now, or later when the pickup opens later, and reads the arrivals back', async () => {
    const opens = new Date('2026-12-23T14:00:00Z');
    const plan = await client.optimiseTour(START, STOPS, null, { departAt: opens });
    await client.optimiseTour(START, STOPS, null, { departAt: new Date('2026-12-22T09:00:00Z') });
    await client.optimiseTour(START, STOPS, null);
    await client.fixedTour(START, STOPS, null, { departAt: opens });
    expect(sent.map((s) => s.body.model.globalStartTime)).toEqual([
      '2026-12-23T14:00:00Z',
      '2026-12-22T15:30:12Z',
      '2026-12-22T15:30:12Z',
      '2026-12-23T14:00:00Z',
    ]);
    expect(plan!.arrivals).toEqual([
      new Date('2026-12-23T14:10:00Z'),
      new Date('2026-12-23T14:20:00Z'),
      new Date('2026-12-23T14:30:00Z'),
    ]);
    expect(plan!.unplaced).toEqual([]);
  });

  it('sends deadlines only when it is given them', async () => {
    const due = new Date('2026-12-22T17:00:00Z');
    await client.optimiseTour(START, STOPS, null, { deadlines: [null, due, null] });
    await client.optimiseTour(START, STOPS, null);
    const windows = sent.map((s) => s.body.model.shipments.map((x) => 'timeWindows' in x.deliveries[0]!));
    expect(windows).toEqual([
      [false, true, false],
      [false, false, false],
    ]);
  });

  it('shares one call between two clicks a moment apart', async () => {
    const ask = () =>
      client.optimiseTour(START, STOPS, null, { deadlines: [new Date('2026-12-22T17:00:00Z'), null, null] });
    const first = ask();
    vi.setSystemTime(NOW.getTime() + 40);
    const second = ask();
    expect(await second).toBe(await first);
    expect(sent).toHaveLength(1);
    await ask(); // finished: the next click asks again, traffic has moved on
    expect(sent).toHaveLength(2);
  });

  it('never shares an answer between other deadlines, departures or a fixed order', async () => {
    const at = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
    const answers = await Promise.all([
      client.optimiseTour(START, STOPS, null),
      client.optimiseTour(START, STOPS, null, { deadlines: [at(1), null, null] }),
      client.optimiseTour(START, STOPS, null, { deadlines: [at(2), null, null] }),
      client.optimiseTour(START, STOPS, null, { deadlines: [null, at(1), null] }),
      client.optimiseTour(START, STOPS, null, { departAt: at(1) }),
      client.fixedTour(START, STOPS, null),
    ]);
    expect(sent).toHaveLength(6);
    expect(new Set(answers).size).toBe(6);
  });

  it('counts stops, not calls, against the daily limit, and starts again the next day', async () => {
    dailyStops(7);
    await client.optimiseTour(START, STOPS, null);
    await client.fixedTour(START, STOPS, null);
    await expect(client.optimiseTour(START, STOPS, null)).rejects.toMatchObject({
      name: 'RoutingUnavailableError',
      reason: 'BUDGET',
    });
    expect(sent).toHaveLength(2); // refused before Google is asked
    await client.optimiseTour(START, STOPS.slice(0, 1), null); // the seventh stop still fits

    // The business day turns at midnight in Toronto, not at midnight UTC.
    vi.setSystemTime(new Date('2026-12-23T01:00:00Z'));
    await expect(client.optimiseTour(START, STOPS, null)).rejects.toMatchObject({ reason: 'BUDGET' });
    vi.setSystemTime(new Date('2026-12-23T05:00:00Z'));
    await expect(client.optimiseTour(START, STOPS, null)).resolves.not.toBeNull();
  });

  it('counts nothing while Google cannot be signed in to: no stop reached it', async () => {
    dailyStops(4);
    signIn = () => new Response('', { status: 503 });
    for (let i = 0; i < 5; i++) {
      const err = await client.optimiseTour(START, STOPS, null).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: 'RoutingUnavailableError' });
      expect((err as { reason?: string }).reason).toBeUndefined();
    }
    signIn = signedIn;
    await expect(client.optimiseTour(START, STOPS, null)).resolves.not.toBeNull();
    // It counts from here on, also for a token that was still good.
    await expect(client.optimiseTour(START, STOPS, null)).rejects.toMatchObject({ reason: 'BUDGET' });
    expect(sent).toHaveLength(1);
  });

  it('lets two requests at once pass the limit only as far as it goes', async () => {
    dailyStops(4);
    const both = await Promise.allSettled([
      client.optimiseTour(START, STOPS, null),
      client.fixedTour(START, STOPS, null),
    ]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  });

  it('waits longer for a big route, and asks Google for more than its 60 s only above 1,000 stops', async () => {
    for (const n of [100, 101, 1000, 1001]) await client.optimiseTour(START, many(n), null);
    expect(sent.map((s) => [s.body.timeout, s.waitMs, s.headers['x-server-timeout']])).toEqual([
      ['30s', 45_000, undefined],
      ['45s', 60_000, undefined],
      ['45s', 60_000, undefined],
      ['120s', 135_000, '130'],
    ]);
  });

  it('says when it ran out of time: no answer, an answer cut off halfway, or Google giving up', async () => {
    const late = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const halfway = () => new Response(new ReadableStream({ pull: (c) => c.error(late()) }), { status: 200 });
    for (const outcome of [() => Promise.reject(late()), halfway, () => new Response('', { status: 504 })]) {
      answer = outcome;
      await expect(client.optimiseTour(START, STOPS, null)).rejects.toMatchObject({
        name: 'RoutingUnavailableError',
        reason: 'TIMEOUT',
      });
    }
  });

  it('gives an outage no reason of its own, and an unreadable answer is an outage too', async () => {
    const outcomes = [
      () => Promise.reject(new TypeError('fetch failed')),
      () => new Response('', { status: 500 }),
      () => new Response('<html>', { status: 200 }),
    ];
    for (const outcome of outcomes) {
      answer = outcome;
      const err = await client.optimiseTour(START, STOPS, null).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: 'RoutingUnavailableError' });
      expect((err as { reason?: string }).reason).toBeUndefined();
    }
  });
});
