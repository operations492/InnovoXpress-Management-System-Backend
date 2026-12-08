import { describe, it, expect, vi, beforeEach } from 'vitest';

// The provider and the repository are mocked: nothing here touches the database or Google.
vi.mock('../src/modules/routing/routing.google.js', () => {
  class RoutingUnavailableError extends Error {}
  return { billableDistanceM: vi.fn(), RoutingUnavailableError };
});
vi.mock('../src/modules/consignments/consignments.repository.js', () => ({
  findDistancePins: vi.fn(),
  storeBillableDistance: vi.fn(),
}));

import { billableDistanceM, RoutingUnavailableError } from '../src/modules/routing/routing.google.js';
import * as repo from '../src/modules/consignments/consignments.repository.js';
import { previewBillableDistance } from '../src/modules/consignments/consignments.distance.js';
import { distancePreviewSchema } from '../src/schemas/consignment.schema.js';

const FROM = { lat: 43.589, lng: -79.6441 };
const TO = { lat: 43.6532, lng: -79.3832 };

beforeEach(() => {
  vi.mocked(billableDistanceM).mockReset();
});

describe('previewBillableDistance', () => {
  it('returns the distance in km (2 dp) and whole metres', async () => {
    vi.mocked(billableDistanceM).mockResolvedValue(27_456.7);

    const out = await previewBillableDistance(FROM, TO);

    expect(out).toEqual({ distanceKm: 27.46, distanceM: 27_457, available: true, message: null });
    // Same function and arguments as refreshBillableDistance, so the same cache key.
    expect(billableDistanceM).toHaveBeenCalledWith(FROM, TO);
  });

  it('says so when there is no driving route', async () => {
    vi.mocked(billableDistanceM).mockResolvedValue(null);

    expect(await previewBillableDistance(FROM, TO)).toEqual({
      distanceKm: null,
      distanceM: null,
      available: true,
      message: 'No driving route between these two pins.',
    });
  });

  it('reads as unavailable when the engine is down or over budget', async () => {
    vi.mocked(billableDistanceM).mockRejectedValue(new RoutingUnavailableError('budget spent'));

    expect(await previewBillableDistance(FROM, TO)).toEqual({
      distanceKm: null,
      distanceM: null,
      available: false,
      message: 'Distance is unavailable right now — it will be measured when the order is saved.',
    });
  });

  it('rethrows any other error', async () => {
    vi.mocked(billableDistanceM).mockRejectedValue(new TypeError('boom'));

    await expect(previewBillableDistance(FROM, TO)).rejects.toThrow('boom');
  });

  it('stores nothing', async () => {
    vi.mocked(billableDistanceM).mockResolvedValue(1000);

    await previewBillableDistance(FROM, TO);

    expect(repo.findDistancePins).not.toHaveBeenCalled();
    expect(repo.storeBillableDistance).not.toHaveBeenCalled();
  });
});

describe('distancePreviewSchema', () => {
  it('accepts two pins', () => {
    expect(distancePreviewSchema.safeParse({ from: FROM, to: TO }).success).toBe(true);
  });

  it('requires both coordinates, in range, and no extra keys', () => {
    expect(distancePreviewSchema.safeParse({ from: { lat: 43.5 }, to: TO }).success).toBe(false);
    expect(distancePreviewSchema.safeParse({ from: { lat: 91, lng: 0 }, to: TO }).success).toBe(false);
    expect(distancePreviewSchema.safeParse({ from: FROM, to: { lat: 0, lng: -181 } }).success).toBe(false);
    expect(distancePreviewSchema.safeParse({ from: FROM, to: TO, orderId: 'x' }).success).toBe(false);
  });

  it('never turns an unset pin into a paid lookup at (0, 0)', () => {
    expect(distancePreviewSchema.safeParse({ from: { lat: null, lng: null }, to: TO }).success).toBe(false);
    expect(distancePreviewSchema.safeParse({ from: { lat: '', lng: '' }, to: TO }).success).toBe(false);
    expect(distancePreviewSchema.safeParse({ from: { lat: '43.5', lng: '-79.6' }, to: TO }).success).toBe(false);
    expect(distancePreviewSchema.safeParse({ from: FROM, to: { lat: 0, lng: 0 } }).success).toBe(false);
  });
});
