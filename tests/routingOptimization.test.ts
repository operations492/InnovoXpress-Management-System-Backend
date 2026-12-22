// Database-free: the pure request/response helpers of the Route Optimization client.
import { describe, expect, it } from 'vitest';
import { buildTourRequest, decodePolyline, parseTour } from '../src/modules/routing/routing.optimization.js';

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

  it('keeps to the basics: live traffic, no tolls, driving time, the line', () => {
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
});

describe('parseTour', () => {
  it('reads an omitted shipmentIndex as 0 and appends skipped stops instead of dropping them', () => {
    const plan = parseTour(
      {
        routes: [
          {
            visits: [{}, { shipmentIndex: 2 }],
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
    });
  });

  it('is null when nothing was visited or no line came back', () => {
    expect(parseTour({ routes: [{ visits: [] }] }, 2)).toBeNull();
    expect(parseTour({}, 2)).toBeNull();
    expect(parseTour({ routes: [{ visits: [{}, { shipmentIndex: 1 }] }] }, 2)).toBeNull();
  });
});
