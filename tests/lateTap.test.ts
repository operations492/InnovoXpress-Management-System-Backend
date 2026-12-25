import { describe, expect, it } from 'vitest';
import { arrivalVerdict } from '../src/utils/geo.js';
import {
  handoverTime,
  isTapDone,
  missedArrival,
  overruledSince,
  takenBackSince,
  tapOf,
  tapTime,
  type TapEvent,
} from '../src/utils/lateTap.js';
import { statusBulkSchema, changeStatusSchema } from '../src/schemas/consignment.schema.js';
import { docSignBodySchema } from '../src/schemas/orderDoc.schema.js';
import { pickupBatchSchema, podBodySchema } from '../src/schemas/pod.schema.js';

/*
 * The rules for a step or a proof a phone sends later. Pure: the times of one day, and
 * what dispatch did meanwhile. tests/lateTapApi.test.ts runs the same day for real.
 */

const at = (hhmm: string) => new Date(`2026-12-24T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}Z`);
const later = (d: Date, ms = 1) => new Date(d.getTime() + ms);
const NOW = at('12:00');

const event = (
  fromStatus: string | null,
  toStatus: string,
  hhmm: string,
  more: Partial<TapEvent> = {},
): TapEvent => ({ fromStatus, toStatus, recordedAt: at(hhmm), driverId: 'A', isOverride: false, ...more });
const byDispatch = (from: string, to: string, hhmm: string, driverId = 'A') =>
  event(from, to, hhmm, { isOverride: true, driverId });

const GIVEN = event('UNASSIGNED', 'ASSIGNED', '09:00');

describe('tapTime: the time to record', () => {
  it("is the phone's own when it can be right", () => {
    expect(tapTime({ occurredAt: at('10:10'), now: NOW, after: at('10:00'), until: at('11:00') })).toEqual(at('10:10'));
    expect(tapTime({ occurredAt: at('10:10'), now: NOW })).toEqual(at('10:10'));
  });

  it('is never in the future, for a phone whose clock is fast', () => {
    expect(tapTime({ occurredAt: at('13:00'), now: NOW, after: at('10:00') })).toEqual(NOW);
  });

  it('is never before, nor the same as, the step it follows', () => {
    for (const occurred of ['09:00', '10:35']) {
      expect(tapTime({ occurredAt: at(occurred), now: NOW, after: at('10:35') })).toEqual(later(at('10:35')));
    }
  });

  it("is never after dispatch's own time for the stop, and that wins", () => {
    expect(tapTime({ occurredAt: at('11:15'), now: NOW, until: at('11:05') })).toEqual(at('11:05'));
    expect(tapTime({ occurredAt: at('10:00'), now: NOW, after: at('11:05'), until: at('11:05') })).toEqual(at('11:05'));
  });
});

describe('takenBackSince: whether the attempt still counts', () => {
  const tapped = at('10:30');

  it.each([
    ['moved back', byDispatch('AT_PICKUP', 'ASSIGNED', '10:40')],
    ['taken off the driver', byDispatch('AT_PICKUP', 'UNASSIGNED', '10:40')],
    ['failed', byDispatch('AT_PICKUP', 'FAILED', '10:40')],
    ['cancelled', byDispatch('ASSIGNED', 'CANCELLED', '10:40')],
    ['restarted after it was cancelled', byDispatch('CANCELLED', 'PICKED_UP', '10:40')],
  ])('it does not once dispatch has %s the order', (_what, change) => {
    expect(takenBackSince([GIVEN, change], tapped)).toBe(true);
  });

  it.each([
    ['dispatch only helped it forward', byDispatch('ASSIGNED', 'AT_PICKUP', '10:40')],
    ['that was before the tap', byDispatch('AT_PICKUP', 'ASSIGNED', '10:20')],
    ['that was at the very moment of the tap', byDispatch('AT_PICKUP', 'ASSIGNED', '10:30')],
    ['it was an ordinary unassign, before any work', event('ASSIGNED', 'UNASSIGNED', '10:40')],
  ])('it does when %s', (_what, change) => {
    expect(takenBackSince([GIVEN, change], tapped)).toBe(false);
  });
});

describe('overruledSince: whether what was signed is history', () => {
  it('for an open stop, only when the attempt was taken back', () => {
    expect(overruledSince([byDispatch('AT_PICKUP', 'ASSIGNED', '10:40')], at('10:30'), false)).toBe(true);
    expect(overruledSince([byDispatch('ASSIGNED', 'AT_PICKUP', '10:40')], at('10:30'), false)).toBe(false);
  });

  it('for a stop that has its proof, when dispatch touched the order at all since', () => {
    const filled = [byDispatch('AT_PICKUP', 'DELIVERED', '10:40')];
    expect(overruledSince(filled, at('10:30'), true)).toBe(true);
    expect(overruledSince(filled, at('10:50'), true)).toBe(false);
    expect(overruledSince([GIVEN], at('08:30'), true)).toBe(false);
  });
});

describe('isTapDone: whether anything is left to do', () => {
  const done = (status: string, target: string, events = [GIVEN]) =>
    isTapDone(status as never, target as never, events, at('10:10'));

  it('not for a step ahead of the order', () => {
    expect(done('ASSIGNED', 'EN_ROUTE_TO_PICKUP')).toBe(false);
    // Two ahead is not "done": it is refused, like any step the path does not have.
    expect(done('ASSIGNED', 'AT_PICKUP')).toBe(false);
  });

  it('for a step the order is at or past', () => {
    expect(done('AT_PICKUP', 'AT_PICKUP')).toBe(true);
    expect(done('DELIVERED', 'EN_ROUTE_TO_PICKUP')).toBe(true);
  });

  it('for an order that is failed or cancelled', () => {
    expect(done('FAILED', 'AT_DELIVERY')).toBe(true);
    expect(done('CANCELLED', 'EN_ROUTE_TO_PICKUP')).toBe(true);
  });

  it('for a step the order would take, had dispatch not moved it back since', () => {
    expect(done('ASSIGNED', 'EN_ROUTE_TO_PICKUP', [GIVEN, byDispatch('AT_PICKUP', 'ASSIGNED', '10:40')])).toBe(true);
  });
});

describe('missedArrival: the Arrived that dispatch overtook', () => {
  const delivered = { pickedUpAt: at('11:20'), deliveredAt: at('11:20') };
  const jump = byDispatch('ASSIGNED', 'DELIVERED', '11:20');

  it('is added at its own time, for both stops', () => {
    expect(missedArrival(delivered, 'AT_PICKUP', [GIVEN, jump], at('10:10'))).toEqual(at('10:10'));
    expect(missedArrival(delivered, 'AT_DELIVERY', [GIVEN, jump], at('11:00'))).toEqual(at('11:00'));
  });

  it('comes after a step dispatch set meanwhile, which would cancel it otherwise', () => {
    const helped = byDispatch('ASSIGNED', 'EN_ROUTE_TO_PICKUP', '10:15');
    expect(missedArrival(delivered, 'AT_PICKUP', [GIVEN, helped, jump], at('10:10'))).toEqual(later(at('10:15')));
  });

  it('is not added twice, nor beside an arrival dispatch set', () => {
    const there = event('EN_ROUTE_TO_PICKUP', 'AT_PICKUP', '10:10');
    expect(missedArrival(delivered, 'AT_PICKUP', [GIVEN, there, jump], at('10:10'))).toBeNull();
    const set = byDispatch('ASSIGNED', 'AT_PICKUP', '10:20');
    expect(missedArrival(delivered, 'AT_PICKUP', [GIVEN, set, jump], at('10:10'))).toBeNull();
  });

  it('is not added when the stop is not over, was over before, or was taken back since', () => {
    expect(missedArrival({ pickedUpAt: null, deliveredAt: null }, 'AT_PICKUP', [GIVEN], at('10:10'))).toBeNull();
    expect(missedArrival(delivered, 'AT_DELIVERY', [GIVEN, jump], at('11:25'))).toBeNull();
    const back = byDispatch('EN_ROUTE_TO_PICKUP', 'ASSIGNED', '10:40');
    expect(missedArrival(delivered, 'AT_PICKUP', [GIVEN, back, jump], at('10:10'))).toBeNull();
  });

  it('is only about arrivals', () => {
    expect(missedArrival(delivered, 'EN_ROUTE_TO_PICKUP', [GIVEN, jump], at('10:00'))).toBeNull();
  });
});

describe('handoverTime: when something was signed', () => {
  const order = { createdAt: at('08:00'), pickedUpAt: null as Date | null, deliveredAt: null as Date | null };
  const arrived = event('EN_ROUTE_TO_PICKUP', 'AT_PICKUP', '10:10');
  const signed = (occurredAt: Date, more: Partial<Parameters<typeof handoverTime>[0]> = {}) =>
    handoverTime({ occurredAt, now: NOW, leg: 'PICKUP', driverId: 'A', order, events: [GIVEN, arrived], late: false, ...more });

  it("is the phone's time, but not before Arrived and not in the future", () => {
    expect(signed(at('10:30'))).toEqual(at('10:30'));
    expect(signed(at('10:00'))).toEqual(later(at('10:10')));
    expect(signed(at('12:30'))).toEqual(NOW);
  });

  it('is not before the order existed, when no arrival is known', () => {
    expect(signed(at('07:00'), { events: [GIVEN] })).toEqual(later(at('08:00')));
  });

  it('is not after the time dispatch closed the stop at', () => {
    const closed = { ...order, pickedUpAt: at('10:20') };
    expect(signed(at('10:30'), { order: closed })).toEqual(at('10:20'));
  });

  it('kept as history, is judged by that driver’s own visit and not by whoever came next', () => {
    const swapped = byDispatch('AT_PICKUP', 'ASSIGNED', '10:40', 'B');
    const next = event('EN_ROUTE_TO_PICKUP', 'AT_PICKUP', '11:30', { driverId: 'B' });
    const taken = { ...order, pickedUpAt: at('11:45') };
    const events = [GIVEN, arrived, swapped, next];
    expect(signed(at('10:30'), { events, order: taken, late: true })).toEqual(at('10:30'));
    // Signed after dispatch had ended the visit: that is when the stop was over.
    expect(signed(at('10:50'), { events, order: taken, late: true })).toEqual(at('10:40'));
    // Their arrival never got here either.
    expect(signed(at('10:30'), { events: [GIVEN, swapped, next], order: taken, late: true })).toEqual(at('10:30'));
  });
});

describe('tapOf: whose word is taken', () => {
  const fix = { lat: 43.6, lng: -79.4, recordedAt: at('10:10') };

  it("a driver's, with the accuracy the phone may leave out", () => {
    expect(tapOf({ occurredAt: at('10:10'), fix }, 'driver')).toEqual({
      occurredAt: at('10:10'),
      fix: { ...fix, accuracyM: null },
    });
    expect(tapOf({ occurredAt: at('10:10') }, 'driver')).toEqual({ occurredAt: at('10:10'), fix: null });
  });

  it("not an operator's, and not a place without a time", () => {
    expect(tapOf({ occurredAt: at('10:10'), fix }, 'operator')).toBeNull();
    expect(tapOf({ occurredAt: at('10:10'), fix }, 'admin')).toBeNull();
    expect(tapOf({ fix }, 'driver')).toBeNull();
    expect(tapOf({}, 'driver')).toBeNull();
  });
});

describe('arrivalVerdict on a tap sent later', () => {
  const stop = { lat: 43.6532, lng: -79.3832 };
  const verdict = (secondsAfterTap: number) =>
    arrivalVerdict({
      stop,
      fix: { ...stop, accuracyM: 5, recordedAt: later(at('10:10'), secondsAfterTap * 1000) },
      now: at('10:10'),
      radiusM: 100,
      maxAgeS: 120,
    });

  it('takes a position from around the tap, and none from long after it', () => {
    expect(verdict(-120).ok).toBe(true);
    expect(verdict(5).ok).toBe(true);
    expect(verdict(120).ok).toBe(true);
    expect(verdict(121)).toEqual({ ok: false, reason: 'NO_FIX' });
    expect(verdict(-121)).toEqual({ ok: false, reason: 'NO_FIX' });
  });
});

/* ------------------------------------------- what the phone app sends (1.2.0) */

describe('the request bodies', () => {
  const occurredAt = '2026-12-24T10:10:00.000Z';
  const fix = { lat: 43.6, lng: -79.4, accuracyM: 8, recordedAt: occurredAt };
  const parsed = { ...fix, recordedAt: new Date(occurredAt) };
  const orders = JSON.stringify([
    { consignmentId: 'a', itemCount: 2, scanCode: 'TCA-1', scanMethod: 'SCANNED' },
  ]);

  it('take the time and the place of a tap, on every one of them', () => {
    const step = { consignmentIds: ['a'], status: 'AT_PICKUP' };
    expect(statusBulkSchema.parse({ ...step, occurredAt, fix })).toEqual({
      ...step,
      occurredAt: new Date(occurredAt),
      fix: parsed,
    });
    // Multipart: every field is text.
    const proof = podBodySchema.parse({ itemCount: '2', occurredAt, fix: JSON.stringify(fix) });
    expect(proof).toEqual({ itemCount: 2, occurredAt: new Date(occurredAt), fix: parsed });
    const batch = pickupBatchSchema.parse({ orders, occurredAt, fix: JSON.stringify(fix) });
    expect(batch).toMatchObject({ occurredAt: new Date(occurredAt), fix: parsed });
    expect(docSignBodySchema.parse({ signerName: ' Sana ', occurredAt })).toEqual({
      signerName: 'Sana',
      occurredAt: new Date(occurredAt),
    });
  });

  it('need neither, as the installed app sends neither', () => {
    expect(statusBulkSchema.parse({ consignmentIds: ['a'], status: 'AT_PICKUP' })).toEqual({
      consignmentIds: ['a'],
      status: 'AT_PICKUP',
    });
    expect(podBodySchema.parse({})).toEqual({});
    expect(Object.keys(pickupBatchSchema.parse({ orders }))).toEqual(['orders']);
    expect(docSignBodySchema.parse({})).toEqual({ signerName: null });
  });

  it.each([
    ['a place that is not JSON', 'here'],
    ['a place without its time', JSON.stringify({ lat: 1, lng: 2 })],
    ['a place off the map', JSON.stringify({ ...fix, lat: 91 })],
    ['a key nobody knows', JSON.stringify({ ...fix, speedMps: 3 })],
  ])('refuse %s', (_what, text) => {
    expect(podBodySchema.safeParse({ fix: text }).success).toBe(false);
    expect(pickupBatchSchema.safeParse({ orders, fix: text }).success).toBe(false);
  });

  it('refuse a time that is not one, and PATCH /status stays as it was', () => {
    expect(podBodySchema.safeParse({ occurredAt: 'yesterday' }).success).toBe(false);
    expect(docSignBodySchema.safeParse({ occurredAt: '' }).success).toBe(false);
    expect(changeStatusSchema.safeParse({ status: 'AT_PICKUP', occurredAt }).success).toBe(false);
  });
});
