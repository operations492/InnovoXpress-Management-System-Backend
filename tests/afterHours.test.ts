/**
 * After-hours and waiting rules (pure functions — no database).
 *
 * After hours is entered as the after-hours RANGE itself. It may cross midnight
 * (22:00–08:00): the start minute is after hours, the end minute is not. The
 * weekend can be after hours all day. Times are read on the business clock
 * (America/Toronto by default), so the moments below are written in Toronto
 * winter time (UTC−05:00).
 */
import { describe, expect, it } from 'vitest';
import {
  combinedWait,
  levelAfterHours,
  inAfterHours,
  type HoursWindows,
} from '../src/modules/invoices/pricing.service.js';

// Wed 9 Dec 2026, Sat 12 Dec 2026 (Toronto).
const wed = (hhmm: string) => new Date(`2026-12-09T${hhmm}:00-05:00`);
const sat = (hhmm: string) => new Date(`2026-12-12T${hhmm}:00-05:00`);

const NONE: HoursWindows = {
  weekdayFrom: null,
  weekdayTo: null,
  weekendFrom: null,
  weekendTo: null,
  weekendAllDay: false,
};
const overnight: HoursWindows = { ...NONE, weekdayFrom: '22:00', weekdayTo: '08:00' };

describe('inAfterHours', () => {
  it('runs an overnight range across midnight: start inside, end outside', () => {
    expect(inAfterHours(wed('21:59'), overnight)).toBe(false);
    expect(inAfterHours(wed('22:00'), overnight)).toBe(true);
    expect(inAfterHours(wed('23:30'), overnight)).toBe(true);
    expect(inAfterHours(wed('03:00'), overnight)).toBe(true);
    expect(inAfterHours(wed('07:59'), overnight)).toBe(true);
    expect(inAfterHours(wed('08:00'), overnight)).toBe(false);
    expect(inAfterHours(wed('12:00'), overnight)).toBe(false);
  });

  it('handles a same-day range', () => {
    const lunch: HoursWindows = { ...NONE, weekdayFrom: '12:00', weekdayTo: '13:00' };
    expect(inAfterHours(wed('11:59'), lunch)).toBe(false);
    expect(inAfterHours(wed('12:00'), lunch)).toBe(true);
    expect(inAfterHours(wed('12:59'), lunch)).toBe(true);
    expect(inAfterHours(wed('13:00'), lunch)).toBe(false);
  });

  it('makes the whole weekend after hours with the all-day switch', () => {
    const allWeekend: HoursWindows = { ...overnight, weekendAllDay: true };
    expect(inAfterHours(sat('00:00'), allWeekend)).toBe(true);
    expect(inAfterHours(sat('12:00'), allWeekend)).toBe(true);
    expect(inAfterHours(sat('23:59'), allWeekend)).toBe(true);
    // The weekday range does not leak into Saturday when the weekend has no rule.
    expect(inAfterHours(sat('23:00'), overnight)).toBe(false);
  });

  it('uses the weekend range when all day is off', () => {
    const wk: HoursWindows = { ...NONE, weekendFrom: '18:00', weekendTo: '09:00' };
    expect(inAfterHours(sat('17:59'), wk)).toBe(false);
    expect(inAfterHours(sat('18:00'), wk)).toBe(true);
    expect(inAfterHours(sat('08:59'), wk)).toBe(true);
    expect(inAfterHours(sat('09:00'), wk)).toBe(false);
  });

  it('is never after hours with no range, an empty range, or no time', () => {
    expect(inAfterHours(wed('03:00'), NONE)).toBe(false);
    expect(inAfterHours(wed('10:00'), { ...NONE, weekdayFrom: '10:00', weekdayTo: '10:00' })).toBe(false);
    expect(inAfterHours(null, overnight)).toBe(false);
  });
});

describe('levelAfterHours', () => {
  // The standard times live on the After Hour Charge; a service level on a rate
  // card may set its own. Own times replace the standard ones as a whole.
  const standard: HoursWindows = { ...overnight, weekendAllDay: true };

  it('uses the standard times when the level sets none', () => {
    expect(levelAfterHours(standard, null)).toEqual(standard);
    expect(levelAfterHours(standard, NONE)).toEqual(standard);
  });

  it("uses the level's own times as a whole", () => {
    const own: HoursWindows = { ...NONE, weekdayFrom: '20:00', weekdayTo: '06:00' };
    const eff = levelAfterHours(standard, own);
    expect([eff.weekdayFrom, eff.weekdayTo]).toEqual(['20:00', '06:00']);
    // Not half-and-half: the level set no weekend rule, so its weekend is not after hours.
    expect(eff.weekendAllDay).toBe(false);
    expect(inAfterHours(sat('12:00'), eff)).toBe(false);
    expect(inAfterHours(sat('12:00'), standard)).toBe(true);
  });

  it('counts an all-day weekend alone as own times', () => {
    const own: HoursWindows = { ...NONE, weekendAllDay: true };
    const eff = levelAfterHours({ ...overnight }, own);
    expect(eff.weekendAllDay).toBe(true);
    expect(eff.weekdayFrom).toBeNull();
  });
});

describe('combinedWait', () => {
  it('adds pickup and delivery waits; free minutes come off later, once', () => {
    expect(combinedWait({ pickup: 60, delivery: 40 })).toBe(100);
    expect(combinedWait({ pickup: null, delivery: 40 })).toBe(40);
    expect(combinedWait({ pickup: 25, delivery: null })).toBe(25);
    expect(combinedWait({ pickup: null, delivery: null })).toBeNull();
  });
});
