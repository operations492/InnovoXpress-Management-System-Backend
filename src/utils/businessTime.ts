import { env } from '../config/env.js';

/**
 * Reading moments in the business's own time zone.
 *
 * The database stores MOMENTS (UTC instants), which are the same everywhere.
 * What differs by place is the reading: 22:00Z is 5 PM in Toronto and 3 AM in
 * Karachi. Every rule that cares about the time of day or the calendar date
 * asks this file, in `BUSINESS_TIME_ZONE`, and never the server's own zone,
 * which on a host like Render is UTC and would make "after hours" and "today"
 * five hours wrong.
 *
 * Two kinds of date live in this system and must not be confused:
 *  - a MOMENT (createdAt, deliveredAt, pickupAfter …) is read in the zone;
 *  - a CALENDAR DAY (a rate card's validFrom/validTo, an invoice's date) is a
 *    day, not a moment. It is stored as midnight UTC of that day and read back
 *    with `dayOf`, untouched by any zone: reading it in Toronto would show the
 *    day before.
 */
export const BUSINESS_TIME_ZONE = env.BUSINESS_TIME_ZONE;

const partsFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
});

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface ZonedParts {
  year: number;
  /** 1–12. */
  month: number;
  day: number;
  /** 0–23. */
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
}

/** A moment as the business's clock and calendar show it. */
export function zonedParts(at: Date): ZonedParts {
  const p: Record<string, string> = {};
  for (const { type, value } of partsFormat.formatToParts(at)) p[type] = value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    // Some engines spell midnight "24" even with h23; it is the same hour.
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAY[p.weekday ?? ''] ?? 0,
  };
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** The business calendar day a moment falls on, "YYYY-MM-DD". */
export function businessDate(at: Date): string {
  const p = zonedParts(at);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** How far the zone is from UTC at a moment, in ms (Toronto in winter: −5 h). */
function offsetMs(at: Date): number {
  const p = zonedParts(at);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The moment a business wall-clock time happens, e.g. 5:00 PM on 2026-12-04
 * in Toronto → 22:00Z. Checked twice so a time beside a daylight-saving change
 * lands on the right side of it.
 */
export function businessTimeToMoment(day: string, h = 0, m = 0, s = 0, ms = 0): Date {
  const [y, mo, d] = day.split('-').map(Number);
  const wall = Date.UTC(y ?? 1970, (mo ?? 1) - 1, d ?? 1, h, m, s, ms);
  let t = wall - offsetMs(new Date(wall));
  const again = wall - offsetMs(new Date(t));
  if (again !== t) t = again;
  return new Date(t);
}

/** The first moment of a business day. */
export const startOfBusinessDay = (day: string) => businessTimeToMoment(day, 0, 0, 0, 0);
/** The last moment of a business day, so "to the 7th" includes all of the 7th. */
export const endOfBusinessDay = (day: string) => businessTimeToMoment(day, 23, 59, 59, 999);

/* ------------------------------------------- the exact time, for people */

const two = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `9:02:13 AM` */
export function clock(at: Date): string {
  const { hour, minute, second } = zonedParts(at);
  return `${hour % 12 || 12}:${two(minute)}:${two(second)} ${hour >= 12 ? 'PM' : 'AM'}`;
}

/** `Jan 4, 9:02:13 AM` */
export function dayClock(at: Date): string {
  const { month, day } = zonedParts(at);
  return `${MONTHS[month - 1]} ${day}, ${clock(at)}`;
}

/* ------------------------------------------------------- calendar days */

/** A calendar day as stored: midnight UTC of "YYYY-MM-DD". */
export function dayValue(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/** Read a stored calendar day back, never shifted by a zone. */
export function dayOf(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** "YYYY-MM-DD" plus or minus whole days. */
export function addDays(day: string, n: number): string {
  const d = dayValue(day);
  d.setUTCDate(d.getUTCDate() + n);
  return dayOf(d);
}

/** Today in the business, as a stored calendar day. */
export const businessToday = (now = new Date()) => dayValue(businessDate(now));

/* ------------------------------------------------- query range bounds */

/**
 * True when a query bound arrived as a bare day ("2026-08-13" coerces to
 * midnight UTC) rather than an explicit moment. Only a bare day is widened to
 * the business day it names; an explicit moment is honoured exactly.
 */
export function isDayValue(d: Date): boolean {
  return (
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  );
}

/** A range's lower bound: a bare day becomes 00:00 on that business day. */
export const rangeStart = (d: Date) => (isDayValue(d) ? startOfBusinessDay(dayOf(d)) : d);

/** A range's upper bound: a bare day becomes the last moment of that business day. */
export const rangeEnd = (d: Date) => (isDayValue(d) ? endOfBusinessDay(dayOf(d)) : d);
