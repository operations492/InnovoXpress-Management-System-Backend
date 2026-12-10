import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Every repository/provider is mocked: nothing here touches the database or Google.
vi.mock('../src/modules/quotes/quotes.repository.js', () => ({
  findClientForQuote: vi.fn(),
  findServiceLevel: vi.fn(),
  findCardInForce: vi.fn(),
  findLatestCard: vi.fn(),
  // Returns undefined after resetAllMocks: no Generic card, so every reason below is the customer's own.
  findGenericCardInForce: vi.fn(),
  findRouteRate: vi.fn(),
  findAfterHoursService: vi.fn(),
  findLevelAfterHours: vi.fn(),
  findServicesByIds: vi.fn(),
  getTaxPct: vi.fn(),
}));
vi.mock('../src/modules/zones/zones.service.js', () => ({ resolveZoneLoose: vi.fn() }));
vi.mock('../src/modules/rateCards/rateCards.service.js', () => ({ servicesFor: vi.fn() }));
vi.mock('../src/modules/routing/routing.google.js', () => {
  class RoutingUnavailableError extends Error {}
  return { billableDistanceM: vi.fn(), RoutingUnavailableError };
});

import * as repo from '../src/modules/quotes/quotes.repository.js';
import { resolveZoneLoose } from '../src/modules/zones/zones.service.js';
import { servicesFor } from '../src/modules/rateCards/rateCards.service.js';
import { billableDistanceM, RoutingUnavailableError } from '../src/modules/routing/routing.google.js';
import { calculateQuote, clearDistanceCache } from '../src/modules/quotes/quotes.calculate.js';
import { calculateQuoteSchema, saveQuickQuoteSchema, type CalculateQuoteInput } from '../src/schemas/quote.schema.js';
import { businessTimeToMoment, dayValue } from '../src/utils/businessTime.js';

const m = <T extends (...args: never[]) => unknown>(fn: T) => vi.mocked(fn);

const APPLE = { id: 'c1', name: 'Apple Express', code: 'APX', taxExempt: false, active: true };
const CARD = {
  id: 'rc1',
  name: 'Apple Express 2026',
  levyPct: 0,
  currency: 'CAD',
  zoneListId: 'zl1',
  validFrom: new Date('2026-01-01T00:00:00.000Z'),
  validTo: new Date('2026-12-31T00:00:00.000Z'),
  active: true,
  zoneList: { name: 'GTA' },
};
const RATE = { id: 'rr1', baseRate: 80, freeKm: 0, ratePerKm: 2, freeWaitMinutes: 50, waitRatePerMinute: 0.75, active: true };
const AH = {
  id: 'ah',
  name: 'After Hour Charge',
  defaultRate: 45,
  weekdayFrom: '18:00',
  weekdayTo: '08:00',
  weekendFrom: null,
  weekendTo: null,
  weekendAllDay: true,
};
const SERVICES = [
  { id: 'lg', name: 'Lift Gate', defaultRate: 5, active: true, trigger: 'MANUAL' },
  { id: 'ws', name: 'White glove', defaultRate: 30, active: true, trigger: 'MANUAL' },
  { id: 'np', name: 'Inside delivery', defaultRate: null, active: true, trigger: 'MANUAL' },
  { id: 'old', name: 'Pallet jack', defaultRate: 8, active: false, trigger: 'MANUAL' },
  { id: 'ah', name: 'After Hour Charge', defaultRate: 45, active: true, trigger: 'AFTER_HOURS' },
];
const AVAIL = [
  { id: 'lg', name: 'Lift Gate', defaultRate: 5, trigger: 'MANUAL', override: { rate: 5 }, effective: { rate: 5 } },
  { id: 'ws', name: 'White glove', defaultRate: 30, trigger: 'MANUAL', override: null, effective: { rate: 30 } },
  { id: 'np', name: 'Inside delivery', defaultRate: null, trigger: 'MANUAL', override: null, effective: { rate: null } },
  { id: 'ah', name: 'After Hour Charge', defaultRate: 45, trigger: 'AFTER_HOURS', override: { rate: 45 }, effective: { rate: 45 } },
];
const NO_OWN_HOURS = { rate: 45, weekdayFrom: null, weekdayTo: null, weekendFrom: null, weekendTo: null, weekendAllDay: false };

/** A business wall-clock time. 2026-12-08 is a Tuesday. */
const at = (day: string, h: number, min = 0) => businessTimeToMoment(day, h, min);

const input = (over: Partial<CalculateQuoteInput> = {}): CalculateQuoteInput => ({
  clientId: 'c1',
  serviceLevelId: 'sl1',
  additionalServiceIds: ['lg'],
  pickup: { line1: '1 King St W', city: 'Toronto', province: 'ON', postcode: 'M5H 1A1', lat: 43.6487, lng: -79.3817 },
  drop: { line1: '100 City Centre Dr', city: 'Mississauga', province: 'ON', postcode: 'L5B 2C9', lat: 43.5931, lng: -79.6424 },
  pickupAfter: at('2026-12-08', 9),
  deliverBefore: at('2026-12-08', 12),
  afterHours: null,
  typedKm: null,
  overrides: {},
  serviceOverrides: [],
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  clearDistanceCache();
  m(repo.findClientForQuote).mockResolvedValue(APPLE as never);
  m(repo.findServiceLevel).mockResolvedValue({ id: 'sl1', name: '5 Ton Truck', active: true } as never);
  m(repo.findCardInForce).mockResolvedValue(CARD as never);
  m(repo.findLatestCard).mockResolvedValue(null as never);
  m(repo.findRouteRate).mockResolvedValue(RATE as never);
  m(repo.findAfterHoursService).mockResolvedValue(AH as never);
  m(repo.findLevelAfterHours).mockResolvedValue(NO_OWN_HOURS as never);
  m(repo.findServicesByIds).mockImplementation((async (ids: string[]) =>
    SERVICES.filter((s) => ids.includes(s.id))) as never);
  m(repo.getTaxPct).mockResolvedValue(13 as never);
  m(resolveZoneLoose).mockResolvedValue({ ok: true, zoneId: 'z1', zoneName: 'Zone A', matched: 'L5B', via: 'FSA' } as never);
  m(servicesFor).mockResolvedValue(AVAIL as never);
  m(billableDistanceM).mockResolvedValue(30000 as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('card match reasons', () => {
  it('the customer is the picked client, never a walk-in', async () => {
    const r = await calculateQuote(input());
    expect(r.dto.client).toEqual({ id: 'c1', name: 'Apple Express', code: 'APX', taxExempt: false });
    expect(r.save.header.clientId).toBe('c1');
    expect(repo.findClientForQuote).toHaveBeenCalledWith('c1');
  });

  it('client with no card → NO_CARD', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    const r = await calculateQuote(input());
    expect(r.dto.match.reasonCode).toBe('NO_CARD');
    expect(r.dto.match.message).toBe('No matching rate card — Apple Express has no rate card');
    expect(r.dto.card).toBeNull();
  });

  it('card out of date and switched off → CARD_NOT_IN_FORCE', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    m(repo.findLatestCard).mockResolvedValue({
      ...CARD,
      name: 'Apple Express 2025',
      validFrom: new Date('2025-01-01T00:00:00.000Z'),
      validTo: new Date('2025-12-31T00:00:00.000Z'),
      active: false,
    } as never);
    const r = await calculateQuote(input());
    expect(r.dto.match.reasonCode).toBe('CARD_NOT_IN_FORCE');
    expect(r.dto.match.message).toBe(
      'No matching rate card — Apple Express 2025 is not in force on 2026-12-08 (it covers 2025-01-01 to 2025-12-31 and is switched off)',
    );
    expect(r.dto.match.card).toEqual({ id: 'rc1', name: 'Apple Express 2025' });
    // The lookup is told the day, so a switched-off card covering it is named before a later one.
    expect(repo.findLatestCard).toHaveBeenCalledWith('c1', dayValue('2026-12-08'));
  });

  it('invalid drop postcode → INVALID_POSTCODE', async () => {
    m(resolveZoneLoose).mockResolvedValue({ ok: false, reason: 'INVALID_POSTAL_CODE' } as never);
    const r = await calculateQuote(input({ drop: { ...input().drop, postcode: 'ZZZ' } }));
    expect(r.dto.match.reasonCode).toBe('INVALID_POSTCODE');
    expect(r.dto.match.message).toBe('No matching rate card — drop postcode "ZZZ" is not a Canadian postcode');
  });

  it('postcode outside every zone → POSTCODE_NOT_IN_ZONE', async () => {
    m(resolveZoneLoose).mockResolvedValue({ ok: false, reason: 'ZONE_NOT_FOUND' } as never);
    const r = await calculateQuote(input());
    expect(r.dto.match.reasonCode).toBe('POSTCODE_NOT_IN_ZONE');
    expect(r.dto.match.message).toBe('No matching rate card — postcode L5B 2C9 is not in the "GTA" zone list');
  });

  it('no active route rate → NO_RATE_FOR_LEVEL, zone kept', async () => {
    m(repo.findRouteRate).mockResolvedValue({ ...RATE, active: false } as never);
    const r = await calculateQuote(input());
    expect(r.dto.match.reasonCode).toBe('NO_RATE_FOR_LEVEL');
    expect(r.dto.match.message).toBe('No matching rate card — Apple Express 2026 has no 5 Ton Truck price for zone Zone A');
    expect(r.dto.match.zone).toEqual({ id: 'z1', name: 'Zone A', matched: 'L5B', via: 'FSA' });
    expect(r.dto.autoReason).toBe(r.dto.match.message);
  });
});

describe('MATCHED prefill', () => {
  it('fills the card values and prices the Apple Express example at 163.85', async () => {
    const r = await calculateQuote(input());
    expect(r.dto.match.status).toBe('MATCHED');
    expect(r.dto.values.base).toEqual({ card: 80, final: 80, changed: false });
    expect(r.dto.values.ratePerKm).toEqual({ card: 2, final: 2, changed: false });
    expect(r.dto.values.freeWaitMinutes).toEqual({ card: 50, final: 50, changed: false });
    expect(r.dto.values.levyPct).toEqual({ card: 0, final: 0, changed: false });
    expect(r.dto.distance).toEqual({ km: 30, metres: 30000, source: 'GOOGLE', problem: null, message: null });
    expect(r.dto.final.total).toBe(163.85);
    expect(r.dto.final.taxAmount).toBe(18.85);
    expect(r.dto.card?.total).toBe(163.85);
    expect(r.dto.complete).toBe(true);
    expect(r.dto.needsReason).toEqual([]);
    expect(r.dto.calcHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.save.header).toMatchObject({ match: 'MATCHED', rateCardId: 'rc1', routeRateId: 'rr1', total: 163.85, cardTotal: 163.85 });
    expect(r.dto.waitingTerms.text).toBe(
      'Waiting is not in this total. First 50 min free, then $0.75/min — charged on the invoice from the actual wait.',
    );
  });

  it('service card sources: CARD, STANDARD and NONE (with a warning)', async () => {
    const r = await calculateQuote(input({ additionalServiceIds: ['lg', 'ws', 'np'] }));
    const bySource = Object.fromEntries(r.dto.services.map((s) => [s.additionalServiceId, [s.cardSource, s.cardPrice]]));
    expect(bySource).toEqual({ lg: ['CARD', 5], ws: ['STANDARD', 30], np: ['NONE', 0] });
    expect(r.dto.warnings).toContain('"Inside delivery" has no price on the rate card or in the catalogue.');
  });

  it('drops a retired service with a warning', async () => {
    const r = await calculateQuote(input({ additionalServiceIds: ['lg', 'old'] }));
    expect(r.dto.services.map((s) => s.additionalServiceId)).toEqual(['lg']);
    expect(r.dto.warnings).toContain('"Pallet jack" is no longer offered and was left out.');
  });

  it('changed values need reasons and are priced (example 4: 177.41)', async () => {
    const r = await calculateQuote(
      input({ overrides: { ratePerKm: 2.5 }, serviceOverrides: [{ additionalServiceId: 'lg', price: 2 }] }),
    );
    expect(r.dto.final.total).toBe(177.41);
    expect(r.dto.values.ratePerKm).toEqual({ card: 2, final: 2.5, changed: true });
    expect(r.dto.needsReason).toEqual([
      { key: 'ratePerKm', label: 'Price per km' },
      { key: 'service:lg', label: 'Lift Gate' },
    ]);
    expect(r.save.impacts).toMatchObject({ ratePerKm: 16.95, 'service:lg': -3.39 });
  });
});

describe('a customer with no rate card, on typed values (example 1)', () => {
  it('prices 139.67 with no card side', async () => {
    m(billableDistanceM).mockResolvedValue(22400 as never);
    m(repo.findCardInForce).mockResolvedValue(null as never);
    const r = await calculateQuote(
      input({
        additionalServiceIds: ['ws'],
        overrides: { base: 60, freeKm: 0, ratePerKm: 1.5, freeWaitMinutes: 30, waitRatePerMinute: 0.5 },
      }),
    );
    expect(r.dto.match.message).toBe('No matching rate card — Apple Express has no rate card');
    expect(r.dto.final.total).toBe(139.67);
    expect(r.dto.card).toBeNull();
    expect(r.dto.values.levyPct).toEqual({ card: null, final: 0, changed: false });
    expect(r.dto.complete).toBe(true);
    expect(r.save.header.clientId).toBe('c1');
  });
});

describe('a customer is required (no walk-in)', () => {
  const body = { serviceLevelId: 'sl1', pickup: input().pickup, drop: input().drop };
  const PICK = 'Pick a customer, or add a new one';

  it('calculate accepts a picked customer', () => {
    expect(calculateQuoteSchema.safeParse({ ...body, clientId: 'c1' }).success).toBe(true);
  });

  it.each([
    ['missing', {}],
    ['null', { clientId: null }],
    ['blank', { clientId: '' }],
  ])('calculate and quick-save refuse a %s clientId', (_label, bad) => {
    for (const schema of [calculateQuoteSchema, saveQuickQuoteSchema]) {
      const r = schema.safeParse({ ...body, calcHash: 'a'.repeat(64), ...bad });
      expect(r.success).toBe(false);
      expect(r.error?.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: ['clientId'], message: PICK })]),
      );
    }
  });
});

describe('distance', () => {
  it('Google returns null → NO_ROUTE', async () => {
    m(billableDistanceM).mockResolvedValue(null as never);
    const r = await calculateQuote(input());
    expect(r.dto.distance).toEqual({
      km: null,
      metres: null,
      source: null,
      problem: 'NO_ROUTE',
      message: 'Google found no road route between these pins. Type the driving distance in km.',
    });
    expect(r.dto.complete).toBe(false);
    expect(r.dto.blockers[0]).toBe('Type the driving distance in km — Google found no road route between these pins.');
  });

  it('budget error → BUDGET; other unavailable → UNAVAILABLE', async () => {
    m(billableDistanceM).mockRejectedValue(new RoutingUnavailableError('Google Routes daily budget spent') as never);
    expect((await calculateQuote(input())).dto.distance.problem).toBe('BUDGET');
    clearDistanceCache();
    m(billableDistanceM).mockRejectedValue(new RoutingUnavailableError('Google Routes unreachable') as never);
    expect((await calculateQuote(input())).dto.distance.problem).toBe('UNAVAILABLE');
  });

  it('other errors are not swallowed', async () => {
    m(billableDistanceM).mockRejectedValue(new Error('boom') as never);
    await expect(calculateQuote(input())).rejects.toThrow('boom');
  });

  it('typed km is used and flagged TYPED when Google fails', async () => {
    m(billableDistanceM).mockRejectedValue(new RoutingUnavailableError('Google Routes unreachable') as never);
    const r = await calculateQuote(input({ typedKm: 30 }));
    expect(r.dto.distance).toEqual({
      km: 30,
      metres: null,
      source: 'TYPED',
      problem: 'UNAVAILABLE',
      message: "Google couldn't be reached to measure the distance.",
    });
    expect(r.dto.final.total).toBe(163.85);
    expect(r.dto.complete).toBe(true);
    expect(r.save.header.distanceSource).toBe('TYPED');
  });

  it('typed km is ignored with a warning when Google works', async () => {
    const r = await calculateQuote(input({ typedKm: 25 }));
    expect(r.dto.distance.km).toBe(30);
    expect(r.dto.distance.source).toBe('GOOGLE');
    expect(r.dto.warnings).toContain('Google measured 30 km, so the typed distance was not used.');
  });

  it('identical pins → 0 km without a Google call', async () => {
    const same = input();
    const r = await calculateQuote({ ...same, drop: { ...same.drop, lat: same.pickup.lat, lng: same.pickup.lng } });
    expect(r.dto.distance).toEqual({
      km: 0,
      metres: 0,
      source: 'GOOGLE',
      problem: null,
      message: 'Pickup and drop are the same point.',
    });
    expect(billableDistanceM).not.toHaveBeenCalled();
  });

  it('a failing pin pair is not retried within 60 s', async () => {
    m(billableDistanceM).mockRejectedValue(new RoutingUnavailableError('Google Routes unreachable') as never);
    const t0 = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    await calculateQuote(input());
    now.mockReturnValue(t0 + 59_000);
    const second = await calculateQuote(input());
    expect(second.dto.distance.problem).toBe('UNAVAILABLE');
    expect(billableDistanceM).toHaveBeenCalledTimes(1);
    now.mockReturnValue(t0 + 61_000);
    await calculateQuote(input());
    expect(billableDistanceM).toHaveBeenCalledTimes(2);
  });
});

describe('after hours', () => {
  it('suggested and included inside the range; the card total carries it', async () => {
    // Monday 2026-12-07 19:05 is inside 18:00–08:00.
    const r = await calculateQuote(
      input({ pickupAfter: at('2026-12-07', 17), deliverBefore: at('2026-12-07', 19, 5) }),
    );
    expect(r.dto.afterHours).toMatchObject({
      available: true,
      serviceId: 'ah',
      suggested: true,
      included: true,
      lockedOn: false,
      inside: true,
      needsTimes: false,
      note: 'Deliver-by 19:05 Mon falls in after hours (weekdays 18:00–08:00, weekends all day).',
    });
    expect(r.dto.services.at(-1)).toMatchObject({ additionalServiceId: 'ah', isAfterHours: true, price: 45 });
    expect(r.dto.final.total).toBe(214.7);
    expect(r.dto.card?.total).toBe(214.7);
    expect(r.dto.needsReason).toEqual([]);
  });

  it('excluding a suggested charge needs a reason; the card total keeps it', async () => {
    const r = await calculateQuote(
      input({ pickupAfter: at('2026-12-07', 17), deliverBefore: at('2026-12-07', 19, 5), afterHours: false }),
    );
    expect(r.dto.afterHours.included).toBe(false);
    expect(r.dto.final.total).toBe(163.85);
    expect(r.dto.card?.total).toBe(214.7);
    expect(r.dto.needsReason).toEqual([{ key: 'afterHours', label: 'After Hour Charge' }]);
    expect(r.save.impacts.afterHours).toBe(-50.85);
  });

  it('not suggested inside business hours', async () => {
    const r = await calculateQuote(input());
    expect(r.dto.afterHours).toMatchObject({
      suggested: false,
      included: false,
      inside: false,
      note: 'Pickup and deliver-by are inside business hours (after hours: weekdays 18:00–08:00, weekends all day).',
    });
    expect(r.dto.services.some((s) => s.isAfterHours)).toBe(false);
  });

  it('suggested false with the level-excluded note', async () => {
    m(repo.findLevelAfterHours).mockResolvedValue(null as never);
    const r = await calculateQuote(
      input({ pickupAfter: at('2026-12-07', 17), deliverBefore: at('2026-12-07', 19, 5) }),
    );
    expect(r.dto.afterHours.suggested).toBe(false);
    expect(r.dto.afterHours.included).toBe(false);
    expect(r.dto.afterHours.note).toBe("5 Ton Truck doesn't include the After Hour Charge on Apple Express 2026.");
  });

  it('needsTimes blocker when included without both times', async () => {
    const r = await calculateQuote(input({ pickupAfter: null, deliverBefore: null, afterHours: true }));
    expect(r.dto.afterHours.suggested).toBeNull();
    expect(r.dto.afterHours.needsTimes).toBe(true);
    expect(r.dto.blockers).toContain('Enter the pickup-after and deliver-by times — the After Hour Charge needs them.');
    expect(r.dto.complete).toBe(false);
  });

  it('ticked on the order → lockedOn, included regardless of the switch, no reason asked', async () => {
    const r = await calculateQuote(input({ additionalServiceIds: ['lg', 'ah'], afterHours: false }));
    expect(r.dto.afterHours).toMatchObject({ lockedOn: true, included: true, suggested: false });
    expect(r.dto.needsReason).toEqual([]);
    expect(r.dto.card?.total).toBe(214.7);
  });

  it('refuses afterHours=true when no After Hour Charge exists', async () => {
    m(repo.findAfterHoursService).mockResolvedValue(null as never);
    await expect(calculateQuote(input({ afterHours: true }))).rejects.toThrow('There is no After Hour Charge set up');
  });
});

describe('blockers and pricedOn', () => {
  it('NO_MATCH lists the carriage values still to type', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    const r = await calculateQuote(input({ overrides: { base: 60 } }));
    expect(r.dto.blockers).toEqual(['Enter: Free km, Price per km, Free waiting (min), Waiting price per min']);
    expect(r.dto.complete).toBe(false);
    expect(r.dto.waitingTerms.text).toBe('Waiting terms need the waiting values.');
  });

  it("uses deliver-by's business day to pick the card", async () => {
    // 23:30 on the business clock: in Toronto that is already the next UTC day.
    const deliverBefore = at('2026-03-10', 23, 30);
    const r = await calculateQuote(input({ pickupAfter: at('2026-03-10', 20), deliverBefore }));
    expect(r.dto.match.pricedOn).toBe('2026-03-10');
    expect(repo.findCardInForce).toHaveBeenCalledWith('c1', dayValue('2026-03-10'));
  });

  it('the same input hashes the same; a different override does not', async () => {
    const a = await calculateQuote(input());
    const b = await calculateQuote(input());
    const c = await calculateQuote(input({ overrides: { base: 81 } }));
    expect(b.dto.calcHash).toBe(a.dto.calcHash);
    expect(b.dto.inputsKey).toBe(a.dto.inputsKey);
    expect(c.dto.calcHash).not.toBe(a.dto.calcHash);
    expect(c.dto.inputsKey).toBe(a.dto.inputsKey);
  });

  it('rejects an unknown or inactive client and an unknown level', async () => {
    m(repo.findClientForQuote).mockResolvedValueOnce(null as never);
    await expect(calculateQuote(input())).rejects.toThrow('Unknown customer');
    m(repo.findClientForQuote).mockResolvedValueOnce({ ...APPLE, active: false } as never);
    await expect(calculateQuote(input())).rejects.toThrow('Customer "Apple Express" is inactive');
    m(repo.findClientForQuote).mockResolvedValueOnce({ ...APPLE, code: 'WLK', name: 'Walk-in', active: false } as never);
    await expect(calculateQuote(input())).rejects.toMatchObject({ status: 400 });
    m(repo.findServiceLevel).mockResolvedValueOnce(null as never);
    await expect(calculateQuote(input())).rejects.toThrow('That service level does not exist');
  });
});
