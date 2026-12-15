import { describe, it, expect } from 'vitest';
import {
  VALUE_FIELDS,
  afterHoursNote,
  buildChanges,
  calcHashOf,
  changedSinceQuote,
  clientKey,
  comparableServiceIds,
  distanceMessage,
  formatValue,
  inputsKeyOf,
  missingReasons,
  requiredReasons,
  sameValue,
  waitingTermsText,
  type CalcHashParts,
  type CanonicalInputs,
} from '../src/modules/quotes/quotes.rules.js';
import type { QuoteCalcDto } from '../src/modules/quotes/quotes.dto.js';
import { businessTimeToMoment } from '../src/utils/businessTime.js';

// Pure rules — no database, no mocks.

const canonical = (over: Partial<CanonicalInputs> = {}): CanonicalInputs => ({
  clientKey: 'c1',
  serviceLevelId: 'sl1',
  serviceIds: ['lg', 'ws'],
  afterHoursTicked: false,
  pickupLat: 43.6487,
  pickupLng: -79.3817,
  dropLat: 43.5931,
  dropLng: -79.6424,
  dropPostcode: 'L5B 2C9',
  pickupAfter: '2026-12-08T14:00:00.000Z',
  deliverBefore: '2026-12-08T17:00:00.000Z',
  ...over,
});

function calc(over: Partial<QuoteCalcDto> = {}): QuoteCalcDto {
  const values = Object.fromEntries(
    VALUE_FIELDS.map((f) => [f, { card: 1, final: 1, changed: false }]),
  ) as QuoteCalcDto['values'];
  return {
    inputsKey: 'k',
    calcHash: 'h',
    client: { id: 'c1', name: 'Apple Express', code: 'APX', taxExempt: false },
    serviceLevel: { id: 'sl1', name: '5 Ton Truck' },
    match: {
      status: 'MATCHED',
      reasonCode: null,
      message: null,
      pricedOn: '2026-12-08',
      card: { id: 'rc1', name: 'Apple Express 2026' },
      zone: null,
      zoneListName: 'GTA',
      routeRateId: 'rr1',
    },
    distance: { km: 30, metres: 30000, source: 'GOOGLE', problem: null, message: null },
    afterHours: {
      available: true,
      serviceId: 'ah',
      name: 'After Hour Charge',
      suggested: false,
      included: false,
      lockedOn: false,
      inside: false,
      note: null,
      needsTimes: false,
    },
    values,
    services: [],
    autoReason: null,
    needsReason: [],
    taxPct: 13,
    currency: 'CAD',
    card: null,
    final: { lines: [], subTotal: 0, taxAmount: 0, totalBeforeDiscount: 0, discountPct: 0, discountAmount: 0, total: 0 },
    waitingTerms: { freeMinutes: 50, ratePerMinute: 0.75, text: '' },
    blockers: [],
    complete: true,
    warnings: [],
    ...over,
  };
}

function noMatchCalc(levyPct: number): QuoteCalcDto {
  const finals = { base: 60, freeKm: 0, ratePerKm: 1.5, freeWaitMinutes: 30, waitRatePerMinute: 0.5, levyPct };
  const values = Object.fromEntries(
    VALUE_FIELDS.map((f) => [f, { card: null, final: finals[f], changed: false }]),
  ) as QuoteCalcDto['values'];
  const message = 'No matching rate card — Apple Express has no rate card';
  return calc({
    match: {
      status: 'NO_MATCH',
      reasonCode: 'NO_CARD',
      message,
      pricedOn: '2026-12-08',
      card: null,
      zone: null,
      zoneListName: null,
      routeRateId: null,
    },
    values,
    autoReason: message,
  });
}

describe('inputsKeyOf', () => {
  it('is stable under service order and postcode spacing/case', () => {
    const a = inputsKeyOf(canonical());
    const b = inputsKeyOf(canonical({ serviceIds: ['ws', 'lg', 'ws'], dropPostcode: 'l5b2c9' }));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it('changes when a pin moves 1e-5 degrees', () => {
    const a = inputsKeyOf(canonical());
    expect(inputsKeyOf(canonical({ dropLat: 43.5931 + 1e-5 }))).not.toBe(a);
    expect(inputsKeyOf(canonical({ pickupLng: -79.3817 + 1e-5 }))).not.toBe(a);
  });

  it('keys the customer by client id alone — no walk-in alias', () => {
    expect(clientKey('c1')).toBe('c1');
    // A quote whose customer was deleted (clientId SET NULL) never matches a live order.
    expect(clientKey(null)).toBe('');
    expect(inputsKeyOf(canonical({ clientKey: clientKey('c1') }))).toBe(inputsKeyOf(canonical()));
    expect(inputsKeyOf(canonical({ clientKey: clientKey('c2') }))).not.toBe(inputsKeyOf(canonical()));
    expect(inputsKeyOf(canonical({ clientKey: clientKey(null) }))).not.toBe(inputsKeyOf(canonical()));
  });
});

describe('calcHashOf', () => {
  const parts: CalcHashParts = {
    inputsKey: 'k',
    afterHoursIncluded: false,
    distanceKm: 30,
    distanceSource: 'GOOGLE',
    matchStatus: 'MATCHED',
    matchReason: null,
    rateCardId: 'rc1',
    routeRateId: 'rr1',
    zoneId: 'z1',
    card: [80, 0, 2, 50, 0.75, 0],
    final: [80, 0, 2, 50, 0.75, 0],
    services: [['lg', 5, 'CARD', 5]],
    taxPct: 13,
    finalTotal: 163.85,
    cardTotal: 163.85,
  };

  it('changes when any final value changes', () => {
    const h = calcHashOf(parts);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(calcHashOf({ ...parts })).toBe(h);
    for (let i = 0; i < parts.final.length; i++) {
      const final = [...parts.final];
      final[i] = (final[i] ?? 0) + 1;
      expect(calcHashOf({ ...parts, final })).not.toBe(h);
    }
    expect(calcHashOf({ ...parts, services: [['lg', 5, 'CARD', 2]] })).not.toBe(h);
    expect(calcHashOf({ ...parts, afterHoursIncluded: true })).not.toBe(h);
  });
});

describe('sameValue', () => {
  it('compares at the field precision', () => {
    expect(sameValue('ratePerKm', 2.00001, 2)).toBe(true);
    expect(sameValue('ratePerKm', 2.0001, 2)).toBe(false);
    expect(sameValue('base', 80.004, 80)).toBe(true);
    expect(sameValue('base', 80.01, 80)).toBe(false);
    expect(sameValue('freeWaitMinutes', 50.4, 50)).toBe(true);
    expect(sameValue('levyPct', null, 0)).toBe(false);
    expect(sameValue('levyPct', null, null)).toBe(true);
  });

  it('formats values for display', () => {
    expect(formatValue('base', 80)).toBe('$80.00');
    expect(formatValue('freeKm', 30)).toBe('30 km');
    expect(formatValue('ratePerKm', 2.5)).toBe('$2.50/km');
    expect(formatValue('ratePerKm', 2.125)).toBe('$2.125/km');
    expect(formatValue('freeWaitMinutes', 50)).toBe('50 min');
    expect(formatValue('waitRatePerMinute', 0.75)).toBe('$0.75/min');
    expect(formatValue('levyPct', 5)).toBe('5%');
    expect(formatValue('service', 5)).toBe('$5.00');
  });
});

describe('requiredReasons', () => {
  it('MATCHED: a changed value, a changed service and an After Hour deviation', () => {
    const c = calc();
    c.values.ratePerKm = { card: 2, final: 2.5, changed: true };
    c.services = [
      { additionalServiceId: 'lg', name: 'Lift Gate', isAfterHours: false, cardPrice: 5, cardSource: 'CARD', price: 2, changed: true },
      { additionalServiceId: 'ws', name: 'White glove', isAfterHours: false, cardPrice: 10, cardSource: 'STANDARD', price: 10, changed: false },
    ];
    c.afterHours = { ...c.afterHours, suggested: true, included: false };
    expect(requiredReasons(c)).toEqual([
      { key: 'ratePerKm', label: 'Price per km' },
      { key: 'service:lg', label: 'Lift Gate' },
      { key: 'afterHours', label: 'After Hour Charge' },
    ]);
  });

  it('NO_MATCH: none for the carriage values', () => {
    const c = noMatchCalc(5);
    expect(requiredReasons(c)).toEqual([]);
  });

  it('never asks for afterHours when lockedOn', () => {
    const c = calc();
    c.afterHours = { ...c.afterHours, suggested: false, included: true, lockedOn: true };
    expect(requiredReasons(c)).toEqual([]);
  });

  it('does not ask for afterHours with no suggestion (no times)', () => {
    const c = calc();
    c.afterHours = { ...c.afterHours, suggested: null, included: true };
    expect(requiredReasons(c)).toEqual([]);
  });
});

describe('missingReasons', () => {
  it('flags missing and too-short reasons', () => {
    const req = [
      { key: 'ratePerKm', label: 'Price per km' },
      { key: 'service:lg', label: 'Lift Gate' },
      { key: 'afterHours', label: 'After Hour Charge' },
    ];
    expect(missingReasons(req, { ratePerKm: 'ab', 'service:lg': '  long customer  ' })).toEqual([
      { key: 'ratePerKm', label: 'Price per km' },
      { key: 'afterHours', label: 'After Hour Charge' },
    ]);
    expect(missingReasons(req, { ratePerKm: ' abc ', 'service:lg': 'abc', afterHours: 'abc' })).toEqual([]);
  });
});

describe('buildChanges', () => {
  it('NO_MATCH: five automatic rows, no levy row at 0', () => {
    const rows = buildChanges(noMatchCalc(0), {}, {});
    expect(rows.map((r) => r.field)).toEqual(['base', 'freeKm', 'ratePerKm', 'freeWaitMinutes', 'waitRatePerMinute']);
    for (const r of rows) {
      expect(r.automatic).toBe(true);
      expect(r.fromValue).toBeNull();
      expect(r.impact).toBeNull();
      expect(r.reason.startsWith('No matching rate card — ')).toBe(true);
    }
    expect(rows[0]).toMatchObject({ label: 'Base price', toValue: '$60.00', sortOrder: 0 });
  });

  it('NO_MATCH: a levy row when the levy is above 0, plus typed rows for services', () => {
    const c = noMatchCalc(5);
    c.services = [
      { additionalServiceId: 'ws', name: 'White glove', isAfterHours: false, cardPrice: 30, cardSource: 'STANDARD', price: 25, changed: true },
    ];
    const rows = buildChanges(c, { 'service:ws': 'Regular caller' }, {});
    expect(rows).toHaveLength(7);
    expect(rows[5]).toMatchObject({ field: 'levyPct', toValue: '5%', automatic: true });
    expect(rows[6]).toEqual({
      field: 'service:ws',
      label: 'White glove',
      fromValue: '$30.00',
      toValue: '$25.00',
      reason: 'Regular caller',
      automatic: false,
      impact: null,
      sortOrder: 6,
    });
  });

  it('MATCHED: one typed row per required reason with its impact', () => {
    const c = calc();
    c.values.ratePerKm = { card: 2, final: 2.5, changed: true };
    c.afterHours = { ...c.afterHours, suggested: true, included: false };
    const rows = buildChanges(
      c,
      { ratePerKm: '  Long-term customer ', afterHours: 'Customer is on site' },
      { ratePerKm: 16.95, afterHours: -50.85 },
    );
    expect(rows).toEqual([
      {
        field: 'ratePerKm',
        label: 'Price per km',
        fromValue: '$2.00/km',
        toValue: '$2.50/km',
        reason: 'Long-term customer',
        automatic: false,
        impact: 16.95,
        sortOrder: 0,
      },
      {
        field: 'afterHours',
        label: 'After Hour Charge',
        fromValue: 'Applies',
        toValue: 'Not included',
        reason: 'Customer is on site',
        automatic: false,
        impact: -50.85,
        sortOrder: 1,
      },
    ]);
  });
});

describe('changedSinceQuote', () => {
  it('is empty when nothing changed', () => {
    expect(changedSinceQuote({ ...canonical(), afterHoursIncluded: false }, canonical())).toEqual([]);
  });

  it('labels every difference', () => {
    const stored = { ...canonical(), afterHoursIncluded: false };
    const live = canonical({
      clientKey: 'c2',
      serviceLevelId: 'sl2',
      serviceIds: ['lg'],
      afterHoursTicked: true,
      pickupLat: 43.6,
      dropLng: -79.7,
      dropPostcode: 'L5B 3C3',
      pickupAfter: '2026-12-08T15:00:00.000Z',
      deliverBefore: '2026-12-08T18:00:00.000Z',
    });
    expect(changedSinceQuote(stored, live)).toEqual([
      'Customer',
      'Service level',
      'Additional services',
      'After Hour Charge',
      'Pickup address',
      'Drop address',
      'Drop postcode',
      'Pickup time',
      'Deliver-by time',
    ]);
  });

  it('ignores postcode formatting, sub-6dp pin noise, AH the quote included, and times it never had', () => {
    const stored = { ...canonical({ pickupAfter: null, deliverBefore: null }), afterHoursIncluded: true };
    const live = canonical({ dropPostcode: 'l5b2c9', dropLat: 43.5931 + 1e-8, afterHoursTicked: true });
    expect(changedSinceQuote(stored, live)).toEqual([]);
  });

  it('a service retired before the save is not a change; a quoted one the order dropped is', () => {
    const order = [
      { id: 'lg', active: true },
      { id: 'old', active: false },
    ];
    // Saved after "old" was retired: the quote left it out.
    expect(comparableServiceIds(order, ['lg'])).toEqual(['lg']);
    // Quoted while "old" was still offered: it stays comparable.
    expect(comparableServiceIds(order, ['lg', 'old'])).toEqual(['lg', 'old']);
    // The order dropped a quoted service that has since been retired: still a change.
    const stored = { ...canonical({ serviceIds: ['lg', 'old'] }), afterHoursIncluded: false };
    const live = canonical({ serviceIds: comparableServiceIds([{ id: 'lg', active: true }], ['lg', 'old']) });
    expect(changedSinceQuote(stored, live)).toEqual(['Additional services']);
  });
});

describe('copy', () => {
  const hours = { weekdayFrom: '18:00', weekdayTo: '08:00', weekendFrom: null, weekendTo: null, weekendAllDay: true };

  it('afterHoursNote', () => {
    // 2026-12-07 is a Monday.
    const at = businessTimeToMoment('2026-12-07', 19, 5);
    expect(afterHoursNote({ inside: true, trigger: 'Pickup', at, hours, levelExcluded: null })).toBe(
      'Pickup 19:05 Mon falls in after hours (weekdays 18:00–08:00, weekends all day).',
    );
    expect(afterHoursNote({ inside: true, trigger: 'Deliver-by', at, hours, levelExcluded: null })).toBe(
      'Deliver-by 19:05 Mon falls in after hours (weekdays 18:00–08:00, weekends all day).',
    );
    expect(
      afterHoursNote({ inside: false, trigger: null, at: null, hours: { ...hours, weekendAllDay: false }, levelExcluded: null }),
    ).toBe('Pickup and deliver-by are inside business hours (after hours: weekdays 18:00–08:00, weekends none).');
    expect(
      afterHoursNote({
        inside: false,
        trigger: null,
        at: null,
        hours: { weekdayFrom: null, weekdayTo: null, weekendFrom: '10:00', weekendTo: '14:00', weekendAllDay: false },
        levelExcluded: null,
      }),
    ).toBe('Pickup and deliver-by are inside business hours (after hours: no weekday hours, weekends 10:00–14:00).');
    expect(
      afterHoursNote({
        inside: false,
        trigger: null,
        at: null,
        hours: null,
        levelExcluded: { level: '5 Ton Truck', card: 'Apple Express 2026' },
      }),
    ).toBe("5 Ton Truck doesn't include the After Hour Charge on Apple Express 2026.");
  });

  it('distanceMessage', () => {
    expect(distanceMessage('UNAVAILABLE')).toBe("Google couldn't be reached to measure the distance.");
    expect(distanceMessage('BUDGET')).toBe("Today's Google distance budget is used up.");
    expect(distanceMessage('NO_ROUTE')).toBe('Google found no road route between these pins.');
  });

  it('waitingTermsText', () => {
    expect(waitingTermsText(null, null)).toBe('Waiting terms need the waiting values.');
    expect(waitingTermsText(50, 0)).toBe('Waiting is not charged.');
    expect(waitingTermsText(50, 0.75)).toBe(
      'Waiting is not in this total. First 50 min free, then $0.75/min — charged on the invoice from the actual wait.',
    );
    // A 4dp rate is shown as charged, not rounded to cents.
    expect(waitingTermsText(50, 0.125)).toContain('then $0.125/min');
    expect(waitingTermsText(50, 0.3333)).toContain('then $0.3333/min');
  });
});
