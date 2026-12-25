import { describe, expect, it } from 'vitest';
import {
  UPGRADE_REQUIRED,
  compareVersions,
  driverAppVersionError,
  parseVersion,
  showsSeveralRoutes,
} from '../src/utils/appVersion.js';

/** Pure — no database, no Supabase. */
describe('parseVersion', () => {
  it('reads dotted whole numbers', () => {
    expect(parseVersion('1.10.2')).toEqual([1, 10, 2]);
    expect(parseVersion(' 2 ')).toEqual([2]);
  });
  it('rejects anything else', () => {
    for (const bad of [undefined, null, '', 'abc', '1.0.0-beta', '1..2', 'v1.0']) {
      expect(parseVersion(bad)).toBeNull();
    }
  });
});

describe('compareVersions', () => {
  it('compares numerically, part by part', () => {
    expect(compareVersions([1, 10], [1, 9])).toBe(1);
    expect(compareVersions([1, 0, 9], [1, 1])).toBe(-1);
    expect(compareVersions([1, 1], [1, 1, 0])).toBe(0);
  });
});

describe('showsSeveralRoutes', () => {
  it('is true from 1.2.0 on', () => {
    expect(showsSeveralRoutes('1.2.0')).toBe(true);
    expect(showsSeveralRoutes(' 1.2 ')).toBe(true);
    expect(showsSeveralRoutes('1.10.0')).toBe(true);
  });

  it('is false for 1.1.0, which says its version and shows one route', () => {
    expect(showsSeveralRoutes('1.1.0')).toBe(false);
    expect(showsSeveralRoutes('1.1.9')).toBe(false);
  });

  it('is false for the builds from before that, which send nothing', () => {
    expect(showsSeveralRoutes(undefined)).toBe(false);
    expect(showsSeveralRoutes('')).toBe(false);
    expect(showsSeveralRoutes('unknown')).toBe(false);
  });
});

describe('driverAppVersionError', () => {
  it('never checks operators or admins, even with no header', () => {
    expect(driverAppVersionError('operator', undefined, '1.1.0')).toBeNull();
    expect(driverAppVersionError('admin', '0.1', '1.1.0')).toBeNull();
  });

  it('is off when no minimum is configured', () => {
    expect(driverAppVersionError('driver', undefined, '')).toBeNull();
  });

  it('lets a driver at or above the minimum through', () => {
    expect(driverAppVersionError('driver', '1.1.0', '1.1.0')).toBeNull();
    expect(driverAppVersionError('driver', '1.2', '1.1.0')).toBeNull();
  });

  it('refuses an older build with 426 and says what to do', () => {
    const e = driverAppVersionError('driver', '1.0.0', '1.1.0');
    expect(e?.status).toBe(426);
    expect(e?.code).toBe(UPGRADE_REQUIRED);
    expect(e?.message).toMatch(/update/i);
    expect(e?.details).toEqual({ minVersion: '1.1.0', currentVersion: '1.0.0' });
  });

  it('refuses a build that sends no version (every build before the gate)', () => {
    const e = driverAppVersionError('driver', undefined, '1.1.0');
    expect(e?.status).toBe(426);
    expect(e?.details).toEqual({ minVersion: '1.1.0', currentVersion: null });
  });

  it('refuses an unreadable version rather than guessing', () => {
    expect(driverAppVersionError('driver', 'garbage', '1.1.0')?.status).toBe(426);
  });
});
