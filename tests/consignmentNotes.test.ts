import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { ConsignmentStatus } from '@prisma/client';
import {
  api,
  authHeader,
  cleanConsignments,
  ensureConsoleUser,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  TEST_ADMIN_EMAIL,
  TEST_DOMAIN,
  type Reference,
} from './helpers/api.js';
import { buildConsignment } from './helpers/factory.js';
import { sendPush } from '../src/utils/push.js';

// The call is what we check; no test may reach a real push service.
vi.mock('../src/utils/push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => undefined),
}));

/*
 * Ops Log — HTTP behaviour against a real database.
 *
 * ⚠️ Like every DB suite here this wipes consignments and creates real Supabase
 * Auth logins. Point it at a scratch project; never at the shared one.
 */

let ref: Reference;
let adminToken: string;
let adminId: string;
let driverToken: string;
let opA: { id: string; token: string };
let opB: { id: string; token: string };

beforeAll(async () => {
  ref = await seedReference();
  adminToken = await getToken();
  driverToken = await getDriverToken(ref.driverId);
  opA = await ensureConsoleUser({
    email: `notes-operator-a@${TEST_DOMAIN}`,
    name: 'Notes Operator A',
    role: 'operator',
  });
  opB = await ensureConsoleUser({
    email: `notes-operator-b@${TEST_DOMAIN}`,
    name: 'Notes Operator B',
    role: 'operator',
  });
  const admin = await prisma.user.findUniqueOrThrow({
    where: { email: TEST_ADMIN_EMAIL },
    select: { id: true },
  });
  adminId = admin.id;
});

beforeEach(async () => {
  // Notes go with their order: consignment_notes cascades on the FK.
  await cleanConsignments();
});

const asAdmin = () => authHeader(adminToken);
const asDriver = () => authHeader(driverToken);
const asOpA = () => authHeader(opA.token);
const asOpB = () => authHeader(opB.token);

/** The name the server signs a note with: users.name, else the email. */
async function signerNameOf(userId: string): Promise<string> {
  const u = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { name: true, email: true },
  });
  return u.name?.trim() ? u.name.trim() : u.email;
}

async function newOrder(): Promise<string> {
  const res = await api.post('/api/consignments').set(asAdmin()).send(buildConsignment(ref.clientId));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

const notesUrl = (id: string) => `/api/consignments/${id}/notes`;
const noteUrl = (id: string, noteId: string, action: 'resolve' | 'withdraw' | 'retract') =>
  `/api/consignments/${id}/notes/${noteId}/${action}`;

const assign = (id: string, driverId = ref.driverId) =>
  api.post(`/api/consignments/${id}/assign`).set(asAdmin()).send({ driverId });

const addNote = (id: string, body: Record<string, unknown>, headers = asAdmin()) =>
  api.post(notesUrl(id)).set(headers).send(body);

const CANCEL = {
  kind: 'CANCELLATION',
  body: 'Customer called to cancel the shipment',
  contactName: 'Ali Raza',
  contactChannel: 'PHONE',
};

const withdraw = (id: string, noteId: string, reason = 'Customer wants it after all', headers = asAdmin()) =>
  api.post(noteUrl(id, noteId, 'withdraw')).set(headers).send({ reason });

const retract = (id: string, noteId: string, reason = 'Logged on the wrong order', headers = asAdmin()) =>
  api.post(noteUrl(id, noteId, 'retract')).set(headers).send({ reason });

const orderRow = (id: string) =>
  prisma.consignment.findUniqueOrThrow({
    where: { id },
    select: { orderNo: true, status: true, driverId: true, assignedAt: true, pickedUpAt: true, deliveredAt: true },
  });

/** Puts an order at a status directly, for states another part of the API owns. */
const putAt = (id: string, status: ConsignmentStatus, data: { pickedUpAt?: Date; deliveredAt?: Date } = {}) =>
  prisma.consignment.update({ where: { id }, data: { status, ...data } });

const overrideEvents = (id: string) =>
  prisma.trackingEvent.findMany({
    where: { consignmentId: id, isOverride: true },
    orderBy: { recordedAt: 'asc' },
    select: { fromStatus: true, toStatus: true, driverId: true, actorUserId: true, actorEmail: true, note: true },
  });

async function addPickupProof(id: string, supersededAt: Date | null = null) {
  await prisma.proofOfDelivery.create({
    data: {
      consignmentId: id,
      leg: 'PICKUP',
      photoPath: `${id}/PICKUP/photo.png`,
      photoMime: 'image/png',
      photoBytes: 10,
      signaturePath: `${id}/PICKUP/signature.png`,
      signatureMime: 'image/png',
      signatureBytes: 10,
      capturedByDriverId: ref.driverId,
      supersededAt,
    },
  });
}

async function cancelOrder(id: string, headers = asAdmin()) {
  const res = await addNote(id, CANCEL, headers);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string; needsAction: boolean };
}

/* ================================================================= access */

describe('access', () => {
  it('refuses a driver on every notes route with 403', async () => {
    const id = await newOrder();
    await assign(id);

    const list = await api.get(notesUrl(id)).set(asDriver());
    expect(list.status).toBe(403);

    const add = await addNote(id, { body: 'driver trying to write' }, asDriver());
    expect(add.status).toBe(403);

    const note = await addNote(id, { kind: 'EXCEPTION', body: 'Gate locked' });
    const noteId = note.body.data.id as string;
    for (const action of ['resolve', 'withdraw', 'retract'] as const) {
      const key = action === 'resolve' ? 'resolution' : 'reason';
      const res = await api
        .post(noteUrl(id, noteId, action))
        .set(asDriver())
        .send({ [key]: 'driver attempt' });
      expect(res.status, action).toBe(403);
    }
  });

  it('refuses a driver with 403 for an order that does not exist (no probing)', async () => {
    const list = await api.get(notesUrl('cl_does_not_exist')).set(asDriver());
    expect(list.status).toBe(403);

    const add = await addNote('cl_does_not_exist', { body: 'hello' }, asDriver());
    expect(add.status).toBe(403);
  });

  it('refuses an unauthenticated caller', async () => {
    const id = await newOrder();
    expect((await api.get(notesUrl(id))).status).toBe(401);
  });

  it('gives an operator 404 for an unknown order', async () => {
    const list = await api.get(notesUrl('cl_does_not_exist')).set(asOpA());
    expect(list.status).toBe(404);

    const add = await addNote('cl_does_not_exist', { body: 'hello' }, asOpA());
    expect(add.status).toBe(404);
  });

  it('gives 404 for a note that belongs to another order', async () => {
    const a = await newOrder();
    const b = await newOrder();
    const note = await addNote(a, { kind: 'EXCEPTION', body: 'Wrong address' });
    const noteId = note.body.data.id as string;

    const res = await api.post(noteUrl(b, noteId, 'resolve')).set(asAdmin()).send({ resolution: 'Fixed it' });
    expect(res.status).toBe(404);
  });

  it('rejects an unknown body key with 400', async () => {
    const id = await newOrder();
    const res = await addNote(id, { body: 'hi', authorName: 'Someone else' });
    expect(res.status).toBe(400);
  });

  it('rejects a CANCELLATION without who asked and how with 400', async () => {
    const id = await newOrder();
    const res = await addNote(id, { kind: 'CANCELLATION', body: 'Cancel please' });
    expect(res.status).toBe(400);
  });
});

/* ================================================================ writing */

describe('POST /api/consignments/:id/notes', () => {
  it('stamps author, status and driver from the server', async () => {
    const id = await newOrder();
    await assign(id);

    const res = await addNote(id, { body: '  Receiver asked for a morning drop  ' }, asOpA());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const dto = res.body.data;

    expect(dto.kind).toBe('NOTE');
    expect(dto.body).toBe('Receiver asked for a morning drop');
    expect(dto.statusAtWrite).toBe('ASSIGNED');
    expect(dto.driverAtWrite).toEqual({ id: ref.driverId, name: 'Test Driver' });
    expect(dto.author).toEqual({ id: opA.id, name: await signerNameOf(opA.id), role: 'operator' });
    expect(dto.needsAction).toBe(false);
    expect(dto.contact).toBeNull();
    expect(dto.resolved).toBeNull();
    expect(dto.withdrawn).toBeNull();
    expect(dto.retracted).toBeNull();
    expect(new Date(dto.createdAt).toString()).not.toBe('Invalid Date');
    // The author, just now: may retract, nothing to resolve.
    expect(dto.can).toEqual({ resolve: false, withdraw: false, retract: true });
  });

  it('signs an admin note as admin, with no driver on an unassigned order', async () => {
    const id = await newOrder();
    const res = await addNote(id, { kind: 'CUSTOMER', body: 'Asked for ETA', contactName: 'Sana', contactChannel: 'EMAIL' });
    expect(res.status).toBe(201);
    expect(res.body.data.author).toEqual({ id: adminId, name: await signerNameOf(adminId), role: 'admin' });
    expect(res.body.data.statusAtWrite).toBe('UNASSIGNED');
    expect(res.body.data.driverAtWrite).toBeNull();
    expect(res.body.data.contact).toEqual({ name: 'Sana', channel: 'EMAIL' });
  });

  it('forces needsAction on for an EXCEPTION', async () => {
    const id = await newOrder();
    const res = await addNote(id, { kind: 'EXCEPTION', body: 'Address does not exist', needsAction: false });
    expect(res.status).toBe(201);
    expect(res.body.data.needsAction).toBe(true);
    expect(res.body.data.can.resolve).toBe(true);
  });

  it('forces needsAction on for a CANCELLATION only when a driver is attached', async () => {
    const free = await newOrder();
    expect((await cancelOrder(free)).needsAction).toBe(false);

    const taken = await newOrder();
    await assign(taken);
    expect((await cancelOrder(taken)).needsAction).toBe(true);
  });

  // Reversed by the plan, Problem 1 "Ops Log": a cancellation sets Cancelled.
  it('cancels the order and keeps the driver for the record', async () => {
    const id = await newOrder();
    await assign(id);
    const note = await addNote(id, CANCEL, asOpA());
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body.data.statusAtWrite).toBe('ASSIGNED');
    expect(note.body.data.driverAtWrite).toEqual({ id: ref.driverId, name: 'Test Driver' });

    const order = await orderRow(id);
    expect(order.status).toBe('CANCELLED');
    expect(order.driverId).toBe(ref.driverId);

    expect(await overrideEvents(id)).toEqual([
      {
        fromStatus: 'ASSIGNED',
        toStatus: 'CANCELLED',
        driverId: ref.driverId,
        actorUserId: opA.id,
        actorEmail: `notes-operator-a@${TEST_DOMAIN}`,
        note: CANCEL.body,
      },
    ]);
  });

  it('leaves the status alone for every other kind of note', async () => {
    const id = await newOrder();
    await assign(id);
    await addNote(id, { body: 'Plain' });
    await addNote(id, { kind: 'EXCEPTION', body: 'Gate locked' });
    await addNote(id, { kind: 'CUSTOMER', body: 'Asked for ETA', contactName: 'Sana', contactChannel: 'EMAIL' });
    expect((await orderRow(id)).status).toBe('ASSIGNED');
    expect(await overrideEvents(id)).toEqual([]);
  });

  it('cancels a started order and tells its driver the job is gone', async () => {
    const id = await newOrder();
    await assign(id);
    await putAt(id, 'EN_ROUTE_TO_PICKUP');
    const pushToken = 'ExponentPushToken[notes-test]';
    await prisma.user.updateMany({ where: { driverId: ref.driverId }, data: { pushToken } });
    vi.mocked(sendPush).mockClear();

    const note = await addNote(id, CANCEL);
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body.data.statusAtWrite).toBe('EN_ROUTE_TO_PICKUP');
    expect((await orderRow(id)).status).toBe('CANCELLED');

    await vi.waitFor(() => expect(sendPush).toHaveBeenCalledTimes(1));
    expect(sendPush).toHaveBeenCalledWith([
      expect.objectContaining({ to: pushToken, data: { kind: 'task-removed', taskIds: [id] } }),
    ]);
    await prisma.user.updateMany({ where: { driverId: ref.driverId }, data: { pushToken: null } });
  });

  it('cancels a Failed order', async () => {
    const id = await newOrder();
    await assign(id);
    await putAt(id, 'FAILED');
    await cancelOrder(id);
    expect((await orderRow(id)).status).toBe('CANCELLED');
  });

  it('records the cancellation of an order that is already Cancelled, without a second status change', async () => {
    const id = await newOrder();
    await putAt(id, 'CANCELLED');
    const c = await cancelOrder(id);

    expect((await orderRow(id)).status).toBe('CANCELLED');
    expect(await overrideEvents(id)).toEqual([]);
    const log = await api.get(notesUrl(id)).set(asOpA());
    expect(log.body.summary.cancellation).toMatchObject({ id: c.id, statusAtWrite: 'CANCELLED' });
  });

  it('still refuses a delivered order, and changes nothing', async () => {
    const id = await newOrder();
    await assign(id);
    await putAt(id, 'DELIVERED', { pickedUpAt: new Date(), deliveredAt: new Date() });

    const res = await addNote(id, CANCEL);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ORDER_DELIVERED');
    expect((await orderRow(id)).status).toBe('DELIVERED');
    expect(await prisma.consignmentNote.count({ where: { consignmentId: id } })).toBe(0);
  });

  it('cuts a long cancellation to fit the status reason, and keeps the note whole', async () => {
    const id = await newOrder();
    const body = 'x'.repeat(1200);
    const res = await addNote(id, { ...CANCEL, body });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.body).toBe(body);
    expect((await overrideEvents(id))[0]?.note).toBe('x'.repeat(500));
  });

  it('two cancellations at once: one wins, the other is 409, one status change', async () => {
    const id = await newOrder();
    const both = await Promise.all([addNote(id, CANCEL, asOpA()), addNote(id, CANCEL, asOpB())]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(both.find((r) => r.status === 409)?.body.error.code).toBe('CANCELLATION_ON_FILE');

    expect(await prisma.consignmentNote.count({ where: { consignmentId: id } })).toBe(1);
    expect(await overrideEvents(id)).toHaveLength(1);
    expect((await orderRow(id)).status).toBe('CANCELLED');
  });

  it('refuses a second CANCELLATION while one stands with 409 CANCELLATION_ON_FILE', async () => {
    const id = await newOrder();
    await cancelOrder(id);

    const again = await addNote(id, { ...CANCEL, body: 'Second call, same request' }, asOpB());
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CANCELLATION_ON_FILE');

    expect(await prisma.consignmentNote.count({ where: { consignmentId: id, kind: 'CANCELLATION' } })).toBe(1);
  });

  it('allows a new CANCELLATION once the previous one is withdrawn', async () => {
    const id = await newOrder();
    const first = await cancelOrder(id);
    const w = await api.post(noteUrl(id, first.id, 'withdraw')).set(asAdmin()).send({ reason: 'Customer changed mind' });
    expect(w.status).toBe(200);

    const again = await addNote(id, CANCEL);
    expect(again.status).toBe(201);
  });
});

/* ======================================================== reading the log */

describe('GET /api/consignments/:id/notes', () => {
  it('lists newest first with a summary over every note and the booking note', async () => {
    const id = await newOrder();
    const n1 = await addNote(id, { body: 'First' });
    const n2 = await addNote(id, { kind: 'EXCEPTION', body: 'Second' });
    const c = await cancelOrder(id);

    const res = await api.get(notesUrl(id)).set(asOpA());
    expect(res.status).toBe(200);
    expect(res.body.data.map((n: { id: string }) => n.id)).toEqual([c.id, n2.body.data.id, n1.body.data.id]);
    expect(res.body.summary.total).toBe(3);
    expect(res.body.summary.openActions).toBe(1);
    expect(res.body.summary.cancellation).toMatchObject({
      id: c.id,
      statusAtWrite: 'UNASSIGNED',
      contactName: 'Ali Raza',
      contactChannel: 'PHONE',
      body: CANCEL.body,
    });
    expect(res.body.bookingNote).toBe('Handle with care');

    // A filter narrows the list, never the summary.
    const open = await api.get(notesUrl(id)).set(asOpA()).query({ filter: 'open' });
    expect(open.status).toBe(200);
    expect(open.body.data.map((n: { id: string }) => n.id)).toEqual([n2.body.data.id]);
    expect(open.body.summary.total).toBe(3);

    const bad = await api.get(notesUrl(id)).set(asOpA()).query({ filter: 'nope' });
    expect(bad.status).toBe(400);
  });
});

/* ============================================================ assignment */

describe('assignment while a cancellation stands', () => {
  it('refuses a single assign with 409 CANCELLATION_ON_FILE', async () => {
    const id = await newOrder();
    await cancelOrder(id);

    const res = await assign(id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CANCELLATION_ON_FILE');
    expect(res.body.error.message).toMatch(/Reinstate it in the Ops Log/);

    // Reversed by the plan, Problem 1 "Ops Log": a cancellation sets Cancelled.
    const order = await orderRow(id);
    expect(order.status).toBe('CANCELLED');
    expect(order.driverId).toBeNull();
  });

  it('refuses a driver swap on an assigned order', async () => {
    const id = await newOrder();
    await assign(id);
    await cancelOrder(id);

    const res = await assign(id, ref.driverBId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CANCELLATION_ON_FILE');
  });

  // Reversed by the plan, Problem 1 status table: Failed / Cancelled keep the
  // driver for the record, so there is nothing to unassign.
  it('refuses to unassign a cancelled order', async () => {
    const id = await newOrder();
    await assign(id);
    await cancelOrder(id);

    const res = await api.delete(`/api/consignments/${id}/assign`).set(asAdmin());
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    const order = await orderRow(id);
    expect(order.status).toBe('CANCELLED');
    expect(order.driverId).toBe(ref.driverId);
  });

  it('lists a cancelled order in failed[] of a bulk assign', async () => {
    const cancelled = await newOrder();
    const fine = await newOrder();
    await cancelOrder(cancelled);

    const res = await api
      .post('/api/consignments/assign-bulk')
      .set(asAdmin())
      .send({ consignmentIds: [cancelled, fine], driverId: ref.driverId });
    expect(res.status).toBe(200);
    expect(res.body.assigned).toEqual([fine]);
    expect(res.body.failed).toHaveLength(1);
    expect(res.body.failed[0]).toMatchObject({ id: cancelled, code: 'CANCELLATION_ON_FILE' });
    expect(res.body.counts).toMatchObject({ requested: 2, assigned: 1, failed: 1 });
  });

  it('assigns again once the cancellation is withdrawn (Reinstate)', async () => {
    const id = await newOrder();
    const c = await cancelOrder(id);

    const w = await api.post(noteUrl(id, c.id, 'withdraw')).set(asOpB()).send({ reason: 'Customer wants it after all' });
    expect(w.status, JSON.stringify(w.body)).toBe(200);
    expect(w.body.data.withdrawn).toMatchObject({
      byName: await signerNameOf(opB.id),
      reason: 'Customer wants it after all',
    });
    expect(w.body.data.can.withdraw).toBe(false);

    const again = await api.post(noteUrl(id, c.id, 'withdraw')).set(asOpB()).send({ reason: 'Twice over' });
    expect(again.status).toBe(409);

    const res = await assign(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('ASSIGNED');

    const log = await api.get(notesUrl(id)).set(asOpA());
    expect(log.body.summary.cancellation).toBeNull();
    // The withdrawn cancellation still counts as a note; it just no longer stands.
    expect(log.body.summary.total).toBe(1);
  });

  it('assigns again once the cancellation is retracted by an admin', async () => {
    const id = await newOrder();
    const c = await cancelOrder(id, asOpA());

    const r = await api.post(noteUrl(id, c.id, 'retract')).set(asAdmin()).send({ reason: 'Logged on the wrong order' });
    expect(r.status).toBe(200);

    expect((await assign(id)).status).toBe(200);
  });

  it('refuses withdraw on a note that is not a cancellation', async () => {
    const id = await newOrder();
    const n = await addNote(id, { body: 'Plain note' });
    const res = await api.post(noteUrl(id, n.body.data.id, 'withdraw')).set(asAdmin()).send({ reason: 'Not a cancellation' });
    expect(res.status).toBe(409);
  });
});

/* ==================================================== lifting a cancellation */

describe.each([
  ['withdraw (Reinstate)', withdraw],
  ['retract', retract],
])('%s reopens the order', (_name, lift) => {
  it('goes back to Unassigned, with no driver, when nothing was collected', async () => {
    const id = await newOrder();
    await assign(id);
    await putAt(id, 'EN_ROUTE_TO_PICKUP');
    const c = await cancelOrder(id);

    const res = await lift(id, c.id, 'Cancelled by mistake');
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(await orderRow(id)).toMatchObject({
      status: 'UNASSIGNED',
      driverId: null,
      assignedAt: null,
      pickedUpAt: null,
    });
    expect((await overrideEvents(id)).at(-1)).toMatchObject({
      fromStatus: 'CANCELLED',
      toStatus: 'UNASSIGNED',
      note: 'Cancelled by mistake',
    });
    expect((await assign(id, ref.driverBId)).status).toBe(200);
  });

  it('goes back to Picked Up with the same driver when the parcel was collected', async () => {
    const id = await newOrder();
    await assign(id);
    const pickedUpAt = new Date(Date.now() - 60 * 60_000);
    await putAt(id, 'EN_ROUTE_TO_DELIVERY', { pickedUpAt });
    await addPickupProof(id);
    const c = await cancelOrder(id);

    const res = await lift(id, c.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const order = await orderRow(id);
    expect(order.status).toBe('PICKED_UP');
    expect(order.driverId).toBe(ref.driverId);
    expect(order.pickedUpAt?.getTime()).toBe(pickedUpAt.getTime());
    expect(
      await prisma.proofOfDelivery.count({ where: { consignmentId: id, leg: 'PICKUP', supersededAt: null } }),
    ).toBe(1);
  });

  it('counts a parcel as collected by its pickup time alone, without a proof', async () => {
    const id = await newOrder();
    await assign(id);
    await putAt(id, 'PICKED_UP', { pickedUpAt: new Date() });
    const c = await cancelOrder(id);
    expect((await lift(id, c.id)).status).toBe(200);
    expect((await orderRow(id)).status).toBe('PICKED_UP');
  });

  it('does not count a pickup proof that was put away', async () => {
    const id = await newOrder();
    await assign(id);
    await addPickupProof(id, new Date());
    const c = await cancelOrder(id);
    expect((await lift(id, c.id)).status).toBe(200);
    expect((await orderRow(id)).status).toBe('UNASSIGNED');
  });

  it('only closes the note when the order is no longer Cancelled', async () => {
    const id = await newOrder();
    await assign(id);
    const c = await cancelOrder(id);
    await putAt(id, 'FAILED');

    const res = await lift(id, c.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const order = await orderRow(id);
    expect(order.status).toBe('FAILED');
    expect(order.driverId).toBe(ref.driverId);

    const log = await api.get(notesUrl(id)).set(asOpA());
    expect(log.body.summary.cancellation).toBeNull();
  });

  it('two at once: one wins, the other is 409, the order moves once', async () => {
    const id = await newOrder();
    const c = await cancelOrder(id);
    const both = await Promise.all([lift(id, c.id), lift(id, c.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await orderRow(id)).status).toBe('UNASSIGNED');
    expect((await overrideEvents(id)).filter((e) => e.toStatus === 'UNASSIGNED')).toHaveLength(1);
  });

  it('leaves the order Cancelled when the caller is refused', async () => {
    const id = await newOrder();
    const c = await cancelOrder(id);
    expect((await lift(id, c.id, 'no')).status).toBe(400);
    expect((await lift(id, c.id, 'Driver trying', asDriver())).status).toBe(403);
    expect((await orderRow(id)).status).toBe('CANCELLED');
  });
});

describe('a cancellation that no longer stands', () => {
  it('does not reopen an order cancelled again since, when it is retracted', async () => {
    const id = await newOrder();
    const first = await cancelOrder(id);
    expect((await withdraw(id, first.id)).status).toBe(200);
    await cancelOrder(id);

    const res = await retract(id, first.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await orderRow(id)).status).toBe('CANCELLED');
    const log = await api.get(notesUrl(id)).set(asOpA());
    expect(log.body.summary.cancellation).not.toBeNull();
  });

  it('answers a second Reinstate with who did the first', async () => {
    const id = await newOrder();
    const c = await cancelOrder(id);
    expect((await withdraw(id, c.id, 'Back on', asOpB())).status).toBe(200);
    const again = await withdraw(id, c.id);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain(`Already reinstated by ${await signerNameOf(opB.id)}`);
  });
});

/* ======================================================== close-out rules */

describe('resolve', () => {
  it('marks an open action done once; the second attempt is 409 naming who', async () => {
    const id = await newOrder();
    const n = await addNote(id, { kind: 'EXCEPTION', body: 'Receiver not answering' }, asOpA());
    const noteId = n.body.data.id as string;

    const first = await api.post(noteUrl(id, noteId, 'resolve')).set(asOpB()).send({ resolution: '  Reached them by SMS  ' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.resolved).toMatchObject({
      byName: await signerNameOf(opB.id),
      resolution: 'Reached them by SMS',
    });
    expect(first.body.data.can.resolve).toBe(false);

    const second = await api.post(noteUrl(id, noteId, 'resolve')).set(asOpA()).send({ resolution: 'Me too' });
    expect(second.status).toBe(409);
    expect(second.body.error.message).toContain(`Already done by ${await signerNameOf(opB.id)}`);

    const log = await api.get(notesUrl(id)).set(asOpA());
    expect(log.body.summary.openActions).toBe(0);
  });

  it('refuses a note that never needed action', async () => {
    const id = await newOrder();
    const n = await addNote(id, { body: 'Just a note' });
    const res = await api.post(noteUrl(id, n.body.data.id, 'resolve')).set(asAdmin()).send({ resolution: 'Done it' });
    expect(res.status).toBe(409);
  });

  it('rejects a reason shorter than 3 characters', async () => {
    const id = await newOrder();
    const n = await addNote(id, { kind: 'EXCEPTION', body: 'Gate locked' });
    const res = await api.post(noteUrl(id, n.body.data.id, 'resolve')).set(asAdmin()).send({ resolution: ' ok ' });
    expect(res.status).toBe(400);
  });
});

describe('retract', () => {
  it('refuses another operator with 403, lets an admin, then 409 on a second retract', async () => {
    const id = await newOrder();
    const n = await addNote(id, { kind: 'EXCEPTION', body: 'Wrong order, sorry' }, asOpA());
    const noteId = n.body.data.id as string;

    const byOther = await api.post(noteUrl(id, noteId, 'retract')).set(asOpB()).send({ reason: 'Not mine to retract' });
    expect(byOther.status).toBe(403);

    const byAdmin = await api.post(noteUrl(id, noteId, 'retract')).set(asAdmin()).send({ reason: 'Posted on the wrong order' });
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
    expect(byAdmin.body.data.retracted).toMatchObject({
      byName: await signerNameOf(adminId),
      reason: 'Posted on the wrong order',
    });
    expect(byAdmin.body.data.can).toEqual({ resolve: false, withdraw: false, retract: false });

    const again = await api.post(noteUrl(id, noteId, 'retract')).set(asAdmin()).send({ reason: 'Once more' });
    expect(again.status).toBe(409);

    // Still listed (struck through in the console), but counted nowhere.
    const log = await api.get(notesUrl(id)).set(asOpA());
    expect(log.body.data).toHaveLength(1);
    expect(log.body.data[0].retracted).not.toBeNull();
    expect(log.body.summary).toEqual({ total: 0, openActions: 0, cancellation: null });
  });

  it('lets the author retract their own note straight away', async () => {
    const id = await newOrder();
    const n = await addNote(id, { body: 'Typo note' }, asOpA());
    const res = await api.post(noteUrl(id, n.body.data.id, 'retract')).set(asOpA()).send({ reason: 'Typo, rewriting' });
    expect(res.status).toBe(200);
  });

  it("refuses the author once the 15-minute window has passed", async () => {
    const id = await newOrder();
    const n = await addNote(id, { body: 'Old note' }, asOpA());
    const noteId = n.body.data.id as string;
    // createdAt is outside the close-out groups, so the append-only trigger
    // refuses an UPDATE of it; re-create the row with an old timestamp instead.
    const row = await prisma.consignmentNote.findUniqueOrThrow({ where: { id: noteId } });
    await prisma.$transaction([
      prisma.consignmentNote.delete({ where: { id: noteId } }),
      prisma.consignmentNote.create({ data: { ...row, createdAt: new Date(Date.now() - 16 * 60_000) } }),
    ]);

    const res = await api.post(noteUrl(id, noteId, 'retract')).set(asOpA()).send({ reason: 'Too late now' });
    expect(res.status).toBe(403);
  });
});

/* ================================================== what drivers can see */

describe('driver view of the order', () => {
  it('never carries note text on GET /api/consignments/:id', async () => {
    const id = await newOrder();
    await assign(id);
    const secret = 'INTERNAL-ONLY customer was rude on the phone 7c1f';
    await addNote(id, { kind: 'CUSTOMER', body: secret, contactName: 'Customer', contactChannel: 'PHONE' });
    await addNote(id, { kind: 'EXCEPTION', body: `${secret} exception` });

    const res = await api.get(`/api/consignments/${id}`).set(asDriver());
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('7c1f');
    expect(res.body).not.toHaveProperty('opsLog');
    expect(res.body).not.toHaveProperty('opsNotes');
    expect(res.body).not.toHaveProperty('notes');
  });

  it('never carries the text of a cancellation or of its reinstatement', async () => {
    const id = await newOrder();
    await assign(id);
    await putAt(id, 'PICKED_UP', { pickedUpAt: new Date() });
    const c = await addNote(id, { ...CANCEL, body: 'INTERNAL-ONLY customer disputes the invoice 9d2e' });
    expect(c.status).toBe(201);

    // Closed to the driver while it is cancelled.
    expect((await api.get(`/api/consignments/${id}`).set(asDriver())).status).toBe(403);

    expect((await withdraw(id, c.body.data.id, 'INTERNAL-ONLY paid up 9d2e')).status).toBe(200);
    const res = await api.get(`/api/consignments/${id}`).set(asDriver());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('PICKED_UP');
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('9d2e');
    expect(text).not.toContain('CANCELLED');
  });
});

/* ============================================================ list rows */

describe('GET /api/consignments — opsLog on every row', () => {
  type Row = {
    id: string;
    opsLog: {
      count: number;
      openActions: number;
      cancellation: { at: string; byName: string } | null;
      lastAt: string | null;
      lastByName: string | null;
    };
  };

  const listRows = async (query: Record<string, unknown> = {}) => {
    const res = await api.get('/api/consignments').set(asOpA()).query({ pageSize: 100, ...query });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data as Row[];
  };

  it('carries counts, the standing cancellation and the last writer; zeros when none', async () => {
    const quiet = await newOrder();
    const busy = await newOrder();

    await addNote(busy, { body: 'First' }, asOpA());
    await addNote(busy, { kind: 'EXCEPTION', body: 'Open thing' }, asOpA());
    const gone = await addNote(busy, { body: 'Retract me' }, asOpA());
    await api.post(noteUrl(busy, gone.body.data.id, 'retract')).set(asAdmin()).send({ reason: 'Not needed' });
    await cancelOrder(busy, asOpB());

    const rows = await listRows();
    const q = rows.find((r) => r.id === quiet);
    const b = rows.find((r) => r.id === busy);
    expect(q?.opsLog).toEqual({ count: 0, openActions: 0, cancellation: null, lastAt: null, lastByName: null });

    const opBName = await signerNameOf(opB.id);
    expect(b?.opsLog.count).toBe(3);
    expect(b?.opsLog.openActions).toBe(1);
    expect(b?.opsLog.cancellation).toMatchObject({ byName: opBName });
    expect(b?.opsLog.lastByName).toBe(opBName);
    expect(b?.opsLog.lastAt).not.toBeNull();
  });

  it('filters with opsFlag=cancelled and opsFlag=open', async () => {
    const plain = await newOrder();
    const cancelled = await newOrder();
    const withAction = await newOrder();
    const reinstated = await newOrder();

    await addNote(plain, { body: 'Nothing to see' });
    await cancelOrder(cancelled);
    await addNote(withAction, { kind: 'EXCEPTION', body: 'Needs a call' });
    const c = await cancelOrder(reinstated);
    await api.post(noteUrl(reinstated, c.id, 'withdraw')).set(asAdmin()).send({ reason: 'Back on' });

    const cancelledIds = (await listRows({ opsFlag: 'cancelled' })).map((r) => r.id);
    expect(cancelledIds).toEqual([cancelled]);

    const openIds = (await listRows({ opsFlag: 'open' })).map((r) => r.id);
    expect(openIds).toEqual([withAction]);

    const bad = await api.get('/api/consignments').set(asOpA()).query({ opsFlag: 'bogus' });
    expect(bad.status).toBe(400);
  });
});
