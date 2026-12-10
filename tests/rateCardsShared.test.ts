/**
 * Shared rate cards, with the repository mocked: nothing here touches a database.
 *
 * Covers the rules the service owns on top of the link table — the friendly
 * overlap 409, the Generic card's two refusals, and a card created with no
 * customers and no zone list.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/modules/rateCards/rateCards.repository.js', () => ({
  listCards: vi.fn(),
  findCardById: vi.fn(),
  findOverlappingCard: vi.fn(async () => null),
  findOverlappingLink: vi.fn(async () => null),
  createCard: vi.fn(),
  updateCard: vi.fn(),
  deleteCard: vi.fn(async () => ({ id: 'x' })),
  addClientLink: vi.fn(async () => ({ rateCardId: 'x', clientId: 'y' })),
  removeClientLink: vi.fn(async () => 1),
  isOverlapViolation: vi.fn(() => false),
  countCardUsage: vi.fn(async () => ({ invoiceLines: 0, unbilledJobs: 0 })),
  listRates: vi.fn(async () => []),
  findRateById: vi.fn(),
  upsertRate: vi.fn(),
  findRateByRoute: vi.fn(async () => null),
  deleteRate: vi.fn(),
  deleteServiceLevelFromCard: vi.fn(),
  listCardLevelServices: vi.fn(async () => []),
  listServicesForCard: vi.fn(async () => []),
  putCardServices: vi.fn(),
  findAdditionalServicesByIds: vi.fn(async () => []),
  findClientById: vi.fn(),
  findClientsByIds: vi.fn(async () => []),
  findZoneListById: vi.fn(),
  countZonesInList: vi.fn(async () => 1),
  findServiceLevelById: vi.fn(async (id: string) => ({ id, name: 'Same Day' })),
}));

vi.mock('../src/modules/zones/zones.service.js', () => ({
  resolveZoneLoose: vi.fn(),
}));

import * as repo from '../src/modules/rateCards/rateCards.repository.js';
import * as zones from '../src/modules/zones/zones.service.js';
import {
  addClientToCard,
  createRateCard,
  deleteRateCard,
  putRouteRate,
  quoteRateCard,
  removeClientFromCard,
  updateRateCard,
} from '../src/modules/rateCards/rateCards.service.js';
import { AppError } from '../src/utils/httpError.js';

const m = vi.mocked(repo);

function cardRow(over: Partial<Record<string, unknown>> = {}): repo.CardRow {
  return {
    id: 'card-new',
    name: 'Retail 2027',
    zoneListId: 'zl-1',
    validFrom: new Date('2027-01-01T00:00:00Z'),
    validTo: new Date('2027-12-31T00:00:00Z'),
    currency: 'CAD',
    active: true,
    memo: null,
    levyPct: '0',
    isGeneric: false,
    revision: 1,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    clients: [],
    zoneList: { id: 'zl-1', name: 'GTA' },
    _count: { rates: 0 },
    ...over,
  } as unknown as repo.CardRow;
}

const generic = () =>
  cardRow({
    id: 'card-generic',
    name: 'Generic',
    isGeneric: true,
    zoneListId: 'zl-generic',
    zoneList: { id: 'zl-generic', name: 'Generic' },
    validFrom: new Date('2000-01-01T00:00:00Z'),
    validTo: new Date('2099-12-31T00:00:00Z'),
  });

async function caught(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected a rejection');
}

beforeEach(() => {
  vi.clearAllMocks();
  m.findOverlappingCard.mockResolvedValue(null);
  m.findOverlappingLink.mockResolvedValue(null);
  m.isOverlapViolation.mockReturnValue(false);
});

describe('addClientToCard', () => {
  it('refuses a customer already on another active card for these dates, naming both', async () => {
    m.findCardById.mockResolvedValue(cardRow());
    m.findClientById.mockResolvedValue({ id: 'c-daraz', name: 'Daraz', active: true });
    m.findOverlappingCard.mockResolvedValue({
      id: 'card-old',
      name: 'Daraz 2027',
      validFrom: new Date('2027-06-01T00:00:00Z'),
      validTo: new Date('2028-05-31T00:00:00Z'),
    });

    const err = await caught(addClientToCard('card-new', 'c-daraz'));

    expect(err).toBeInstanceOf(AppError);
    expect(err.status).toBe(409);
    expect(err.message).toBe(
      'Daraz already has an active rate card for these dates: Daraz 2027 (2027-06-01 – 2028-05-31).',
    );
    expect(err.details).toEqual({ conflictCardId: 'card-old', conflictCardName: 'Daraz 2027' });
    expect(m.findOverlappingCard).toHaveBeenCalledWith(
      'c-daraz',
      new Date('2027-01-01T00:00:00Z'),
      new Date('2027-12-31T00:00:00Z'),
      'card-new',
    );
    expect(m.addClientLink).not.toHaveBeenCalled();
  });

  it('refuses to put a customer on the Generic card with a 400', async () => {
    m.findCardById.mockResolvedValue(generic());

    const err = await caught(addClientToCard('card-generic', 'c-daraz'));

    expect(err.status).toBe(400);
    expect(err.message).toBe(
      "The Generic card applies to every customer without a matching card; customers can't be added to it.",
    );
    expect(m.addClientLink).not.toHaveBeenCalled();
  });

  it('links a free customer and returns the card with them on it', async () => {
    const daraz = { id: 'c-daraz', name: 'Daraz', code: 'DRZ' };
    m.findCardById
      .mockResolvedValueOnce(cardRow())
      .mockResolvedValueOnce(cardRow({ clients: [{ client: daraz }] }));
    m.findClientById.mockResolvedValue({ id: 'c-daraz', name: 'Daraz', active: true });

    const dto = await addClientToCard('card-new', 'c-daraz');

    expect(m.addClientLink).toHaveBeenCalledWith('card-new', 'c-daraz');
    expect(dto.clients).toEqual([daraz]);
  });

  it('turns a lost race on the exclusion constraint into the same friendly 409', async () => {
    m.findCardById.mockResolvedValue(cardRow());
    m.findClientById.mockResolvedValue({ id: 'c-tcs', name: 'TCS', active: true });
    m.addClientLink.mockRejectedValueOnce(new Error('exclusion'));
    m.isOverlapViolation.mockReturnValue(true);
    m.findOverlappingLink.mockResolvedValue({
      client: { id: 'c-tcs', name: 'TCS' },
      rateCard: {
        id: 'card-race',
        name: 'TCS Express',
        validFrom: new Date('2027-01-01T00:00:00Z'),
        validTo: new Date('2027-03-31T00:00:00Z'),
      },
    });

    const err = await caught(addClientToCard('card-new', 'c-tcs'));

    expect(err.status).toBe(409);
    expect(err.message).toBe(
      'TCS already has an active rate card for these dates: TCS Express (2027-01-01 – 2027-03-31).',
    );
  });
});

describe('removeClientFromCard', () => {
  it('404s for a customer who is not on the card', async () => {
    m.findCardById.mockResolvedValue(cardRow());
    m.removeClientLink.mockResolvedValueOnce(0);

    const err = await caught(removeClientFromCard('card-new', 'c-nobody'));
    expect(err.status).toBe(404);
  });
});

describe('deleteRateCard', () => {
  it('refuses the Generic card with a 409 and deletes nothing', async () => {
    m.findCardById.mockResolvedValue(generic());

    const err = await caught(deleteRateCard('card-generic'));

    expect(err.status).toBe(409);
    expect(err.message).toBe("The Generic rate card can't be deleted. Deactivate it instead.");
    expect(m.deleteCard).not.toHaveBeenCalled();
    expect(m.countCardUsage).not.toHaveBeenCalled();
  });

  it('counts unbilled jobs across every customer on the card', async () => {
    m.findCardById.mockResolvedValue(
      cardRow({
        clients: [
          { client: { id: 'c-a', name: 'Apple Express', code: 'APX' } },
          { client: { id: 'c-b', name: 'Daraz', code: 'DRZ' } },
        ],
      }),
    );
    m.countCardUsage.mockResolvedValueOnce({ invoiceLines: 0, unbilledJobs: 2 });

    const err = await caught(deleteRateCard('card-new'));

    expect(err.status).toBe(409);
    expect(m.countCardUsage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'card-new', clientIds: ['c-a', 'c-b'] }),
    );
    expect(m.deleteCard).not.toHaveBeenCalled();
  });
});

describe('createRateCard', () => {
  it('creates a card with no customers and no zone list', async () => {
    m.createCard.mockImplementation(async (data) =>
      cardRow({ name: data.name, zoneListId: null, zoneList: null }),
    );

    const dto = await createRateCard({
      name: 'Draft card',
      validFrom: new Date('2027-01-01T00:00:00Z'),
      validTo: new Date('2027-12-31T00:00:00Z'),
    });

    expect(m.createCard).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Draft card', zoneListId: null }),
      [],
    );
    expect(m.findZoneListById).not.toHaveBeenCalled();
    expect(m.findOverlappingLink).not.toHaveBeenCalled();
    expect(dto).toMatchObject({
      name: 'Draft card',
      clients: [],
      zoneList: null,
      isGeneric: false,
      revision: 1,
    });
  });

  it('refuses customers already on an active card for these dates, naming customer and card', async () => {
    m.findClientsByIds.mockResolvedValue([
      { id: 'c-a', name: 'Apple Express', active: true },
      { id: 'c-b', name: 'Daraz', active: true },
    ]);
    m.findZoneListById.mockResolvedValue({ id: 'zl-1', name: 'GTA', active: true });
    m.findOverlappingLink.mockResolvedValue({
      client: { id: 'c-b', name: 'Daraz' },
      rateCard: {
        id: 'card-old',
        name: 'Daraz 2027',
        validFrom: new Date('2027-01-01T00:00:00Z'),
        validTo: new Date('2027-12-31T00:00:00Z'),
      },
    });

    const err = await caught(
      createRateCard({
        name: 'Shared 2027',
        clientIds: ['c-a', 'c-b', 'c-a'],
        zoneListId: 'zl-1',
        validFrom: new Date('2027-01-01T00:00:00Z'),
        validTo: new Date('2027-12-31T00:00:00Z'),
      }),
    );

    expect(err.status).toBe(409);
    expect(err.message).toBe(
      'Daraz already has an active rate card for these dates: Daraz 2027 (2027-01-01 – 2027-12-31).',
    );
    expect(m.findOverlappingLink).toHaveBeenCalledWith(
      ['c-a', 'c-b'],
      new Date('2027-01-01T00:00:00Z'),
      new Date('2027-12-31T00:00:00Z'),
      undefined,
    );
    expect(m.createCard).not.toHaveBeenCalled();
  });
});

describe('updateRateCard', () => {
  it('re-checks every customer on the card when it is switched back on', async () => {
    m.findCardById.mockResolvedValue(
      cardRow({
        active: false,
        clients: [{ client: { id: 'c-a', name: 'Apple Express', code: 'APX' } }],
      }),
    );
    m.findOverlappingLink.mockResolvedValue({
      client: { id: 'c-a', name: 'Apple Express' },
      rateCard: {
        id: 'card-live',
        name: 'Apple 2027',
        validFrom: new Date('2027-02-01T00:00:00Z'),
        validTo: new Date('2027-02-28T00:00:00Z'),
      },
    });

    const err = await caught(updateRateCard('card-new', { active: true }));

    expect(err.status).toBe(409);
    expect(err.message).toContain('Apple Express already has an active rate card');
    expect(m.findOverlappingLink).toHaveBeenCalledWith(
      ['c-a'],
      expect.any(Date),
      expect.any(Date),
      'card-new',
    );
    expect(m.updateCard).not.toHaveBeenCalled();
  });

  it('clears the zone list with null while the card has no rates', async () => {
    m.findCardById.mockResolvedValue(cardRow());
    m.updateCard.mockResolvedValue(cardRow({ zoneListId: null, zoneList: null }));

    const dto = await updateRateCard('card-new', { zoneListId: null });

    expect(m.updateCard).toHaveBeenCalledWith('card-new', { zoneList: { disconnect: true } });
    expect(dto.zoneList).toBeNull();
  });
});

describe('cards with no zone list', () => {
  it('refuses a route rate until a zone list is chosen', async () => {
    m.findCardById.mockResolvedValue(cardRow({ zoneListId: null, zoneList: null }));

    const err = await caught(
      putRouteRate('card-new', {
        serviceLevelId: 'sl-1',
        toZoneId: 'z-1',
        baseRate: 10,
        freeKm: 0,
        ratePerKm: 0,
        freeWaitMinutes: 0,
        waitRatePerMinute: 0,
      }),
    );

    expect(err.status).toBe(400);
    expect(err.message).toBe('Choose a zone list for this card first.');
    expect(m.upsertRate).not.toHaveBeenCalled();
  });

  it('quotes as "not in its zones" instead of crashing', async () => {
    m.findCardById.mockResolvedValue(cardRow({ zoneListId: null, zoneList: null }));

    const q = await quoteRateCard('card-new', {
      deliveryPostalCode: 'L5B 1M2',
      serviceLevelId: 'sl-1',
      distanceKm: 10,
      waitMinutes: 0,
      additionalServiceIds: [],
      taxPct: 0,
    });

    expect(q.ok).toBe(false);
    expect(q.reason).toBe('POSTCODE_NOT_IN_ZONE');
    expect(q.terms).toBeNull();
    expect(q.card.clients).toEqual([]);
    expect(zones.resolveZoneLoose).not.toHaveBeenCalled();
  });
});

describe('quoteRateCard', () => {
  it('returns the matched rate terms on a customer-less (Generic) card', async () => {
    m.findCardById.mockResolvedValue(generic());
    vi.mocked(zones.resolveZoneLoose).mockResolvedValue({
      ok: true,
      zoneId: 'z-1',
      zoneName: 'Zone 1',
      matched: 'L5B',
      via: 'FSA',
    } as Awaited<ReturnType<typeof zones.resolveZoneLoose>>);
    m.findRateByRoute.mockResolvedValue({
      id: 'r-1',
      serviceLevelId: 'sl-1',
      toZoneId: 'z-1',
      baseRate: '20',
      freeKm: '4',
      ratePerKm: '1.5',
      freeWaitMinutes: 10,
      waitRatePerMinute: '0.75',
      active: true,
      updatedAt: new Date(),
      serviceLevel: { id: 'sl-1', name: 'Same Day' },
      toZone: { id: 'z-1', name: 'Zone 1' },
    } as unknown as repo.RateRow);

    const q = await quoteRateCard('card-generic', {
      deliveryPostalCode: 'L5B 1M2',
      serviceLevelId: 'sl-1',
      distanceKm: 12,
      waitMinutes: 30,
      additionalServiceIds: [],
      taxPct: 0,
    });

    expect(q.ok).toBe(true);
    expect(q.reason).toBeNull();
    expect(q.terms).toEqual({ freeKm: 4, ratePerKm: 1.5, freeWaitMinutes: 10, waitRatePerMinute: 0.75 });
    expect(q.card).toMatchObject({ isGeneric: true, clients: [] });
    // 20 base + (12 - 4) x 1.5 + (30 - 10) x 0.75
    expect(q.total).toBe(20 + 12 + 15);
  });

  it('reports a level the card never priced as NO_RATE_FOR_LEVEL', async () => {
    m.findCardById.mockResolvedValue(cardRow());
    vi.mocked(zones.resolveZoneLoose).mockResolvedValue({
      ok: true,
      zoneId: 'z-1',
      zoneName: 'Zone 1',
      matched: 'L5B',
      via: 'FSA',
    } as Awaited<ReturnType<typeof zones.resolveZoneLoose>>);
    m.findRateByRoute.mockResolvedValue(null);

    const q = await quoteRateCard('card-new', {
      deliveryPostalCode: 'L5B 1M2',
      serviceLevelId: 'sl-1',
      distanceKm: 0,
      waitMinutes: 0,
      additionalServiceIds: [],
      taxPct: 0,
    });

    expect(q.ok).toBe(false);
    expect(q.reason).toBe('NO_RATE_FOR_LEVEL');
  });
});
