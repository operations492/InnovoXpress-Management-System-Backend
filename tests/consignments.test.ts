import { afterEach, describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

/** Every push the backend would have sent; nothing leaves the test. */
const pushes = vi.hoisted(
  () => [] as { to: string; title: string; body: string; data?: Record<string, unknown> }[],
);
vi.mock('../src/utils/push.js', async (original) => ({
  ...(await original<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async (messages: typeof pushes) => {
    pushes.push(...messages);
  }),
}));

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
  pushes.length = 0;
});

const auth = () => authHeader(token);

/** A proof row without its files; `supersededAt` puts it in history. */
function addProof(consignmentId: string, leg: 'PICKUP' | 'DELIVERY', supersededAt: Date | null = null) {
  return prisma.proofOfDelivery.create({
    data: {
      consignmentId,
      leg,
      photoPath: `${consignmentId}/${leg}/photo.png`,
      photoMime: 'image/png',
      photoBytes: 10,
      signaturePath: `${consignmentId}/${leg}/signature.png`,
      signatureMime: 'image/png',
      signatureBytes: 10,
      signedByName: 'Test Signatory',
      supersededAt,
      supersededReason: supersededAt ? 'Moved back by dispatch' : null,
    },
  });
}

const INVOICE_PREFIX = 'TST-ORDER-';

/** Put an order on an invoice, straight in the database: pricing is not the point here. */
async function putOnInvoice(consignmentId: string, clientId: string): Promise<string> {
  const admin = await prisma.user.findFirstOrThrow({ where: { role: 'admin' }, select: { id: true } });
  const number = `${INVOICE_PREFIX}${consignmentId}`;
  await prisma.invoice.create({
    data: {
      number,
      clientId,
      invoiceDate: new Date(),
      dueDate: new Date(),
      createdById: admin.id,
      lines: { create: { consignmentId } },
    },
  });
  return number;
}

// An order on an invoice cannot be deleted, so the next test's clean-up needs this gone.
afterEach(async () => {
  await prisma.invoice.deleteMany({ where: { number: { startsWith: INVOICE_PREFIX } } });
});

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

  it('carries when the order was picked up, proof or not', async () => {
    const list = await api.get('/api/consignments').set(auth());
    const [a, b] = list.body.data as { id: string }[];
    const pickedUpAt = new Date('2026-03-02T14:05:06.789Z');
    await prisma.consignment.update({
      where: { id: a!.id },
      data: { status: 'PICKED_UP', driverId: ref.driverId, pickedUpAt },
    });

    const res = await api.get('/api/consignments').set(auth());
    const row = (id: string) => res.body.data.find((r: { id: string }) => r.id === id);
    expect(row(a!.id)).toMatchObject({ pickedUpAt: pickedUpAt.toISOString(), proofLegs: [] });
    expect(row(b!.id).pickedUpAt).toBeNull();
  });

  it('carries which legs have a current proof, and the invoice number', async () => {
    const list = await api.get('/api/consignments').set(auth());
    const [a, b] = list.body.data as { id: string; client: { id: string } }[];
    // Replaced by a correction, so it no longer counts.
    await addProof(a.id, 'DELIVERY', new Date());
    await addProof(a.id, 'PICKUP');
    await addProof(b.id, 'DELIVERY');
    await addProof(b.id, 'PICKUP');
    const number = await putOnInvoice(b.id, b.client.id);

    const res = await api.get('/api/consignments').set(auth());
    const row = (id: string) => res.body.data.find((r: { id: string }) => r.id === id);

    expect(row(a.id)).toMatchObject({ proofLegs: ['PICKUP'], invoiceNumber: null });
    expect(row(b.id)).toMatchObject({ proofLegs: ['PICKUP', 'DELIVERY'], invoiceNumber: number });
  });

  it('keeps a cancelled order with no driver out of unassigned=true', async () => {
    const all = await api.get('/api/consignments').set(auth());
    const cancelled = all.body.data[0].id as string;
    await prisma.consignment.update({ where: { id: cancelled }, data: { status: 'CANCELLED' } });

    const queue = await api.get('/api/consignments').query({ unassigned: 'true' }).set(auth());
    const both = await api
      .get('/api/consignments')
      .query({ unassigned: 'true', status: 'CANCELLED' })
      .set(auth());

    expect(queue.body.data.map((r: { id: string }) => r.id)).toEqual([all.body.data[1].id]);
    expect(queue.body.meta.total).toBe(1);
    // The two filters contradict each other: nothing, rather than one of them winning.
    expect(both.body.data).toEqual([]);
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

  it('shows current proofs only, the invoice number, and which steps were set by hand', async () => {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId));
    const id = created.body.id as string;
    expect(created.body.invoiceNumber).toBeNull();

    await addProof(id, 'PICKUP');
    await addProof(id, 'DELIVERY', new Date());
    await prisma.trackingEvent.create({
      data: { consignmentId: id, fromStatus: 'UNASSIGNED', toStatus: 'CANCELLED', isOverride: true },
    });
    const number = await putOnInvoice(id, ref.clientId);

    const res = await api.get(`/api/consignments/${id}`).set(auth());

    expect(res.body.proofs.map((p: { leg: string }) => p.leg)).toEqual(['PICKUP']);
    expect(res.body.invoiceNumber).toBe(number);
    expect(
      Object.fromEntries(
        res.body.timeline.map((e: { toStatus: string; isOverride: boolean }) => [e.toStatus, e.isOverride]),
      ),
    ).toEqual({ UNASSIGNED: false, CANCELLED: true });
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

  // Was "refuses to edit an order that has already moved" (409). The rule was
  // reversed on purpose: "Edit at any status. Once the order has started, saving
  // needs a short reason."
  it('asks for a reason to edit an order that has already moved, and changes nothing without one', async () => {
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
    const tooShort = await api
      .put(`/api/consignments/${created.body.id}`)
      .set(auth())
      .send({ priority: 'LOW', editReason: ' ab ' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('EDIT_REASON_REQUIRED');
    expect(tooShort.status).toBe(400);
    const row = await prisma.consignment.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(row.priority).toBe('NORMAL');
    expect(await prisma.consignmentNote.count()).toBe(0);
  });

  it('404s for an unknown id', async () => {
    const res = await api
      .put('/api/consignments/cl_nope')
      .set(auth())
      .send({ priority: 'LOW' });
    expect(res.status).toBe(404);
  });
});

describe('PUT /api/consignments/:id once the order has started', () => {
  const PUSH_TOKEN = 'ExponentPushToken[orders-test]';

  beforeAll(async () => {
    await prisma.user.updateMany({ where: { driverId: ref.driverId }, data: { pushToken: PUSH_TOKEN } });
  });

  /** An order at `status`, with the driver every status but UNASSIGNED needs. */
  async function orderAt(status: string, overrides: Record<string, unknown> = {}) {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, overrides));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await prisma.consignment.update({
      where: { id: created.body.id },
      data: { status: status as 'ASSIGNED', driverId: ref.driverId },
    });
    return created.body as {
      id: string;
      orderNo: string;
      items: { id: string; description: string; qty: number }[];
    };
  }

  const edit = (id: string, body: Record<string, unknown>) =>
    api.put(`/api/consignments/${id}`).set(auth()).send(body);
  const notesOf = (consignmentId: string) =>
    prisma.consignmentNote.findMany({ where: { consignmentId } });

  it('saves with a reason, logs what changed and tells the driver once', async () => {
    const order = await orderAt('AT_PICKUP');

    const res = await edit(order.id, {
      priority: 'HIGH',
      // Sent as it already is, the way the form sends every field.
      taskType: 'DELIVERY',
      sender: { ...buildConsignment(ref.clientId).sender, line1: 'Dock 9,\nSundar Industrial Estate', lat: 43.65, lng: -79.38 },
      editReason: '  Customer moved the pickup  ',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.priority).toBe('HIGH');
    expect(res.body.status).toBe('AT_PICKUP');

    const notes = await notesOf(order.id);
    expect(notes).toHaveLength(1);
    expect(notes[0].body.split('\n')).toEqual([
      'Edited while At Pickup: Customer moved the pickup',
      'Priority: Normal → High',
      'Pickup address: Warehouse 4, Sundar Industrial Estate → Dock 9, Sundar Industrial Estate',
      'Pickup pin: — → 43.650000, -79.380000',
    ]);
    expect(notes[0]).toMatchObject({
      kind: 'NOTE',
      needsAction: false,
      statusAtWrite: 'AT_PICKUP',
      driverIdAtWrite: ref.driverId,
      driverNameAtWrite: 'Test Driver',
      authorName: 'Test Admin',
      authorRole: 'admin',
    });

    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0]).toMatchObject({
      to: PUSH_TOKEN,
      title: 'Job updated by dispatch',
      body: order.orderNo,
      data: { kind: 'task-assigned', taskId: order.id },
    });
  });

  it('logs item and service changes line by line', async () => {
    const service = await prisma.additionalService.upsert({
      where: { name: 'Test Tailgate' },
      update: { active: true, trigger: 'MANUAL' },
      create: { name: 'Test Tailgate' },
    });
    const order = await orderAt('PICKED_UP');
    const [bank, cable] = order.items;

    const res = await edit(order.id, {
      additionalServiceIds: [service.id],
      items: [
        { id: bank.id, barcode: 'LKA001450097', description: bank.description, qty: 4, weightLb: 1.06, lengthIn: 10, widthIn: 7, heightIn: 5 },
        { description: 'Spare charger', qty: 1 },
      ],
      editReason: 'Recounted at pickup',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(cable.description).toBe('USB-C cable 2m');
    const [note] = await notesOf(order.id);
    expect(note.body.split('\n')).toEqual([
      'Edited while Picked Up: Recounted at pickup',
      'Additional services: — → Test Tailgate',
      'Item: 1 × Power bank 20000mAh, ref LKA001450097, 1.06 lb, 10 × 7 × 5 in → 4 × Power bank 20000mAh, ref LKA001450097, 1.06 lb, 10 × 7 × 5 in',
      'Item: 2 × USB-C cable 2m, ref LKA001450626, 0.26 lb → —',
      'Item: — → 1 × Spare charger',
    ]);
  });

  it('writes no note and sends no push when nothing changed', async () => {
    const order = await orderAt('EN_ROUTE_TO_DELIVERY');
    const same = buildConsignment(ref.clientId);

    const res = await edit(order.id, {
      clientId: ref.clientId,
      priority: same.priority,
      sender: same.sender,
      receiver: same.receiver,
      generalNote: same.generalNote,
      additionalServiceIds: [],
      editReason: 'Opened and saved',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await notesOf(order.id)).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    expect(pushes).toEqual([]);
  });

  it.each(['DELIVERED', 'FAILED', 'CANCELLED'])(
    'corrects a %s order, logs it, and does not disturb the driver',
    async (status) => {
      const order = await orderAt(status);

      const refused = await edit(order.id, { generalNote: 'x' });
      const res = await edit(order.id, { generalNote: 'Left with neighbour', editReason: 'Late correction' });

      expect(refused.body.error.code).toBe('EDIT_REASON_REQUIRED');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.status).toBe(status);
      expect(await notesOf(order.id)).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 200));
      expect(pushes).toEqual([]);
    },
  );

  it('ignores a reason before the run starts', async () => {
    const order = await orderAt('ASSIGNED');

    const res = await edit(order.id, { priority: 'HIGH', editReason: 'Not needed yet' });

    expect(res.status).toBe(200);
    expect(res.body.priority).toBe('HIGH');
    expect(await notesOf(order.id)).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    expect(pushes).toEqual([]);
  });

  it('keeps the note within its limit however much changed', async () => {
    const order = await orderAt('AT_DELIVERY');
    const long = (letter: string, n: number) => letter.repeat(n);

    const res = await edit(order.id, {
      sender: { name: long('a', 120), line1: long('b', 200), city: long('c', 80), instructions: long('d', 500) },
      receiver: { name: long('e', 120), line1: long('f', 200), city: long('g', 80), notes: long('h', 500) },
      items: Array.from({ length: 10 }, (_, i) => ({ description: `${i}${long('i', 299)}` })),
      generalNote: long('j', 2000),
      editReason: long('k', 500),
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [note] = await notesOf(order.id);
    expect(note.body).toHaveLength(2000);
  });

  it('undoes the whole edit when one part of it is refused', async () => {
    const order = await orderAt('AT_PICKUP');
    const other = await orderAt('AT_PICKUP');

    const res = await edit(order.id, {
      priority: 'HIGH',
      additionalServiceIds: [],
      items: [{ id: other.items[0].id, description: 'Not mine', qty: 1 }],
      editReason: 'Wrong item id',
    });

    expect(res.status).toBe(400);
    const row = await prisma.consignment.findUniqueOrThrow({
      where: { id: order.id },
      include: { items: true },
    });
    expect(row.priority).toBe('NORMAL');
    expect(row.items).toHaveLength(2);
    expect(await notesOf(order.id)).toEqual([]);
  });

  it('asks for the reason when the run starts while the operator is saving', async () => {
    const order = await orderAt('ASSIGNED');
    let answer!: Promise<{ status: number; body: { error: { code: string } } }>;

    await prisma.$transaction(
      async (tx) => {
        await tx.consignment.update({
          where: { id: order.id },
          data: { status: 'EN_ROUTE_TO_PICKUP' },
        });
        // Reads ASSIGNED (this transaction has not committed), then waits for the row.
        answer = edit(order.id, { priority: 'LOW' }).then(({ status, body }) => ({ status, body }));
        await vi.waitFor(
          async () => {
            const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            expect(row.waiting).toBeGreaterThan(0);
          },
          { timeout: 8_000, interval: 50 },
        );
      },
      { timeout: 15_000 },
    );

    const res = await answer;
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('EDIT_REASON_REQUIRED');
    const row = await prisma.consignment.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.priority).toBe('NORMAL');
  });
});

describe('PUT /api/consignments/:id while the order is on a planned route', () => {
  const PUSH_TOKEN = 'ExponentPushToken[orders-test]';
  const OLD_PIN = { lat: 43.61, lng: -79.61 };
  const NEW_PIN = { lat: 43.7, lng: -79.4 };

  beforeAll(async () => {
    await prisma.user.updateMany({ where: { driverId: ref.driverId }, data: { pushToken: PUSH_TOKEN } });
  });
  afterEach(async () => {
    await prisma.route.deleteMany({});
  });

  const receiverAt = (pin: { lat: number; lng: number }) => ({
    ...buildConsignment(ref.clientId).receiver,
    ...pin,
  });
  const edit = (id: string, body: Record<string, unknown>) =>
    api.put(`/api/consignments/${id}`).set(auth()).send(body);
  const stopOf = (consignmentId: string) =>
    prisma.routeStop.findFirstOrThrow({ where: { consignmentId }, include: { route: true } });

  /** An assigned order as the only stop of a route, Sent with it or not. */
  async function routedOrder(sent: boolean, overrides: Record<string, unknown> = {}) {
    const created = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, { receiver: receiverAt(OLD_PIN), ...overrides }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id, orderNo } = created.body as { id: string; orderNo: string };
    await prisma.consignment.update({
      where: { id },
      data: { status: 'ASSIGNED', driverId: ref.driverId },
    });
    const route = await prisma.route.create({
      data: {
        driverId: ref.driverId,
        startLat: 43.6,
        startLng: -79.6,
        routeNo: 2,
        routeDate: new Date('2026-08-12'),
        ...(sent
          ? { sentAt: new Date(), sentVersion: 1, sentStops: [{ consignmentId: id, ...OLD_PIN }] }
          : {}),
        stops: {
          create: { consignmentId: id, seq: 1, plannedLat: OLD_PIN.lat, plannedLng: OLD_PIN.lng },
        },
      },
    });
    return { id, orderNo, routeId: route.id };
  }

  it('a new delivery address moves the stop, marks the route changed and tells the driver', async () => {
    const { id, orderNo } = await routedOrder(true);

    const res = await edit(id, { receiver: receiverAt(NEW_PIN) });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.receiver).toMatchObject(NEW_PIN);
    const stop = await stopOf(id);
    expect({ lat: stop.plannedLat, lng: stop.plannedLng }).toEqual(NEW_PIN);
    // "Changed since sent": the phone has the old version until Resend.
    expect(stop.route).toMatchObject({ version: 2, sentVersion: 1 });
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0]).toMatchObject({
      to: PUSH_TOKEN,
      title: 'Job updated by dispatch',
      body: orderNo,
      data: { kind: 'task-assigned', taskId: id },
    });
  });

  it('moves the stop of a route not sent, and says nothing about a job the phone does not list', async () => {
    const { id } = await routedOrder(false);

    expect((await edit(id, { receiver: receiverAt(NEW_PIN) })).status).toBe(200);

    expect(await stopOf(id)).toMatchObject({ plannedLat: NEW_PIN.lat, plannedLng: NEW_PIN.lng });
    await new Promise((r) => setTimeout(r, 200));
    expect(pushes).toEqual([]);
  });

  it('a new delivery time tells the driver and leaves the plan as it is', async () => {
    const { id } = await routedOrder(true);

    const res = await edit(id, { deliverBefore: new Date(Date.now() + 9 * 3_600_000).toISOString() });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await vi.waitFor(() => expect(pushes).toMatchObject([{ title: 'Job updated by dispatch' }]));
    const stop = await stopOf(id);
    expect(stop).toMatchObject({ plannedLat: OLD_PIN.lat, plannedLng: OLD_PIN.lng });
    expect(stop.route.version).toBe(1);
  });

  it('says nothing when the save changed nothing', async () => {
    const { id } = await routedOrder(true);

    const res = await edit(id, { priority: 'NORMAL', receiver: receiverAt(OLD_PIN) });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await stopOf(id)).route.version).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(pushes).toEqual([]);
  });

  it('names the order by its External ID, the new one when that is what changed', async () => {
    const { id } = await routedOrder(true, { clientReference: 'PO-1001' });

    expect((await edit(id, { clientReference: 'PO-2002' })).status).toBe(200);

    await vi.waitFor(() => expect(pushes).toMatchObject([{ body: 'PO-2002' }]));
  });

  it('shows the route on the list row, while it is unfinished', async () => {
    const { id, routeId } = await routedOrder(false);
    const row = async () =>
      (await api.get('/api/consignments').set(auth())).body.data.find((o: { id: string }) => o.id === id);

    expect((await row()).route).toEqual({ id: routeId, routeNo: 2, routeDate: '2026-08-12' });

    await prisma.route.update({ where: { id: routeId }, data: { status: 'COMPLETED' } });
    expect((await row()).route).toBeNull();
  });
});

describe('PUT /api/consignments/:id and what the order already carries', () => {
  async function newOrder(overrides: Record<string, unknown> = {}) {
    const res = await api
      .post('/api/consignments')
      .set(auth())
      .send(buildConsignment(ref.clientId, overrides));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  }
  const edit = (id: string, body: Record<string, unknown>) =>
    api.put(`/api/consignments/${id}`).set(auth()).send(body);

  it('refuses another customer while the order is on an invoice, and still saves the rest', async () => {
    const id = await newOrder();
    const number = await putOnInvoice(id, ref.clientId);

    const moved = await edit(id, { clientId: ref.otherClientId, priority: 'HIGH' });
    const kept = await edit(id, { clientId: ref.clientId, priority: 'LOW' });

    expect(moved.status).toBe(409);
    expect(moved.body.error).toMatchObject({
      code: 'ON_INVOICE',
      message: `This order is on invoice ${number}, so its customer cannot change`,
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.client.id).toBe(ref.clientId);
    expect(kept.body.priority).toBe('LOW');
  });

  it('keeps a service level retired since, but never changes to one', async () => {
    const id = await newOrder({ serviceLevelId: ref.serviceLevelId });
    const plain = await newOrder();
    await prisma.serviceLevel.update({ where: { id: ref.serviceLevelId }, data: { active: false } });
    try {
      const kept = await edit(id, { serviceLevelId: ref.serviceLevelId, priority: 'HIGH' });
      const picked = await edit(plain, { serviceLevelId: ref.serviceLevelId });

      expect(kept.status, JSON.stringify(kept.body)).toBe(200);
      expect(kept.body.serviceLevel.id).toBe(ref.serviceLevelId);
      expect(kept.body.priority).toBe('HIGH');
      expect(picked.status).toBe(400);
      expect(picked.body.error.message).toMatch(/no longer offered/);
    } finally {
      await prisma.serviceLevel.update({ where: { id: ref.serviceLevelId }, data: { active: true } });
    }
  });

  it('keeps an additional service retired since, but never adds one', async () => {
    const service = await prisma.additionalService.upsert({
      where: { name: 'Test Retired Service' },
      update: { active: true, trigger: 'MANUAL' },
      create: { name: 'Test Retired Service' },
    });
    const other = await prisma.additionalService.upsert({
      where: { name: 'Test Tailgate' },
      update: { active: true, trigger: 'MANUAL' },
      create: { name: 'Test Tailgate' },
    });
    const id = await newOrder({ additionalServiceIds: [service.id] });
    const plain = await newOrder();
    await prisma.additionalService.update({ where: { id: service.id }, data: { active: false } });

    const kept = await edit(id, { additionalServiceIds: [service.id, other.id] });
    const added = await edit(plain, { additionalServiceIds: [service.id] });
    const unknown = await edit(id, { additionalServiceIds: [service.id, 'nope'] });
    const cleared = await edit(id, { additionalServiceIds: [] });

    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.additionalServices.map((s: { name: string }) => s.name).sort()).toEqual([
      'Test Retired Service',
      'Test Tailgate',
    ]);
    expect(added.status).toBe(400);
    expect(added.body.error.message).toMatch(/no longer offered/);
    expect(unknown.status).toBe(400);
    expect(cleared.status).toBe(200);
    expect(cleared.body.additionalServices).toEqual([]);
  });
});
