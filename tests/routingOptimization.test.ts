// Database-free: the pure request/response helpers of the Route Optimization client.
import { describe, expect, it } from 'vitest';
import { buildTourRequest, decodePolyline, parseTour } from '../src/modules/routing/routing.optimization.js';

const START = { lat: 43.7315, lng: -79.7624 };
const NOW = new Date('2026-12-22T15:30:12.345Z');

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
  const stops = [
    { lat: 43.71, lng: -79.73, deliverBefore: new Date('2026-12-22T18:00:00Z') },
    { lat: 43.69, lng: -79.76, deliverBefore: new Date('2026-12-22T10:00:00Z') }, // already late
    { lat: 43.68, lng: -79.75, deliverBefore: new Date('2027-01-30T10:00:00Z') }, // beyond horizon
    { lat: 43.67, lng: -79.74 }, // no deadline
  ];
  const body = buildTourRequest(START, stops, null, NOW);
  const windows = body.model.shipments.map((s) => s.deliveries[0]!.timeWindows);

  it('uses whole-second timestamps (the API refuses fractional ones)', () => {
    expect(body.model.globalStartTime).toBe('2026-12-22T15:30:12Z');
    expect(body.model.globalEndTime).toBe('2026-12-24T15:30:12Z');
  });

  it('makes each deadline soft, clamps a past one to now, and drops one past the horizon', () => {
    expect(windows[0]).toEqual([{ softEndTime: '2026-12-22T18:00:00Z', costPerHourAfterSoftEndTime: 10 }]);
    expect(windows[1]![0]!.softEndTime).toBe('2026-12-22T15:30:12Z');
    expect(windows[2]).toBeUndefined();
    expect(windows[3]).toBeUndefined();
  });

  it('labels shipments by index, avoids tolls, uses traffic and asks for the line', () => {
    expect(body.model.shipments.map((s) => s.label)).toEqual(['0', '1', '2', '3']);
    expect(body.model.vehicles[0]!.routeModifiers).toEqual({ avoidTolls: true });
    expect(body.considerRoadTraffic).toBe(true);
    expect(body.populatePolylines).toBe(true);
  });

  it('leaves the end open unless the route names one', () => {
    expect(body.model.vehicles[0]).not.toHaveProperty('endWaypoint');
    const withEnd = buildTourRequest(START, stops, { lat: 43.6, lng: -79.6 }, NOW);
    expect(withEnd.model.vehicles[0]).toHaveProperty('endWaypoint');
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

  it('is null when the solver visited nothing', () => {
    expect(parseTour({ routes: [{ visits: [] }] }, 2)).toBeNull();
    expect(parseTour({}, 2)).toBeNull();
  });
});
