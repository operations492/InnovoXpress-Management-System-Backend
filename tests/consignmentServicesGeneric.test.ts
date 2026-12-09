import { beforeEach, describe, expect, it, vi } from 'vitest';

// Pure unit test: the repository is mocked, so nothing here touches a database.
vi.mock('../src/modules/consignments/consignments.repository.js', () => ({
  findClientById: vi.fn(),
  findServicesForClient: vi.fn(),
  findGenericCardServices: vi.fn(),
}));
vi.mock('../src/modules/consignments/consignments.distance.js', () => ({
  refreshBillableDistance: vi.fn(),
}));
vi.mock('../src/utils/push.js', () => ({ sendPush: vi.fn() }));

const repo = await import('../src/modules/consignments/consignments.repository.js');
const { listServicesForClient } = await import('../src/modules/consignments/consignments.service.js');
const { businessToday } = await import('../src/utils/businessTime.js');

const mocked = repo as unknown as {
  findClientById: ReturnType<typeof vi.fn>;
  findServicesForClient: ReturnType<typeof vi.fn>;
  findGenericCardServices: ReturnType<typeof vi.fn>;
};

function card(id: string, name: string, zoneListId: string | null, serviceName: string) {
  return {
    id,
    name,
    zoneListId,
    services: [
      {
        rate: 12.5,
        serviceLevelId: 'lvl-a',
        additionalService: { id: `svc-${id}`, name: serviceName, defaultRate: 9 },
      },
    ],
    rates: [
      { serviceLevel: { id: 'lvl-b', name: 'Expedite', sortOrder: 2 } },
      { serviceLevel: { id: 'lvl-a', name: 'Standard', sortOrder: 1 } },
      { serviceLevel: { id: 'lvl-b', name: 'Expedite', sortOrder: 2 } },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocked.findClientById.mockResolvedValue({ id: 'c1', name: 'Daraz' });
});

describe('listServicesForClient — Generic fallback', () => {
  it("uses the customer's own card and never asks for Generic when it is in force", async () => {
    mocked.findServicesForClient.mockResolvedValue(card('own', 'Daraz 2026', 'zl1', 'Tailgate'));

    const out = await listServicesForClient('c1', 'lvl-a');

    expect(out.rateCard).toEqual({ id: 'own', name: 'Daraz 2026' });
    expect(out.problem).toBeNull();
    expect(out.services).toEqual([{ id: 'svc-own', name: 'Tailgate', rate: 12.5, override: true }]);
    expect(out.serviceLevels).toEqual([
      { id: 'lvl-a', name: 'Standard' },
      { id: 'lvl-b', name: 'Expedite' },
    ]);
    expect(mocked.findGenericCardServices).not.toHaveBeenCalled();
  });

  it('looks the card up on the business day, not a raw moment', async () => {
    mocked.findServicesForClient.mockResolvedValue(card('own', 'Daraz 2026', 'zl1', 'Tailgate'));

    await listServicesForClient('c1');

    const [clientId, on] = mocked.findServicesForClient.mock.calls[0]!;
    expect(clientId).toBe('c1');
    expect((on as Date).toISOString()).toBe(businessToday().toISOString());
  });

  it('falls back to the Generic card, and names it, when the customer has no card in force', async () => {
    mocked.findServicesForClient.mockResolvedValue(null);
    mocked.findGenericCardServices.mockResolvedValue(card('gen', 'Generic', 'zlg', 'Liftgate'));

    const out = await listServicesForClient('c1', 'lvl-a');

    expect(out.rateCard).toEqual({ id: 'gen', name: 'Generic' });
    expect(out.problem).toBeNull();
    expect(out.services.map((s) => s.name)).toEqual(['Liftgate']);
    expect(mocked.findGenericCardServices).toHaveBeenCalledTimes(1);
  });

  it("falls back to Generic when the customer's card has no zone list", async () => {
    mocked.findServicesForClient.mockResolvedValue(card('own', 'Daraz draft', null, 'Tailgate'));
    mocked.findGenericCardServices.mockResolvedValue(card('gen', 'Generic', 'zlg', 'Liftgate'));

    const out = await listServicesForClient('c1');

    expect(out.rateCard).toEqual({ id: 'gen', name: 'Generic' });
  });

  it("keeps the customer's own card when Generic is unavailable", async () => {
    mocked.findServicesForClient.mockResolvedValue(card('own', 'Daraz draft', null, 'Tailgate'));
    mocked.findGenericCardServices.mockResolvedValue(null);

    const out = await listServicesForClient('c1');

    expect(out.rateCard).toEqual({ id: 'own', name: 'Daraz draft' });
  });

  it('reports the same problem as before when neither card is in force', async () => {
    mocked.findServicesForClient.mockResolvedValue(null);
    mocked.findGenericCardServices.mockResolvedValue(null);

    const out = await listServicesForClient('c1');

    expect(out).toEqual({
      rateCard: null,
      problem: 'Daraz has no active rate card today, so no charges can be priced.',
      services: [],
      serviceLevels: [],
    });
  });

  it('ignores a Generic card that has no zone list', async () => {
    mocked.findServicesForClient.mockResolvedValue(null);
    mocked.findGenericCardServices.mockResolvedValue(card('gen', 'Generic', null, 'Liftgate'));

    const out = await listServicesForClient('c1');

    expect(out.rateCard).toBeNull();
  });

  it('is a 404 for an unknown customer', async () => {
    mocked.findClientById.mockResolvedValue(null);

    await expect(listServicesForClient('nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('listServicesForClient — one price per service, for the chosen service level', () => {
  // The same service priced on two levels: $23 on Car (L1), $43 on Truck (L2).
  // Rows arrive in no fixed level order, as they do from the database.
  function twoLevelCard(id: string, name: string) {
    return {
      id,
      name,
      zoneListId: 'zl1',
      services: [
        { rate: 43, serviceLevelId: 'L2', additionalService: { id: 'svc-dg', name: 'Dangerous goods', defaultRate: 30 } },
        { rate: 23, serviceLevelId: 'L1', additionalService: { id: 'svc-dg', name: 'Dangerous goods', defaultRate: 30 } },
        { rate: null, serviceLevelId: 'L1', additionalService: { id: 'svc-tg', name: 'Tailgate', defaultRate: 9 } },
      ],
      rates: [
        { serviceLevel: { id: 'L2', name: 'Truck', sortOrder: 2 } },
        { serviceLevel: { id: 'L1', name: 'Car', sortOrder: 1 } },
      ],
    };
  }

  it("returns only the chosen level's price — L1", async () => {
    mocked.findServicesForClient.mockResolvedValue(twoLevelCard('own', 'Daraz 2026'));

    const out = await listServicesForClient('c1', 'L1');

    expect(out.services).toEqual([
      { id: 'svc-dg', name: 'Dangerous goods', rate: 23, override: true },
      { id: 'svc-tg', name: 'Tailgate', rate: 9, override: false },
    ]);
  });

  it("returns only the chosen level's price — L2", async () => {
    mocked.findServicesForClient.mockResolvedValue(twoLevelCard('own', 'Daraz 2026'));

    const out = await listServicesForClient('c1', 'L2');

    expect(out.services).toEqual([{ id: 'svc-dg', name: 'Dangerous goods', rate: 43, override: true }]);
  });

  it('returns no card services before a level is chosen, leaving the card and its levels as they were', async () => {
    mocked.findServicesForClient.mockResolvedValue(twoLevelCard('own', 'Daraz 2026'));

    const withNull = await listServicesForClient('c1', null);
    const withNothing = await listServicesForClient('c1');

    for (const out of [withNull, withNothing]) {
      expect(out.rateCard).toEqual({ id: 'own', name: 'Daraz 2026' });
      expect(out.problem).toBeNull();
      expect(out.services).toEqual([]);
      expect(out.serviceLevels).toEqual([
        { id: 'L1', name: 'Car' },
        { id: 'L2', name: 'Truck' },
      ]);
    }
  });

  it('filters the Generic fallback by level the same way', async () => {
    mocked.findServicesForClient.mockResolvedValue(null);
    mocked.findGenericCardServices.mockResolvedValue(twoLevelCard('gen', 'Generic'));

    const l2 = await listServicesForClient('c1', 'L2');
    const none = await listServicesForClient('c1', null);

    expect(l2.rateCard).toEqual({ id: 'gen', name: 'Generic' });
    expect(l2.services).toEqual([{ id: 'svc-dg', name: 'Dangerous goods', rate: 43, override: true }]);
    expect(none.rateCard).toEqual({ id: 'gen', name: 'Generic' });
    expect(none.services).toEqual([]);
  });

  it('returns no services for a level the card does not price', async () => {
    mocked.findServicesForClient.mockResolvedValue(twoLevelCard('own', 'Daraz 2026'));

    const out = await listServicesForClient('c1', 'L9');

    expect(out.services).toEqual([]);
  });
});
