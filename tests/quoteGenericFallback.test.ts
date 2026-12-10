import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Every repository/provider is mocked: nothing here touches the database or Google.
vi.mock('../src/modules/quotes/quotes.repository.js', () => ({
  findClientForQuote: vi.fn(),
  findServiceLevel: vi.fn(),
  findCardInForce: vi.fn(),
  findLatestCard: vi.fn(),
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
import { billableDistanceM } from '../src/modules/routing/routing.google.js';
import { calculateQuote, clearDistanceCache, resolveCardMatch } from '../src/modules/quotes/quotes.calculate.js';
import type { CalculateQuoteInput } from '../src/schemas/quote.schema.js';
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
  isGeneric: false,
  zoneList: { name: 'GTA' },
};
const GENERIC = {
  id: 'gen',
  name: 'Generic',
  levyPct: 0,
  currency: 'CAD',
  zoneListId: 'zlg',
  validFrom: new Date('2000-01-01T00:00:00.000Z'),
  validTo: new Date('2099-12-31T00:00:00.000Z'),
  active: true,
  isGeneric: true,
  zoneList: { name: 'Generic' },
};
const RATE = { id: 'rr1', baseRate: 80, freeKm: 0, ratePerKm: 2, freeWaitMinutes: 50, waitRatePerMinute: 0.75, active: true };
const GEN_RATE = { id: 'rrg', baseRate: 99, freeKm: 5, ratePerKm: 3, freeWaitMinutes: 15, waitRatePerMinute: 1, active: true };
const ZONE_HIT = { ok: true, zoneId: 'z1', zoneName: 'Zone A', matched: 'L5B', via: 'FSA' };
const GEN_ZONE_HIT = { ok: true, zoneId: 'zg1', zoneName: 'Ontario', matched: 'L5B', via: 'FSA' };
const ZONE_MISS = { ok: false, reason: 'ZONE_NOT_FOUND' };
const INVALID = { ok: false, reason: 'INVALID_POSTAL_CODE' };

/** A business wall-clock time. 2026-12-08 is a Tuesday. */
const at = (day: string, h: number, min = 0) => businessTimeToMoment(day, h, min);
const ON = new Date(at('2026-12-08', 12));
const DAY = dayValue('2026-12-08');

const args = (over: Partial<Parameters<typeof resolveCardMatch>[0]> = {}) => ({
  client: { id: 'c1', name: 'Apple Express' },
  level: { id: 'sl1', name: '5 Ton Truck' },
  dropPostcode: 'L5B 2C9',
  on: ON,
  ...over,
});

/** resolveZoneLoose answers per zone list: the customer's list and Generic's list separately. */
function zones(own: unknown, generic: unknown) {
  m(resolveZoneLoose).mockImplementation((async (zoneListId: string) =>
    zoneListId === 'zlg' ? generic : own) as never);
}

/** findRouteRate answers per card. */
function rates(own: unknown, generic: unknown) {
  m(repo.findRouteRate).mockImplementation((async (rateCardId: string) =>
    rateCardId === 'gen' ? generic : own) as never);
}

beforeEach(() => {
  vi.resetAllMocks();
  clearDistanceCache();
  m(repo.findClientForQuote).mockResolvedValue(APPLE as never);
  m(repo.findServiceLevel).mockResolvedValue({ id: 'sl1', name: '5 Ton Truck', active: true } as never);
  m(repo.findCardInForce).mockResolvedValue(CARD as never);
  m(repo.findLatestCard).mockResolvedValue(null as never);
  m(repo.findGenericCardInForce).mockResolvedValue(GENERIC as never);
  rates(RATE, GEN_RATE);
  zones(ZONE_HIT, GEN_ZONE_HIT);
  m(repo.findAfterHoursService).mockResolvedValue(null as never);
  m(repo.findServicesByIds).mockResolvedValue([] as never);
  m(repo.getTaxPct).mockResolvedValue(13 as never);
  m(servicesFor).mockResolvedValue([] as never);
  m(billableDistanceM).mockResolvedValue(30000 as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Generic card fallback', () => {
  it("the customer's own card still wins when it matches; Generic is never looked up", async () => {
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('MATCHED');
    expect(r.card).toMatchObject({ id: 'rc1', name: 'Apple Express 2026', isGeneric: false });
    expect(r.rate?.id).toBe('rr1');
    expect(repo.findGenericCardInForce).not.toHaveBeenCalled();
  });

  it('no card → Generic MATCHED', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('MATCHED');
    expect(r.reason).toBeNull();
    expect(r.message).toBeNull();
    expect(r.card).toMatchObject({ id: 'gen', name: 'Generic', isGeneric: true, inForce: true, zoneListName: 'Generic' });
    expect(r.zone).toEqual({ id: 'zg1', name: 'Ontario', matched: 'L5B', via: 'FSA' });
    expect(r.rate).toEqual({ id: 'rrg', baseRate: 99, freeKm: 5, ratePerKm: 3, freeWaitMinutes: 15, waitRatePerMinute: 1 });
    expect(repo.findGenericCardInForce).toHaveBeenCalledWith(DAY);
    expect(resolveZoneLoose).toHaveBeenCalledWith('zlg', 'L5B 2C9');
    expect(repo.findRouteRate).toHaveBeenCalledWith('gen', 'sl1', 'zg1');
  });

  it('card not in force → Generic MATCHED', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    m(repo.findLatestCard).mockResolvedValue({ ...CARD, active: false } as never);
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('MATCHED');
    expect(r.card?.id).toBe('gen');
  });

  it('card misses the zone → Generic MATCHED', async () => {
    zones(ZONE_MISS, GEN_ZONE_HIT);
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('MATCHED');
    expect(r.card).toMatchObject({ id: 'gen', name: 'Generic' });
    expect(r.rate?.id).toBe('rrg');
    expect(resolveZoneLoose).toHaveBeenNthCalledWith(1, 'zl1', 'L5B 2C9');
    expect(resolveZoneLoose).toHaveBeenNthCalledWith(2, 'zlg', 'L5B 2C9');
  });

  it('card has no price for the level → Generic MATCHED', async () => {
    rates({ ...RATE, active: false }, GEN_RATE);
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('MATCHED');
    expect(r.card?.id).toBe('gen');
  });

  it('card with no zone list → Generic MATCHED, and the customer list is never resolved', async () => {
    m(repo.findCardInForce).mockResolvedValue({ ...CARD, zoneListId: null, zoneList: null } as never);
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('MATCHED');
    expect(r.card?.id).toBe('gen');
    expect(resolveZoneLoose).toHaveBeenCalledTimes(1);
    expect(resolveZoneLoose).toHaveBeenCalledWith('zlg', 'L5B 2C9');
  });

  it('card with no zone list and no Generic → POSTCODE_NOT_IN_ZONE naming the card', async () => {
    m(repo.findCardInForce).mockResolvedValue({ ...CARD, zoneListId: null, zoneList: null } as never);
    m(repo.findGenericCardInForce).mockResolvedValue(null as never);
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('NO_MATCH');
    expect(r.reason).toBe('POSTCODE_NOT_IN_ZONE');
    expect(r.message).toBe('No matching rate card — Apple Express 2026 has no zone list');
    expect(r.card).toMatchObject({ id: 'rc1', zoneListId: null, zoneListName: null });
    expect(resolveZoneLoose).not.toHaveBeenCalled();
  });

  it("both miss the zone → the customer's original reason, message and card", async () => {
    zones(ZONE_MISS, ZONE_MISS);
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('NO_MATCH');
    expect(r.reason).toBe('POSTCODE_NOT_IN_ZONE');
    expect(r.message).toBe('No matching rate card — postcode L5B 2C9 is not in the "GTA" zone list');
    expect(r.card).toMatchObject({ id: 'rc1', name: 'Apple Express 2026', inForce: true, isGeneric: false });
    expect(r.zone).toBeNull();
    expect(r.rate).toBeNull();
    expect(repo.findGenericCardInForce).toHaveBeenCalledWith(DAY);
  });

  it("both have no price for the level → the customer's NO_RATE_FOR_LEVEL with its zone", async () => {
    rates(null, null);
    const r = await resolveCardMatch(args());
    expect(r.reason).toBe('NO_RATE_FOR_LEVEL');
    expect(r.message).toBe('No matching rate card — Apple Express 2026 has no 5 Ton Truck price for zone Zone A');
    expect(r.card?.id).toBe('rc1');
    expect(r.zone?.id).toBe('z1');
  });

  it('no card and Generic misses → NO_CARD exactly as before', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    zones(ZONE_HIT, ZONE_MISS);
    const r = await resolveCardMatch(args());
    expect(r.status).toBe('NO_MATCH');
    expect(r.reason).toBe('NO_CARD');
    expect(r.message).toBe('No matching rate card — Apple Express has no rate card');
    expect(r.card).toBeNull();
  });

  it('no card and no Generic card in force → NO_CARD', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    m(repo.findGenericCardInForce).mockResolvedValue(null as never);
    const r = await resolveCardMatch(args());
    expect(r.reason).toBe('NO_CARD');
    expect(r.card).toBeNull();
    expect(resolveZoneLoose).not.toHaveBeenCalled();
  });

  it('invalid postcode → no fallback', async () => {
    zones(INVALID, GEN_ZONE_HIT);
    const r = await resolveCardMatch(args({ dropPostcode: 'ZZZ' }));
    expect(r.status).toBe('NO_MATCH');
    expect(r.reason).toBe('INVALID_POSTCODE');
    expect(r.message).toBe('No matching rate card — drop postcode "ZZZ" is not a Canadian postcode');
    expect(r.card?.id).toBe('rc1');
    expect(repo.findGenericCardInForce).not.toHaveBeenCalled();
  });

  it('missing drop postcode → no fallback', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    const r = await resolveCardMatch(args({ dropPostcode: '  ' }));
    expect(r.reason).toBe('NO_CARD');
    expect(repo.findGenericCardInForce).not.toHaveBeenCalled();
  });
});

describe('calculateQuote on the Generic card', () => {
  const input = (over: Partial<CalculateQuoteInput> = {}): CalculateQuoteInput => ({
    clientId: 'c1',
    serviceLevelId: 'sl1',
    additionalServiceIds: [],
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

  it('a customer with no card is quoted from Generic, named like any card', async () => {
    m(repo.findCardInForce).mockResolvedValue(null as never);
    const r = await calculateQuote(input());
    expect(r.dto.match.reasonCode).toBeNull();
    expect(r.dto.match.card).toEqual({ id: 'gen', name: 'Generic' });
    expect(r.save.header.rateCardId).toBe('gen');
    expect(r.save.header.routeRateId).toBe('rrg');
    expect(servicesFor).toHaveBeenCalledWith('gen', 'sl1');
  });
});
