import { describe, it, expect } from 'vitest';
import { arrivalVerdict, formatDistance } from '../src/utils/geo.js';

// Pure: no database, no env. 1° of latitude ≈ 111,195 m.
const STOP = { lat: 43.6532, lng: -79.3832 };
const NOW = new Date('2026-12-09T15:00:00Z');
const M_PER_DEG_LAT = 111_195;

function fixAt(metresNorth: number, opts: { accuracyM?: number | null; ageS?: number } = {}) {
  return {
    lat: STOP.lat + metresNorth / M_PER_DEG_LAT,
    lng: STOP.lng,
    accuracyM: opts.accuracyM ?? null,
    recordedAt: new Date(NOW.getTime() - (opts.ageS ?? 10) * 1000),
  };
}

const base = { stop: STOP, now: NOW, radiusM: 300, maxAgeS: 120 };

describe('arrivalVerdict', () => {
  it('allows a fresh fix inside the radius', () => {
    const v = arrivalVerdict({ ...base, fix: fixAt(120, { accuracyM: 15 }) });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.distanceM).toBeGreaterThan(115);
      expect(v.distanceM).toBeLessThan(125);
      expect(v.accuracyM).toBe(15);
    }
  });

  it('refuses a fix outside the radius with distance and allowance', () => {
    const v = arrivalVerdict({ ...base, fix: fixAt(1400) });
    expect(v).toMatchObject({ ok: false, reason: 'TOO_FAR', allowedM: 300 });
    if (!v.ok && v.reason === 'TOO_FAR') expect(Math.round(v.distanceM / 100)).toBe(14);
  });

  it('adds the fix accuracy as benefit of the doubt, capped at 100 m', () => {
    expect(arrivalVerdict({ ...base, fix: fixAt(340, { accuracyM: 50 }) }).ok).toBe(true);
    const v = arrivalVerdict({ ...base, fix: fixAt(450, { accuracyM: 400 }) });
    expect(v).toMatchObject({ ok: false, reason: 'TOO_FAR', allowedM: 400 });
  });

  it('never allows more than 500 m', () => {
    const v = arrivalVerdict({ ...base, radiusM: 450, fix: fixAt(520, { accuracyM: 100 }) });
    expect(v).toMatchObject({ ok: false, reason: 'TOO_FAR', allowedM: 500 });
  });

  it('is NO_FIX when there is no fix or it is stale', () => {
    expect(arrivalVerdict({ ...base, fix: null })).toEqual({ ok: false, reason: 'NO_FIX' });
    expect(arrivalVerdict({ ...base, fix: fixAt(10, { ageS: 121 }) })).toEqual({
      ok: false,
      reason: 'NO_FIX',
    });
    expect(arrivalVerdict({ ...base, fix: fixAt(10, { ageS: 120 }) }).ok).toBe(true);
  });

  it('is NO_PIN when the stop has no usable coordinate', () => {
    const fix = fixAt(10);
    expect(arrivalVerdict({ ...base, stop: null, fix })).toEqual({ ok: false, reason: 'NO_PIN' });
    expect(arrivalVerdict({ ...base, stop: { lat: null, lng: null }, fix })).toEqual({
      ok: false,
      reason: 'NO_PIN',
    });
    expect(arrivalVerdict({ ...base, stop: { lat: 0, lng: 0 }, fix })).toEqual({
      ok: false,
      reason: 'NO_PIN',
    });
    // NO_PIN wins over NO_FIX: dispatch is the answer either way, the pin is the cause.
    expect(arrivalVerdict({ ...base, stop: null, fix: null })).toEqual({
      ok: false,
      reason: 'NO_PIN',
    });
  });
});

describe('formatDistance', () => {
  it('uses metres under a kilometre and km with one decimal above', () => {
    expect(formatDistance(449.6)).toBe('450 m');
    expect(formatDistance(999)).toBe('999 m');
    expect(formatDistance(1000)).toBe('1.0 km');
    expect(formatDistance(1412)).toBe('1.4 km');
  });
});
