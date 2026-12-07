import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import {
  api,
  authHeader,
  cleanConsignments,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { buildConsignment } from './helpers/factory.js';

let ref: Reference;
let token: string;

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();
});

beforeEach(async () => {
  await cleanConsignments();
});

const auth = () => authHeader(token);

describe('POST /api/consignments', () => {
  it('logs an order against its client and returns a client-prefixed order number', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, { clientReference: 'PO-1001' }));

    expect(res.status).toBe(201);
    expect(res.body.orderNo).toMatch(new RegExp(`^${ref.clientCode}-\\d{8}-\\d{4}$`));
    expect(res.body.client.id).toBe(ref.clientId);
    expect(res.body.status).toBe('UNASSIGNED');
    expect(res.body.statusLabel).toBe('Unassigned');
    expect(res.body.driver).toBeNull();
    expect(res.body.clientReference).toBe('PO-1001');
  });

  it('stores structured sender and receiver addresses', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    expect(res.status).toBe(201);
    expect(res.body.sender.city).toBe('Lahore');
    expect(res.body.sender.province).toBe('ON');
    expect(res.body.receiver.city).toBe('Lahore');
    expect(res.body.receiver.province).toBe('ON');
    expect(res.body.receiver.postcode).toBe('54792');
  });

  it('stores items and totals their quantity and weight', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    expect(res.status).toBe(201);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.totals.itemCount).toBe(2);
    expect(res.body.totals.totalQty).toBe(3);
    expect(res.body.totals.totalWeightLb).toBeCloseTo(1.32, 3);
    // 10 × 7 × 5 in³ = 350 in³ ≈ 0.0057 m³; the second line has no dimensions.
    expect(res.body.items[0].cubic).toBeCloseTo(0.0057, 4);
    expect(res.body.items[1].cubic).toBeNull();
    expect(res.body.totals.totalCubic).toBeCloseTo(0.0057, 4);
    expect(res.body.items[0].barcode).toBe('LKA001450097');
  });

  it('opens the audit trail with a single logged event', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    expect(res.body.timeline).toHaveLength(1);
    expect(res.body.timeline[0].fromStatus).toBeNull();
    expect(res.body.timeline[0].toStatus).toBe('UNASSIGNED');
  });

  it('rejects an unknown client', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment('cl_does_not_exist'));

    expect(res.status).toBe(400);
  });

  // No walk-in: every order belongs to a real, existing, active customer.
  it('requires a customer — no clientId is a 400 and nothing is created', async () => {
    const body: Record<string, unknown> = { ...buildConsignment(ref.clientId) };
    delete body.clientId;
    const res = await api.post('/api/consignments').set(auth()).send(body);

    expect(res.status).toBe(400);
    expect(await prisma.consignment.count()).toBe(0);
  });

  it('rejects a typed customerName — there is no free-text customer', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, { customerName: 'Jane Doe' }));

    expect(res.status).toBe(400);
  });

  it('rejects an inactive customer', async () => {
    const inactive = await prisma.client.upsert({
      where: { code: 'ZZOFF' },
      update: { active: false },
      create: { code: 'ZZOFF', name: 'Inactive Test Customer', active: false },
    });
    try {
      const res = await api
        .post('/api/consignments')
        .set(auth())
        .send(buildConsignment(inactive.id));

      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/inactive/);
    } finally {
      await prisma.client.delete({ where: { id: inactive.id } });
    }
  });

  it('rejects an order with no items', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, { items: [] }));

    expect(res.status).toBe(400);
  });

  it('rejects a client-supplied status instead of silently ignoring it', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, { status: 'DELIVERED' }));

    expect(res.status).toBe(400);
  });

  it('rejects a client-supplied order number', async () => {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, { orderNo: 'HAND-ROLLED-1' }));

    expect(res.status).toBe(400);
  });

  it('refuses a duplicate client reference within the same client', async () => {
    const payload = buildConsignment(ref.clientId, { clientReference: 'PO-DUP' });
    const first = await api.post('/api/consignments').set(auth()).send(payload);
    expect(first.status).toBe(201);

    const second = await api.post('/api/consignments').set(auth()).send(payload);
    expect(second.status).toBe(409);
  });

  it('allows the same client reference for a different client', async () => {
    const a = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, { clientReference: 'PO-SHARED' }));
    const b = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.otherClientId, { clientReference: 'PO-SHARED' }));

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.orderNo).toMatch(new RegExp(`^${ref.otherClientCode}-`));
  });

  it('requires a token', async () => {
    const res = await api.post('/api/consignments').send(buildConsignment(ref.clientId));
    expect(res.status).toBe(401);
  });
});

describe('GET /api/consignments', () => {
  beforeEach(async () => {
    await api.post('/api/consignments').set(auth()).send(buildConsignment(ref.clientId));
    await api
      .post('/api/consignments')
      .set(auth())
      .send(
        buildConsignment(ref.otherClientId, {
          receiver: {
            name: 'Imran Qureshi',
            phone: '+92 333 2298871',
            line1: 'Flat 703, Ocean Tower',
            province: 'ON',
            city: 'Karachi',
          },
        }),
      );
  });

  it('scopes the list to one client', async () => {
    const res = await api
      .get('/api/consignments')
      .query({ clientId: ref.clientId })
      .set(auth());

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].client.id).toBe(ref.clientId);
  });

  it('returns page metadata', async () => {
    const res = await api.get('/api/consignments').query({ pageSize: 1 }).set(auth());

    expect(res.body.meta).toEqual({ total: 2, page: 1, pageSize: 1, totalPages: 2 });
    expect(res.body.data).toHaveLength(1);
  });

  it('filters by status', async () => {
    const hit = await api.get('/api/consignments').query({ status: 'UNASSIGNED' }).set(auth());
    const miss = await api.get('/api/consignments').query({ status: 'DELIVERED' }).set(auth());

    expect(hit.body.data).toHaveLength(2);
    expect(miss.body.data).toHaveLength(0);
  });

  it('free-text searches across receiver city', async () => {
    const res = await api.get('/api/consignments').query({ q: 'Karachi' }).set(auth());

    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].receiverCity).toBe('Karachi');
  });

  it("free-text searches by the customer's name", async () => {
    const other = await prisma.client.findUniqueOrThrow({
      where: { id: ref.otherClientId },
      select: { name: true },
    });
    const res = await api.get('/api/consignments').query({ q: other.name }).set(auth());

    expect(res.body.data.length).toBeGreaterThan(0);
    expect(res.body.data.every((o: { client: { id: string } }) => o.client.id === ref.otherClientId)).toBe(true);
    expect(res.body.data[0]).not.toHaveProperty('customerName');
  });

  it('free-text searches by order number', async () => {
    const list = await api.get('/api/consignments').set(auth());
    const target = list.body.data[0].orderNo as string;

    const res = await api.get('/api/consignments').query({ q: target }).set(auth());
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].orderNo).toBe(target);
  });

  it('summarises totals per row', async () => {
    const res = await api
      .get('/api/consignments')
      .query({ clientId: ref.clientId })
      .set(auth());

    expect(res.body.data[0].totalQty).toBe(3);
    expect(res.body.data[0].itemCount).toBe(2);
  });

  it('rejects an unknown query parameter', async () => {
    const res = await api.get('/api/consignments').query({ bogus: 'x' }).set(auth());
    expect(res.status).toBe(400);
  });
});

describe('GET /api/consignments/:id', () => {
  it('returns the full record', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    const res = await api.get(`/api/consignments/${created.body.id}`).set(auth());

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(created.body.id);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.proofs).toEqual([]);
    expect(res.body.timeline).toHaveLength(1);
  });

  it('404s for an unknown id', async () => {
    const res = await api.get('/api/consignments/cl_nope').set(auth());
    expect(res.status).toBe(404);
  });
});

describe('PUT /api/consignments/:id', () => {
  it('cannot clear the customer or type one in — no walk-in', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    const cleared = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({ clientId: null });
    const typed = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({ customerName: 'Jane Doe' });

    expect(cleared.status).toBe(400);
    expect(typed.status).toBe(400);
  });

  it('moves the order to another active customer, and leaves it alone when clientId is absent', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    const moved = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({ clientId: ref.otherClientId });
    const untouched = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({ priority: 'HIGH' });

    expect(moved.status).toBe(200);
    expect(moved.body.client.id).toBe(ref.otherClientId);
    expect(untouched.body.client.id).toBe(ref.otherClientId);
  });

  it('still edits an order whose customer was deactivated, but never moves one onto an inactive customer', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    await prisma.client.update({ where: { id: ref.otherClientId }, data: { active: false } });
    await prisma.client.update({ where: { id: ref.clientId }, data: { active: false } });
    try {
      // The console always sends clientId; the order's own customer is not re-checked for active.
      const kept = await api
        .put(`/api/consignments/${created.body.id}`)
        .set(auth())
        .send({ clientId: ref.clientId, priority: 'HIGH' });
      const moved = await api
        .put(`/api/consignments/${created.body.id}`)
        .set(auth())
        .send({ clientId: ref.otherClientId });

      expect(kept.status).toBe(200);
      expect(kept.body.client.id).toBe(ref.clientId);
      expect(moved.status).toBe(400);
      expect(moved.body.error.message).toMatch(/inactive/);
    } finally {
      await prisma.client.updateMany({
        where: { id: { in: [ref.clientId, ref.otherClientId] } },
        data: { active: true },
      });
    }
  });

  it('updates fields while the order is still editable', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    const res = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({ priority: 'HIGH', generalNote: 'Escalated by client' });

    expect(res.status).toBe(200);
    expect(res.body.priority).toBe('HIGH');
    expect(res.body.generalNote).toBe('Escalated by client');
  });

  it('keeps item ids stable for supplied items and drops omitted ones', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    const keep = created.body.items[0];

    const res = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({
        items: [
          { id: keep.id, description: keep.description, qty: 5, weightLb: 1.5 },
          { description: 'Newly added carton', qty: 1, weightLb: 2 },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);

    const kept = res.body.items.find((i: { id: string }) => i.id === keep.id);
    expect(kept).toBeDefined();
    expect(kept.qty).toBe(5);
    expect(res.body.items.some((i: { description: string }) => i.description === 'USB-C cable 2m')).toBe(
      false,
    );
  });

  it('rejects a status change through the update endpoint', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    const res = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({ status: 'DELIVERED' });

    expect(res.status).toBe(400);
  });

  it('refuses to edit an order that has already moved', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));

    // Simulate Feature 2/4 having advanced the order.
    await prisma.consignment.update({
      where: { id: created.body.id },
      data: { status: 'EN_ROUTE_TO_PICKUP', driverId: ref.driverId },
    });

    const res = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({ priority: 'LOW' });

    expect(res.status).toBe(409);
  });

  it('404s for an unknown id', async () => {
    const res = await api
      .put('/api/consignments/cl_nope')
      .set(auth())
      .send({ priority: 'LOW' });
    expect(res.status).toBe(404);
  });
});
