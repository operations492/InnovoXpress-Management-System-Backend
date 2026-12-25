import { describe, expect, it } from 'vitest';
import { arrivalBefore } from '../src/utils/stopWait.js';

const at = (hhmm: string) => new Date(`2026-12-24T${hhmm}:00.000Z`);
const event = (toStatus: string, hhmm: string) => ({ toStatus, recordedAt: at(hhmm) });

describe('arrivalBefore', () => {
  it('takes the arrival at that stop, in whatever order the events come', () => {
    const events = [event('AT_DELIVERY', '12:00'), event('AT_PICKUP', '09:00'), event('PICKED_UP', '09:40')];
    expect(arrivalBefore(events, 'PICKUP', at('09:40'))).toEqual(at('09:00'));
    expect(arrivalBefore(events, 'DELIVERY', at('12:30'))).toEqual(at('12:00'));
  });

  it('ignores an arrival after the proof', () => {
    expect(arrivalBefore([event('AT_PICKUP', '10:00')], 'PICKUP', at('09:30'))).toBeNull();
  });

  it('uses the second attempt when the order was moved back and driven again', () => {
    const events = [
      event('AT_DELIVERY', '09:00'),
      event('PICKED_UP', '09:30'), // dispatch restarted the delivery
      event('AT_DELIVERY', '15:00'),
    ];
    expect(arrivalBefore(events, 'DELIVERY', at('15:20'))).toEqual(at('15:00'));
  });

  it('forgets an arrival once the order was moved back before that stop', () => {
    const events = [event('AT_DELIVERY', '09:00'), event('PICKED_UP', '09:30')];
    expect(arrivalBefore(events, 'DELIVERY', at('15:20'))).toBeNull();
  });

  it('keeps the arrival when dispatch marks the order done, failed or cancelled', () => {
    const events = [event('AT_DELIVERY', '09:00'), event('FAILED', '09:50'), event('DELIVERED', '10:00')];
    expect(arrivalBefore(events, 'DELIVERY', at('10:00'))).toEqual(at('09:00'));
  });
});
