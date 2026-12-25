import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { ConsignmentStatus } from '@prisma/client';
import {
  api,
  authHeader,
  cleanConsignments,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { buildConsignment } from './helpers/factory.js';
import { PNG_1X1 } from './helpers/files.js';

/*
 * Who may open an order, and who may still send a proof for one they had
 * (src/middleware/ownership.ts, and the two shapes of the pod endpoints).
 * What happens to a late proof once it is let in is covered with the pod service.
 *
 * Statuses an operator would set are written straight to the table here, so these
 * tests only depend on the door and not on who opened it.
 */

let ref: Reference;
let operator: string;
let driverA: string;
let driverB: string;

beforeAll(async () => {
  ref = await seedReference();
  operator = await getToken();
  driverA = await getDriverToken(ref.driverId);
  driverB = await getDriverToken(ref.driverBId);
});

beforeEach(async () => {
  await cleanConsignments();
});

const as = (token: string) => authHeader(token);

async function unassigned(): Promise<string> {
  const res = await api
    .post('/api/consignments')
    .set(as(operator))
    .send(buildConsignment(ref.clientId));
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function assign(id: string, driverId: string): Promise<void> {
  const res = await api.post(`/api/consignments/${id}/assign`).set(as(operator)).send({ driverId });
  expect(res.status).toBe(200);
}

async function assignedToA(): Promise<string> {
  const id = await unassigned();
  await assign(id, ref.driverId);
  return id;
}

const setStatus = (id: string, status: ConsignmentStatus) =>
  prisma.consignment.update({ where: { id }, data: { status } });

/** A driver at the pickup point, as the ordinary steps leave them. */
async function atPickup(driverId: string): Promise<string> {
  const id = await unassigned();
  await assign(id, driverId);
  for (const status of ['EN_ROUTE_TO_PICKUP', 'AT_PICKUP']) {
    const res = await api.patch(`/api/consignments/${id}/status`).set(as(operator)).send({ status });
    expect(res.status).toBe(200);
  }
  return id;
}

function sendProof(token: string, id: string, key: string = randomUUID(), leg = 'pickup') {
  return api
    .post(`/api/consignments/${id}/pod/${leg}`)
    .set(as(token))
    .set('Idempotency-Key', key)
    .field('signedByName', 'Sana Yousaf')
    .attach('photo', PNG_1X1, 'photo.png')
    .attach('signature', PNG_1X1, 'signature.png');
}

/** Everything a driver may ask about one order. */
const DRIVER_READS: [string, (token: string, id: string) => ReturnType<typeof api.get>][] = [
  ['GET /:id', (t, id) => api.get(`/api/consignments/${id}`).set(as(t))],
  ['GET /:id/pod', (t, id) => api.get(`/api/consignments/${id}/pod`).set(as(t))],
  ['GET /:id/documents', (t, id) => api.get(`/api/consignments/${id}/documents`).set(as(t))],
  [
    'PATCH /:id/status',
    (t, id) =>
      api.patch(`/api/consignments/${id}/status`).set(as(t)).send({ status: 'EN_ROUTE_TO_PICKUP' }),
  ],
];

describe('opening an order as a driver', () => {
  it.each(DRIVER_READS)(
    '%s gives one and the same 403 for missing, not theirs, failed and cancelled',
    async (_name, ask) => {
      const someoneElses = await unassigned();
      await assign(someoneElses, ref.driverBId);
      const noDriver = await unassigned();
      const failed = await assignedToA();
      await setStatus(failed, 'FAILED');
      const cancelled = await assignedToA();
      await setStatus(cancelled, 'CANCELLED');

      const missing = await ask(driverA, 'no-such-order');
      expect(missing.status).toBe(403);
      expect(missing.body.error.code).toBe('FORBIDDEN');

      for (const id of [someoneElses, noDriver, failed, cancelled]) {
        const res = await ask(driverA, id);
        expect(res.status).toBe(403);
        expect(res.body).toEqual(missing.body);
      }
    },
  );

  it('still opens their own order, on the way and once delivered', async () => {
    const id = await assignedToA();
    for (const status of ['ASSIGNED', 'AT_PICKUP', 'AT_DELIVERY', 'DELIVERED'] as const) {
      await setStatus(id, status);
      expect((await api.get(`/api/consignments/${id}`).set(as(driverA))).status).toBe(200);
      expect((await api.get(`/api/consignments/${id}/pod`).set(as(driverA))).status).toBe(200);
    }
  });

  it('closes the order to the driver only, never to an operator', async () => {
    const id = await assignedToA();
    for (const status of ['FAILED', 'CANCELLED'] as const) {
      await setStatus(id, status);
      expect((await api.get(`/api/consignments/${id}`).set(as(operator))).status).toBe(200);
      expect((await api.get(`/api/consignments/${id}/pod`).set(as(operator))).status).toBe(200);
    }
  });

  it('opens it again once an operator restarts it', async () => {
    const id = await assignedToA();
    await setStatus(id, 'CANCELLED');
    expect((await api.get(`/api/consignments/${id}`).set(as(driverA))).status).toBe(403);
    await setStatus(id, 'ASSIGNED');
    expect((await api.get(`/api/consignments/${id}`).set(as(driverA))).status).toBe(200);
  });
});

describe('sending a proof for an order the driver had', () => {
  it('refuses a driver who never had it exactly like an order that does not exist', async () => {
    const missing = await sendProof(driverA, 'no-such-order');
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe('FORBIDDEN');

    const working = await atPickup(ref.driverBId);
    const noDriver = await unassigned();
    const cancelled = await atPickup(ref.driverBId);
    await setStatus(cancelled, 'CANCELLED');

    for (const id of [working, noDriver, cancelled]) {
      const res = await sendProof(driverA, id);
      expect(res.status).toBe(403);
      expect(res.body).toEqual(missing.body);
    }
    expect(await prisma.proofOfDelivery.count()).toBe(0);
  });

  it('refuses before looking at the upload, so nothing about the order leaks', async () => {
    const id = await atPickup(ref.driverBId);
    const res = await api.post(`/api/consignments/${id}/pod/pickup`).set(as(driverA));
    expect(res.status).toBe(403);
  });

  it('takes one from the driver it was swapped away from, without counting it', async () => {
    const id = await atPickup(ref.driverId);
    // What dispatch does when it restarts a job with someone else.
    await setStatus(id, 'ASSIGNED');
    await assign(id, ref.driverBId);

    const res = await sendProof(driverA, id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ replayed: false, savedToHistory: true });

    const order = await prisma.consignment.findUniqueOrThrow({ where: { id } });
    expect(order).toMatchObject({ status: 'ASSIGNED', driverId: ref.driverBId, pickedUpAt: null });
    const rows = await prisma.proofOfDelivery.findMany({ where: { consignmentId: id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.supersededAt).not.toBeNull();
    expect(rows[0]!.capturedByDriverId).toBe(ref.driverId);
  });

  it('takes one from the driver it was unassigned from', async () => {
    const id = await assignedToA();
    const removed = await api.delete(`/api/consignments/${id}/assign`).set(as(operator));
    expect(removed.status).toBe(200);

    const res = await sendProof(driverA, id);
    expect(res.status).toBe(201);
    expect(res.body.savedToHistory).toBe(true);
  });

  it.each(['FAILED', 'CANCELLED'] as const)(
    'takes one from the current driver after dispatch marked the order %s',
    async (status) => {
      const id = await atPickup(ref.driverId);
      await setStatus(id, status);

      const res = await sendProof(driverA, id);
      expect(res.status).toBe(201);
      expect(res.body.savedToHistory).toBe(true);

      const order = await prisma.consignment.findUniqueOrThrow({ where: { id } });
      expect(order.status).toBe(status);
      // Letting the proof in does not open the job again.
      expect((await api.get(`/api/consignments/${id}/pod`).set(as(driverA))).status).toBe(403);
    },
  );

  it("never lets a previous driver see the order or the new driver's proof", async () => {
    const id = await assignedToA();
    await assign(id, ref.driverBId);
    await setStatus(id, 'AT_PICKUP');
    const current = await sendProof(driverB, id);
    expect(current.status).toBe(201);
    expect(current.body.proof).toHaveLength(1);

    for (const [, ask] of DRIVER_READS) expect((await ask(driverA, id)).status).toBe(403);

    // Neither the first answer nor the one to a retry may carry a link to it.
    const key = randomUUID();
    const first = await sendProof(driverA, id, key);
    expect(first.status).toBe(201);
    expect(first.body.proof).toEqual([]);
    const retry = await sendProof(driverA, id, key);
    expect(retry.status).toBe(200);
    expect(retry.body.proof).toEqual([]);

    // And the new driver's proof is still the one that counts.
    const pod = await api.get(`/api/consignments/${id}/pod`).set(as(driverB));
    expect(pod.body.proof).toHaveLength(1);
    expect(pod.body.proof[0].capturedByDriver.id).toBe(ref.driverBId);
  });

  it('answers an ordinary capture exactly as before', async () => {
    const id = await atPickup(ref.driverId);
    const key = randomUUID();

    const res = await sendProof(driverA, id, key);
    expect(res.status).toBe(201);
    expect(Object.keys(res.body)).toEqual(['proof']);
    expect(res.body.proof[0]).toMatchObject({ leg: 'PICKUP', signedByName: 'Sana Yousaf' });

    const retry = await sendProof(driverA, id, key);
    expect(retry.status).toBe(200);
    expect(Object.keys(retry.body)).toEqual(['proof']);
    expect(retry.body.proof).toHaveLength(1);
  });
});

describe('reading the proof', () => {
  /** One archived pickup proof, and a newer one that counts. */
  async function provedTwice(): Promise<string> {
    const id = await atPickup(ref.driverId);
    expect((await sendProof(operator, id)).status).toBe(201);
    await prisma.proofOfDelivery.updateMany({
      where: { consignmentId: id },
      data: { supersededAt: new Date(), supersededReason: 'Wrong parcel collected' },
    });
    await setStatus(id, 'AT_PICKUP');
    expect((await sendProof(operator, id)).status).toBe(201);
    return id;
  }

  it('gives an operator the current proof, and the earlier ones apart from it', async () => {
    const id = await provedTwice();

    const res = await api.get(`/api/consignments/${id}/pod`).set(as(operator));
    expect(res.status).toBe(200);
    expect(res.body.proof).toHaveLength(1);
    expect(res.body.earlier).toHaveLength(1);

    const [earlier] = res.body.earlier;
    expect(earlier).toMatchObject({
      leg: 'PICKUP',
      signedByName: 'Sana Yousaf',
      supersededReason: 'Wrong parcel collected',
    });
    expect(earlier.id).toBeTruthy();
    expect(earlier.supersededAt).toBeTruthy();
    // Each keeps its own files: the newer proof did not overwrite the older photo.
    expect(earlier.photo.url).toContain('token=');
    expect(earlier.photo.url.split('?')[0]).not.toBe(res.body.proof[0].photo.url.split('?')[0]);
  });

  it('always sends an operator the list, empty when nothing was replaced', async () => {
    const id = await assignedToA();
    const res = await api.get(`/api/consignments/${id}/pod`).set(as(operator));
    expect(res.body).toEqual({ proof: [], earlier: [] });
  });

  it('never tells a driver that there are earlier ones', async () => {
    const id = await provedTwice();
    const both = await api.get(`/api/consignments/${id}/pod`).set(as(driverA));
    expect(both.status).toBe(200);
    expect(Object.keys(both.body)).toEqual(['proof']);
    expect(both.body.proof).toHaveLength(1);

    // An installed app that sees any proof for a stop deletes its own copy, so an
    // archived one must not show up as the current one either.
    await prisma.proofOfDelivery.updateMany({
      where: { consignmentId: id, supersededAt: null },
      data: { supersededAt: new Date(), supersededReason: 'Restarted' },
    });
    const none = await api.get(`/api/consignments/${id}/pod`).set(as(driverA));
    expect(none.body).toEqual({ proof: [] });
  });

  it('answers an operator 404 for an order that does not exist', async () => {
    const res = await api.get('/api/consignments/no-such-order/pod').set(as(operator));
    expect(res.status).toBe(404);
  });
});
