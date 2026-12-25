import type { ConsignmentStatus, PodLeg } from '@prisma/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The phone's side of a correction: what it is told, and once per driver.
vi.mock('../src/utils/push.js', async (original) => ({
  ...(await original<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => {}),
}));
// The real thing, wrapped so one order in a batch can be made to fail unexpectedly.
vi.mock('../src/modules/consignments/consignments.override.repository.js', async (original) => {
  const actual =
    await original<typeof import('../src/modules/consignments/consignments.override.repository.js')>();
  return { ...actual, overrideStatusTx: vi.fn(actual.overrideStatusTx) };
});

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
import { PNG_1X1 } from './helpers/files.js';
import { CLOSED_OFF_STATUSES, STATUS_ORDER, stepOf } from '../src/constants/statusFlow.js';
import {
  overrideStatusTx,
  type OverrideTxInput,
} from '../src/modules/consignments/consignments.override.repository.js';
import { saveOrderQuote } from '../src/modules/quotes/quotes.service.js';
import { AppError } from '../src/utils/httpError.js';
import { sendPush } from '../src/utils/push.js';

const ALL: ConsignmentStatus[] = [...STATUS_ORDER, ...CLOSED_OFF_STATUSES];
const PICKED_UP_STEP = stepOf('PICKED_UP');
const REASON = 'Driver tapped the wrong button';

const COLLECTED_AT = new Date('2026-03-02T14:05:06.789Z');
const DELIVERED_AT = new Date('2026-03-02T16:07:08.123Z');
const ASSIGNED_AT = new Date('2026-03-02T12:00:00.001Z');

let ref: Reference;
let token: string;
let driverToken: string;
let driverBToken: string;
let adminId: string;

const auth = () => authHeader(token);
const tokenOf = (n: number) => `ExponentPushToken[override-${n}]`;

beforeAll(async () => {
  ref = await seedReference();
  token = await getToken();
  driverToken = await getDriverToken(ref.driverId);
  driverBToken = await getDriverToken(ref.driverBId);
  adminId = (await prisma.user.findUniqueOrThrow({ where: { email: TEST_ADMIN_EMAIL } })).id;
  await prisma.user.update({ where: { driverId: ref.driverId }, data: { pushToken: tokenOf(1) } });
  await prisma.user.update({ where: { driverId: ref.driverBId }, data: { pushToken: tokenOf(2) } });
});

beforeEach(async () => {
  await prisma.route.deleteMany({});
  await cleanConsignments();
  await shift(ref.driverId, true);
  await shift(ref.driverBId, true);
  await settle();
  vi.mocked(sendPush).mockClear();
});

afterEach(() => {
  vi.mocked(overrideStatusTx).mockClear();
});

/* ------------------------------------------------------------- helpers */

const shift = (id: string, onShift: boolean) =>
  prisma.driver.update({ where: { id }, data: { onShift, active: true } });

async function newOrder(): Promise<string> {
  const res = await api.post('/api/consignments').set(auth()).send(buildConsignment(ref.clientId));
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const orderNoOf = async (id: string) =>
  (await prisma.consignment.findUniqueOrThrow({ where: { id } })).orderNo;

function proofRow(consignmentId: string, leg: PodLeg, capturedAt: Date) {
  return {
    consignmentId,
    leg,
    photoPath: `${consignmentId}/${leg}/photo.png`,
    photoMime: 'image/png',
    photoBytes: 1,
    signaturePath: `${consignmentId}/${leg}/signature.png`,
    signatureMime: 'image/png',
    signatureBytes: 1,
    signedByName: 'Someone',
    capturedAt,
    capturedByDriverId: ref.driverId,
  };
}

/**
 * Put an order in a status the way a real run would have left it: a driver, the
 * times of the stops behind it, and a current proof for each of them.
 */
async function place(
  id: string,
  status: ConsignmentStatus,
  opts: { driverId?: string | null } = {},
): Promise<void> {
  const collected = stepOf(status) >= PICKED_UP_STEP || status === 'FAILED' || status === 'CANCELLED';
  const delivered = status === 'DELIVERED';
  const driverId =
    status === 'UNASSIGNED' ? null : opts.driverId === undefined ? ref.driverId : opts.driverId;

  await prisma.trackingEvent.deleteMany({ where: { consignmentId: id } });
  await prisma.proofOfDelivery.deleteMany({ where: { consignmentId: id } });
  await prisma.consignment.update({
    where: { id },
    data: {
      status,
      driverId,
      assignedAt: status === 'UNASSIGNED' ? null : ASSIGNED_AT,
      pickedUpAt: collected ? COLLECTED_AT : null,
      deliveredAt: delivered ? DELIVERED_AT : null,
    },
  });
  if (collected) await prisma.proofOfDelivery.create({ data: proofRow(id, 'PICKUP', COLLECTED_AT) });
  if (delivered) await prisma.proofOfDelivery.create({ data: proofRow(id, 'DELIVERY', DELIVERED_AT) });
}

async function placed(status: ConsignmentStatus, opts?: { driverId?: string | null }) {
  const id = await newOrder();
  await place(id, status, opts);
  return id;
}

const load = (id: string) =>
  prisma.consignment.findUniqueOrThrow({
    where: { id },
    include: { proofs: true, trackingEvents: { orderBy: { recordedAt: 'asc' } } },
  });

const currentLegs = (proofs: { leg: PodLeg; supersededAt: Date | null }[]) =>
  proofs
    .filter((p) => p.supersededAt === null)
    .map((p) => p.leg)
    .sort();

const send = (body: object, as = token) =>
  api.post('/api/consignments/override-status').set(authHeader(as)).send(body);

/** One order, and it must have worked. */
async function move(id: string, status: ConsignmentStatus, extra: object = {}) {
  const res = await send({ consignmentIds: [id], status, reason: REASON, ...extra });
  expect(res.status).toBe(200);
  expect(res.body.failed).toEqual([]);
  expect(res.body.updated).toEqual([id]);
  return res.body;
}

/** Pushes go out after the response, so let anything in flight land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

async function pushes() {
  await settle();
  return vi.mocked(sendPush).mock.calls.flatMap(([messages]) => messages);
}

const pushesTo = async (n: number) => (await pushes()).filter((m) => m.to === tokenOf(n));

const txInput = (id: string, target: ConsignmentStatus, extra: Partial<OverrideTxInput> = {}) => ({
  id,
  target,
  reason: REASON,
  actorId: adminId,
  actorEmail: TEST_ADMIN_EMAIL,
  actorName: 'Test Admin',
  ...extra,
});

/** A document signed at one stop. */
async function signedDocument(id: string, leg: PodLeg, signerName: string) {
  return prisma.orderDocument.create({
    data: {
      consignmentId: id,
      kind: 'BILL_OF_LADING',
      path: `${id}/bol.pdf`,
      mime: 'application/pdf',
      bytes: 1,
      signatures: { create: signatureRow(leg, signerName) },
    },
    include: { signatures: true },
  });
}

const signatureRow = (leg: PodLeg, signerName: string) => ({
  leg,
  signerName,
  signaturePath: `sig-${signerName}.png`,
  signatureMime: 'image/png',
  signatureBytes: 1,
});

const cancellationNote = (consignmentId: string) =>
  prisma.consignmentNote.create({
    data: {
      consignmentId,
      kind: 'CANCELLATION',
      body: 'Customer called it off',
      contactName: 'Sana',
      contactChannel: 'PHONE',
      statusAtWrite: 'ASSIGNED',
      authorUserId: adminId,
      authorName: 'Test Admin',
      authorRole: 'admin',
    },
  });

async function routeWith(driverId: string, ids: string[]) {
  return prisma.route.create({
    data: {
      driverId,
      startLat: 43.6,
      startLng: -79.6,
      stops: {
        create: ids.map((consignmentId, i) => ({
          consignmentId,
          seq: i + 1,
          plannedLat: 43.6,
          plannedLng: -79.6,
        })),
      },
    },
  });
}

/* ================================================== every status to every other */

describe('any status to any other', () => {
  for (const from of ALL) {
    it(`from ${from}`, async () => {
      const id = await newOrder();

      for (const to of ALL) {
        await place(id, from);
        const before = await load(id);
        const startedAt = Date.now();
        const where = `${from} -> ${to}`;

        const res = await send({
          consignmentIds: [id],
          status: to,
          reason: REASON,
          driverId: ref.driverBId,
        });
        expect(res.status, where).toBe(200);
        expect(res.body.failed, where).toEqual([]);
        const after = await load(id);

        if (from === to) {
          expect(res.body.skipped, where).toEqual([id]);
          expect(res.body.counts, where).toEqual({ requested: 1, updated: 0, skipped: 1, failed: 0 });
          expect(after, where).toEqual(before);
          continue;
        }

        expect(res.body.updated, where).toEqual([id]);
        expect(after.status, where).toBe(to);

        // The driver: kept, filled in, removed, or left for the record.
        const closing = to === 'FAILED' || to === 'CANCELLED';
        const expectedDriver =
          to === 'UNASSIGNED'
            ? null
            : closing
              ? before.driverId
              : (before.driverId ?? ref.driverBId);
        expect(after.driverId, where).toBe(expectedDriver);

        // Proofs: kept in history when their stop is undone, never deleted.
        const step = stepOf(to);
        const legsBefore = currentLegs(before.proofs);
        const expectedLegs = closing
          ? legsBefore
          : legsBefore.filter((leg) => (leg === 'PICKUP' ? step >= PICKED_UP_STEP : to === 'DELIVERED'));
        expect(currentLegs(after.proofs), where).toEqual(expectedLegs);
        expect(after.proofs.length, where).toBe(before.proofs.length);
        for (const p of after.proofs.filter((row) => row.supersededAt)) {
          expect(p.supersededReason, where).toBe(REASON);
        }

        // Times: cleared with their stop, kept when they were there, filled when not.
        const expectTime = (actual: Date | null, kept: Date | null, done: boolean) => {
          if (closing) expect(actual, where).toEqual(kept);
          else if (!done) expect(actual, where).toBeNull();
          else if (kept) expect(actual, where).toEqual(kept);
          else expect(actual!.getTime(), where).toBeGreaterThanOrEqual(startedAt);
        };
        expectTime(after.pickedUpAt, before.pickedUpAt, step >= PICKED_UP_STEP);
        expectTime(after.deliveredAt, before.deliveredAt, to === 'DELIVERED');
        expectTime(after.assignedAt, before.assignedAt, to !== 'UNASSIGNED');

        // One event, signed, with the reason as typed.
        expect(after.trackingEvents, where).toHaveLength(1);
        expect(after.trackingEvents[0], where).toMatchObject({
          fromStatus: from,
          toStatus: to,
          isOverride: true,
          note: REASON,
          actorUserId: adminId,
          actorEmail: TEST_ADMIN_EMAIL,
          driverId: expectedDriver ?? before.driverId,
        });
        expect(after.lastUpdatedByUserId, where).toBe(adminId);
      }
    });
  }
});

/* ======================================================================= driver */

describe('the driver', () => {
  it('fails an order that needs one and has none, and changes nothing', async () => {
    const id = await newOrder();
    const before = await load(id);

    const res = await send({ consignmentIds: [id], status: 'AT_PICKUP', reason: REASON });

    expect(res.status).toBe(200);
    expect(res.body.updated).toEqual([]);
    expect(res.body.failed).toEqual([
      {
        id,
        orderNo: before.orderNo,
        clientReference: before.clientReference,
        code: 'DRIVER_REQUIRED',
        message: 'Pick a driver for this order',
      },
    ]);
    expect(await load(id)).toEqual(before);
  });

  it('asks for one when reopening an order that was closed off without a driver', async () => {
    const id = await placed('CANCELLED', { driverId: null });
    const res = await send({ consignmentIds: [id], status: 'ASSIGNED', reason: REASON });
    expect(res.body.failed[0].code).toBe('DRIVER_REQUIRED');
  });

  it('lets an order nobody has be failed or cancelled without one', async () => {
    const id = await newOrder();
    await move(id, 'FAILED');
    expect(await load(id)).toMatchObject({ status: 'FAILED', driverId: null });
    await move(id, 'CANCELLED', { driverId: ref.driverId });
    // A driver sent along is not attached to a closed-off order.
    expect(await load(id)).toMatchObject({ status: 'CANCELLED', driverId: null });
  });

  it('gives the picked driver only to orders without one', async () => {
    const own = await placed('ASSIGNED');
    const none = await newOrder();

    const res = await send({
      consignmentIds: [own, none],
      status: 'EN_ROUTE_TO_PICKUP',
      reason: REASON,
      driverId: ref.driverBId,
    });

    expect(res.body.counts).toEqual({ requested: 2, updated: 2, skipped: 0, failed: 0 });
    expect((await load(own)).driverId).toBe(ref.driverId);
    expect((await load(none)).driverId).toBe(ref.driverBId);
  });

  it('gives him all of them when asked to', async () => {
    const own = await placed('DELIVERED');
    const none = await newOrder();

    await send({
      consignmentIds: [own, none],
      status: 'PICKED_UP',
      reason: REASON,
      driverId: ref.driverBId,
      driverForAll: true,
    }).expect(200);

    expect((await load(own)).driverId).toBe(ref.driverBId);
    expect((await load(none)).driverId).toBe(ref.driverBId);
  });

  it('changes only the driver when the status is already right', async () => {
    const id = await placed('AT_PICKUP');
    await move(id, 'AT_PICKUP', { driverId: ref.driverBId, driverForAll: true });

    const after = await load(id);
    expect(after).toMatchObject({ status: 'AT_PICKUP', driverId: ref.driverBId });
    expect(after.assignedAt).toEqual(ASSIGNED_AT);
    expect(after.trackingEvents[0]).toMatchObject({
      fromStatus: 'AT_PICKUP',
      toStatus: 'AT_PICKUP',
      driverId: ref.driverBId,
    });
  });

  it('refuses a new driver who is off shift, inactive or unknown, as assigning does', async () => {
    const id = await newOrder();
    const attempt = async (driverId: string) => {
      const res = await send({ consignmentIds: [id], status: 'ASSIGNED', reason: REASON, driverId });
      expect(res.status).toBe(200);
      return res.body.failed[0];
    };

    await shift(ref.driverBId, false);
    expect(await attempt(ref.driverBId)).toMatchObject({
      code: 'CONFLICT',
      message: 'Driver "Test Driver B" is off shift — they must clock on before taking new work',
    });

    await prisma.driver.update({ where: { id: ref.driverBId }, data: { active: false } });
    expect(await attempt(ref.driverBId)).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Driver "Test Driver B" is inactive',
    });

    expect(await attempt('nobody')).toMatchObject({ code: 'BAD_REQUEST', message: 'Unknown driver' });
    expect((await load(id)).status).toBe('UNASSIGNED');
  });

  it('keeps the current driver even after he clocked off, whether or not he is named', async () => {
    const id = await placed('FAILED');
    await prisma.driver.update({
      where: { id: ref.driverId },
      data: { onShift: false, active: false },
    });

    await move(id, 'ASSIGNED');
    await move(id, 'AT_DELIVERY', { driverId: ref.driverId, driverForAll: true });
    expect((await load(id)).driverId).toBe(ref.driverId);
  });
});

/* ============================================================= proofs and times */

describe('proofs', () => {
  it('archives a proof and the paperwork signed at that stop at one moment', async () => {
    const id = await placed('DELIVERED');
    const doc = await signedDocument(id, 'DELIVERY', 'Wrong Person');
    await prisma.orderDocumentSignature.create({
      data: { ...signatureRow('PICKUP', 'Shipper'), documentId: doc.id },
    });

    await move(id, 'EN_ROUTE_TO_DELIVERY');

    const { proofs, trackingEvents } = await load(id);
    const delivery = proofs.find((p) => p.leg === 'DELIVERY')!;
    expect(delivery.supersededAt).not.toBeNull();
    expect(delivery.supersededReason).toBe(REASON);

    const signatures = await prisma.orderDocumentSignature.findMany({ where: { documentId: doc.id } });
    const of = (leg: PodLeg) => signatures.find((s) => s.leg === leg)!;
    expect(of('DELIVERY').supersededAt).toEqual(delivery.supersededAt);
    expect(of('PICKUP').supersededAt).toBeNull();
    // The timeline can say why, at the same moment.
    expect(trackingEvents.at(-1)!.recordedAt).toEqual(delivery.supersededAt);

    // The stop is free again: the right person can sign and be photographed.
    await prisma.proofOfDelivery.create({ data: proofRow(id, 'DELIVERY', new Date()) });
    await prisma.orderDocumentSignature.create({
      data: { ...signatureRow('DELIVERY', 'Right Person'), documentId: doc.id },
    });
  });

  it('brings the earlier proof, its time and its signatures back when asked', async () => {
    const id = await placed('DELIVERED');
    const doc = await signedDocument(id, 'DELIVERY', 'Receiver');

    await move(id, 'ASSIGNED');
    expect(await load(id)).toMatchObject({ pickedUpAt: null, deliveredAt: null });

    await move(id, 'DELIVERED', { useEarlierProofs: true });

    const after = await load(id);
    expect(currentLegs(after.proofs)).toEqual(['DELIVERY', 'PICKUP']);
    expect(after.proofs.every((p) => p.supersededReason === null)).toBe(true);
    expect(after.pickedUpAt).toEqual(COLLECTED_AT);
    expect(after.deliveredAt).toEqual(DELIVERED_AT);
    const [signature] = await prisma.orderDocumentSignature.findMany({ where: { documentId: doc.id } });
    expect(signature!.supersededAt).toBeNull();
  });

  it('leaves the earlier proof in history when not asked, and stamps the time now', async () => {
    const id = await placed('DELIVERED');
    await move(id, 'PICKED_UP');
    const startedAt = Date.now();
    await move(id, 'DELIVERED');

    const after = await load(id);
    expect(currentLegs(after.proofs)).toEqual(['PICKUP']);
    expect(after.pickedUpAt).toEqual(COLLECTED_AT);
    expect(after.deliveredAt!.getTime()).toBeGreaterThanOrEqual(startedAt);
  });

  it('never brings back what the same call archives', async () => {
    const id = await placed('DELIVERED');
    await move(id, 'AT_DELIVERY', { useEarlierProofs: true });
    const after = await load(id);
    expect(currentLegs(after.proofs)).toEqual(['PICKUP']);
    expect(after.deliveredAt).toBeNull();
  });

  it('picks the newest archived proof, and only its own signatures', async () => {
    const id = await placed('AT_DELIVERY');
    const older = new Date('2026-03-03T10:00:00.000Z');
    const newer = new Date('2026-03-04T10:00:00.000Z');
    const archived = (at: Date, signedByName: string, capturedAt: Date) =>
      prisma.proofOfDelivery.create({
        data: {
          ...proofRow(id, 'DELIVERY', capturedAt),
          signedByName,
          supersededAt: at,
          supersededReason: 'Earlier correction',
        },
      });
    await archived(newer, 'Second', new Date('2026-03-04T09:00:00.000Z'));
    await archived(older, 'First', new Date('2026-03-03T09:00:00.000Z'));
    const doc = await signedDocument(id, 'PICKUP', 'Shipper');
    await prisma.orderDocumentSignature.createMany({
      data: [
        { ...signatureRow('DELIVERY', 'First'), documentId: doc.id, supersededAt: older },
        { ...signatureRow('DELIVERY', 'Second'), documentId: doc.id, supersededAt: newer },
      ],
    });

    await move(id, 'DELIVERED', { useEarlierProofs: true });

    const after = await load(id);
    const current = after.proofs.filter((p) => p.leg === 'DELIVERY' && !p.supersededAt);
    expect(current.map((p) => p.signedByName)).toEqual(['Second']);
    expect(after.deliveredAt).toEqual(new Date('2026-03-04T09:00:00.000Z'));
    const signatures = await prisma.orderDocumentSignature.findMany({
      where: { documentId: doc.id, leg: 'DELIVERY', supersededAt: null },
    });
    expect(signatures.map((s) => s.signerName)).toEqual(['Second']);
  });

  it('keeps a proof and a signature that are already current', async () => {
    const id = await placed('AT_DELIVERY');
    const archivedAt = new Date('2026-03-03T10:00:00.000Z');
    // Pickup already has a current proof; an older one must not push it out.
    await prisma.proofOfDelivery.create({
      data: { ...proofRow(id, 'PICKUP', ASSIGNED_AT), supersededAt: archivedAt, supersededReason: 'Old' },
    });
    // The paperwork at the drop was signed again after the correction.
    await prisma.proofOfDelivery.create({
      data: { ...proofRow(id, 'DELIVERY', DELIVERED_AT), supersededAt: archivedAt, supersededReason: 'Old' },
    });
    const doc = await signedDocument(id, 'DELIVERY', 'Signed again');
    await prisma.orderDocumentSignature.create({
      data: { ...signatureRow('DELIVERY', 'Before'), documentId: doc.id, supersededAt: archivedAt },
    });

    await move(id, 'DELIVERED', { useEarlierProofs: true });

    const after = await load(id);
    const pickup = after.proofs.filter((p) => p.leg === 'PICKUP' && !p.supersededAt);
    expect(pickup.map((p) => p.capturedAt)).toEqual([COLLECTED_AT]);
    expect(currentLegs(after.proofs)).toEqual(['DELIVERY', 'PICKUP']);
    const current = await prisma.orderDocumentSignature.findMany({
      where: { documentId: doc.id, supersededAt: null },
    });
    expect(current.map((s) => s.signerName)).toEqual(['Signed again']);
  });

  it('delivers without any proof when there is none to bring back', async () => {
    const id = await placed('ASSIGNED');
    await move(id, 'DELIVERED', { useEarlierProofs: true });
    const after = await load(id);
    expect(after.proofs).toEqual([]);
    expect(after.pickedUpAt).toEqual(after.deliveredAt);
    expect(after.deliveredAt).not.toBeNull();
  });
});

/* ================================================================ cancellation */

describe('a standing cancellation', () => {
  it('is closed out, signed and with the reason, when the order goes back to work', async () => {
    const id = await placed('CANCELLED');
    const note = await cancellationNote(id);

    await move(id, 'ASSIGNED');

    const after = await prisma.consignmentNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(after).toMatchObject({
      withdrawnByUserId: adminId,
      withdrawnByName: 'Test Admin',
      withdrawReason: REASON,
      retractedAt: null,
    });
    expect(after.withdrawnAt).not.toBeNull();
    // So it can be assigned like any other order again.
    await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: ref.driverBId })
      .expect(200);
  });

  it('still stands when the order is failed or cancelled, and no note is written', async () => {
    const id = await placed('ASSIGNED');
    await cancellationNote(id);
    await move(id, 'CANCELLED');
    await move(id, 'FAILED');

    const notes = await prisma.consignmentNote.findMany({ where: { consignmentId: id } });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.withdrawnAt).toBeNull();
  });
});

/* ============================================================ partial success */

describe('many orders at once', () => {
  it('reports what changed, what was already right and what failed, and why', async () => {
    const ok = await placed('AT_PICKUP');
    const already = await placed('ASSIGNED');
    const noDriver = await newOrder();

    const res = await send({
      consignmentIds: [ok, already, noDriver, 'gone', ok],
      status: 'ASSIGNED',
      reason: REASON,
    });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ASSIGNED');
    expect(res.body.updated).toEqual([ok]);
    expect(res.body.skipped).toEqual([already]);
    expect(res.body.failed).toHaveLength(2);
    expect(res.body.failed).toEqual(
      expect.arrayContaining([
        {
          id: noDriver,
          orderNo: await orderNoOf(noDriver),
          clientReference: await orderNoOf(noDriver),
          code: 'DRIVER_REQUIRED',
          message: 'Pick a driver for this order',
        },
        {
          id: 'gone',
          orderNo: null,
          clientReference: null,
          code: 'NOT_FOUND',
          message: 'Consignment not found',
        },
      ]),
    );
    // The repeated id counts once.
    expect(res.body.counts).toEqual({ requested: 4, updated: 1, skipped: 1, failed: 2 });
  });

  it('carries on past an unexpected error and still tells the drivers', async () => {
    const [a, b, c] = [await placed('ASSIGNED'), await placed('ASSIGNED'), await placed('ASSIGNED')];
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = vi.mocked(overrideStatusTx).getMockImplementation()!;
    vi.mocked(overrideStatusTx).mockImplementation((input) =>
      input.id === b ? Promise.reject(new Error('connection lost')) : real(input),
    );

    try {
      const res = await send({ consignmentIds: [a, b, c], status: 'UNASSIGNED', reason: REASON });
      expect(res.status).toBe(200);
      expect(res.body.updated.sort()).toEqual([a, c].sort());
      expect(res.body.failed).toEqual([
        {
          id: b,
          orderNo: await orderNoOf(b),
          clientReference: await orderNoOf(b),
          code: 'INTERNAL',
          message: 'Could not change this order',
        },
      ]);
      expect(logged).toHaveBeenCalled();
    } finally {
      vi.mocked(overrideStatusTx).mockImplementation(real);
      logged.mockRestore();
    }

    expect((await load(b)).status).toBe('ASSIGNED');
    expect((await pushesTo(1)).map((m) => m.title)).toEqual(['2 jobs removed from your run']);
  });
});

/* ===================================================================== pushes */

describe('what the phones are told', () => {
  it('one order changed: opens that order', async () => {
    const id = await placed('AT_DELIVERY');
    await move(id, 'PICKED_UP');
    expect(await pushes()).toEqual([
      {
        to: tokenOf(1),
        title: 'Job updated by dispatch',
        body: await orderNoOf(id),
        data: { kind: 'task-assigned', taskId: id },
      },
    ]);
  });

  it('many orders changed: one message', async () => {
    const ids = [await placed('ASSIGNED'), await placed('AT_PICKUP'), await placed('PICKED_UP')];
    await send({ consignmentIds: ids, status: 'DELIVERED', reason: REASON }).expect(200);
    expect(await pushes()).toEqual([
      {
        to: tokenOf(1),
        title: '3 jobs updated by dispatch',
        body: 'Open the app to see your run.',
        data: { kind: 'tasks-assigned' },
      },
    ]);
  });

  it('a driver who loses jobs and the one who gains them get one each', async () => {
    const ids = [await placed('AT_PICKUP'), await placed('AT_PICKUP')];
    await send({
      consignmentIds: ids,
      status: 'ASSIGNED',
      reason: REASON,
      driverId: ref.driverBId,
      driverForAll: true,
    }).expect(200);

    const lost = await pushesTo(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({
      title: '2 jobs removed from your run',
      data: { kind: 'task-removed', taskIds: [...ids].sort() },
    });
    const gained = await pushesTo(2);
    expect(gained).toHaveLength(1);
    expect(gained[0]).toMatchObject({ title: '2 new jobs assigned', data: { kind: 'tasks-assigned' } });
  });

  it('new and changed jobs together are one message with both counts', async () => {
    const own = [await placed('AT_PICKUP'), await placed('AT_PICKUP')];
    const none = await newOrder();
    await send({
      consignmentIds: [...own, none],
      status: 'ASSIGNED',
      reason: REASON,
      driverId: ref.driverId,
    }).expect(200);

    const sent = await pushes();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: tokenOf(1),
      title: '1 new job, 2 updated by dispatch',
      data: { kind: 'tasks-assigned' },
    });
  });

  it('closing an order off removes the job once, and restarting it is a new job', async () => {
    const id = await placed('AT_DELIVERY');
    await move(id, 'FAILED');
    expect(await pushes()).toMatchObject([
      { title: 'Job removed from your run', data: { kind: 'task-removed', taskIds: [id] } },
    ]);

    vi.mocked(sendPush).mockClear();
    await move(id, 'CANCELLED');
    expect(await pushes()).toEqual([]);

    await move(id, 'PICKED_UP');
    expect(await pushes()).toMatchObject([
      { title: 'New job assigned', data: { kind: 'task-assigned', taskId: id } },
    ]);
  });

  it('does not tell the old driver again when a failed order restarts with someone else', async () => {
    const id = await placed('FAILED');
    await move(id, 'ASSIGNED', { driverId: ref.driverBId, driverForAll: true });
    expect(await pushesTo(1)).toEqual([]);
    expect(await pushesTo(2)).toMatchObject([{ title: 'New job assigned' }]);
  });

  it('sends a new driver to what is left: the pickup, or the delivery once it was collected', async () => {
    const toTheOther = { driverId: ref.driverBId, driverForAll: true };
    const told = async (id: string, status: ConsignmentStatus) => {
      vi.mocked(sendPush).mockClear();
      await move(id, status, toTheOther);
      return (await pushesTo(2)).map((m) => m.body);
    };

    const early = await placed('AT_PICKUP');
    const failed = await placed('FAILED');
    const done = await placed('DELIVERED');

    expect(await told(early, 'AT_PICKUP')).toEqual([
      `${await orderNoOf(early)} is on your run. Open the app to see the pickup.`,
    ]);
    expect(await told(failed, 'PICKED_UP')).toEqual([
      `${await orderNoOf(failed)} is on your run. Open the app to see the delivery.`,
    ]);
    expect(await told(done, 'AT_DELIVERY')).toEqual([
      `${await orderNoOf(done)} is on your run. Open the app to see the delivery.`,
    ]);
  });

  it('says nothing when nothing changed, and nothing about new work already delivered', async () => {
    const id = await placed('ASSIGNED');
    await send({ consignmentIds: [id], status: 'ASSIGNED', reason: REASON }).expect(200);
    expect(await pushes()).toEqual([]);

    const none = await newOrder();
    await move(none, 'DELIVERED', { driverId: ref.driverId });
    expect((await pushes()).map((m) => m.title)).toEqual(['Job updated by dispatch']);
  });
});

/* ============================================================== planned routes */

describe('quoting', () => {
  // The words must fit an order no driver is on the way with, too.
  it.each(['FAILED', 'CANCELLED', 'DELIVERED'] as const)(
    'is locked on a %s order, for a reason that is true of it',
    async (status) => {
      const id = await placed(status);
      await expect(
        saveOrderQuote(id, {} as never, { id: adminId, email: TEST_ADMIN_EMAIL }),
      ).rejects.toMatchObject({
        status: 409,
        message: 'Quotes are locked — they can change only while the order is Unassigned or Assigned.',
      });
    },
  );
});

describe('the planned route', () => {
  const stopsOf = async (routeId: string) =>
    (await prisma.routeStop.findMany({ where: { routeId }, orderBy: { seq: 'asc' } })).map(
      (s) => s.consignmentId,
    );

  it('loses orders that were taken off the driver or closed off, and keeps the rest', async () => {
    const ids = await Promise.all(Array.from({ length: 5 }, () => placed('ASSIGNED')));
    const [back, failed, cancelled, swapped, delivered] = ids as [string, string, string, string, string];
    const route = await routeWith(ref.driverId, ids);

    await move(back, 'UNASSIGNED');
    await move(failed, 'FAILED');
    await move(cancelled, 'CANCELLED');
    await move(swapped, 'ASSIGNED', { driverId: ref.driverBId, driverForAll: true });
    await move(delivered, 'DELIVERED');

    expect(await stopsOf(route.id)).toEqual([delivered]);
  });

  it('closes by itself once its last open order is set to Delivered, without a word about it', async () => {
    const ids = [await placed('ASSIGNED'), await placed('PICKED_UP')];
    const route = await routeWith(ref.driverId, ids);
    const statusOf = async () =>
      (await prisma.route.findUniqueOrThrow({ where: { id: route.id } })).status;

    await move(ids[0]!, 'DELIVERED');
    expect(await statusOf()).toBe('ACTIVE');
    await move(ids[1]!, 'DELIVERED');

    expect(await statusOf()).toBe('COMPLETED');
    expect(await stopsOf(route.id)).toEqual(ids);
    // The route was not sent, so only the job he had begun was ever on his phone.
    expect(await pushes()).toMatchObject([
      { title: 'Job updated by dispatch', data: { taskId: ids[1] } },
    ]);
  });

  it('is not sent yet: closing its orders off tells the driver only about the one under way', async () => {
    const [waiting, started] = [await placed('ASSIGNED'), await placed('AT_PICKUP')];
    await routeWith(ref.driverId, [waiting, started]);

    await send({ consignmentIds: [waiting, started], status: 'CANCELLED', reason: REASON }).expect(200);

    expect(await pushes()).toMatchObject([
      { title: 'Job removed from your run', data: { kind: 'task-removed', taskIds: [started] } },
    ]);
  });
});

/* ============================================================== inside the lock */

describe('overrideStatusTx', () => {
  it('runs `within` on the locked order, before the change, in the same transaction', async () => {
    const id = await placed('ASSIGNED');
    const seen: string[] = [];

    const result = await overrideStatusTx(
      txInput(id, 'CANCELLED', {
        within: async (tx, order) => {
          seen.push(order.status);
          expect(order).toEqual({
            id,
            orderNo: await orderNoOf(id),
            clientReference: await orderNoOf(id),
            status: 'ASSIGNED',
            driverId: ref.driverId,
            pickedUpAt: null,
            deliveredAt: null,
            assignedAt: ASSIGNED_AT,
          });
          await tx.consignment.update({ where: { id }, data: { generalNote: 'from within' } });
        },
      }),
    );

    expect(seen).toEqual(['ASSIGNED']);
    expect(result).toMatchObject({
      before: { id, status: 'ASSIGNED' },
      after: { status: 'CANCELLED', driverId: ref.driverId },
      changed: true,
    });
    expect(await load(id)).toMatchObject({ status: 'CANCELLED', generalNote: 'from within' });
  });

  it('runs `within` even when the status is already right', async () => {
    const id = await placed('CANCELLED');
    const within = vi.fn(async () => {});
    const result = await overrideStatusTx(txInput(id, 'CANCELLED', { within }));
    expect(within).toHaveBeenCalledTimes(1);
    expect(result.changed).toBe(false);
    expect((await load(id)).trackingEvents).toEqual([]);
  });

  it('rolls everything back when `within` refuses', async () => {
    const id = await placed('ASSIGNED');
    const before = await load(id);
    const refusal = new AppError(409, 'NOPE', 'Not this one');

    await expect(
      overrideStatusTx(
        txInput(id, 'CANCELLED', {
          within: async (tx) => {
            await tx.consignment.update({ where: { id }, data: { generalNote: 'lost' } });
            throw refusal;
          },
        }),
      ),
    ).rejects.toBe(refusal);

    expect(await load(id)).toEqual(before);
  });

  it.each([
    ['a step by the old driver', 'PICKED_UP'],
    ['an unassign', 'ASSIGNED'],
  ] as const)('gives the order to its new driver, and refuses %s that was waiting', async (what, status) => {
    const id = await placed(status);
    const act = () =>
      what === 'an unassign'
        ? api.delete(`/api/consignments/${id}/assign`).set(auth())
        : api
            .patch(`/api/consignments/${id}/status`)
            .set(authHeader(driverToken))
            .send({ status: 'EN_ROUTE_TO_DELIVERY' });

    let waiting: Promise<{ status: number }> | undefined;
    await overrideStatusTx(
      txInput(id, status, {
        driverId: ref.driverBId,
        // Checked before the swap, and written after it: it is held at the row lock.
        within: async () => {
          waiting = act().then((res) => res);
          await expect
            .poll(
              async () =>
                (
                  await prisma.$queryRaw<unknown[]>`
                    SELECT 1 FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock'`
                ).length,
              { timeout: 10_000 },
            )
            .toBeGreaterThan(0);
        },
      }),
    );

    expect((await waiting!).status).toBe(409);
    const after = await load(id);
    expect(after).toMatchObject({ status, driverId: ref.driverBId });
    expect(after.trackingEvents.map((e) => e.toStatus)).toEqual([status]);
    expect(await pushesTo(1)).toEqual([]);
  });

  it('answers 404 for an order that does not exist', async () => {
    await expect(overrideStatusTx(txInput('gone', 'FAILED'))).rejects.toMatchObject({ status: 404 });
  });

  it('takes two corrections of one order one after the other', async () => {
    const id = await placed('AT_DELIVERY');
    await Promise.all([
      overrideStatusTx(txInput(id, 'ASSIGNED')),
      overrideStatusTx(txInput(id, 'DELIVERED')),
    ]);

    const after = await load(id);
    const [first, second] = after.trackingEvents;
    expect(first!.fromStatus).toBe('AT_DELIVERY');
    expect(second!.fromStatus).toBe(first!.toStatus);
    expect(after.status).toBe(second!.toStatus);
  });
});

/* ================================================================== who and what */

describe('the request', () => {
  it('is for operators and admins only', async () => {
    const id = await placed('ASSIGNED');
    const body = { consignmentIds: [id], status: 'DELIVERED', reason: REASON };

    expect((await api.post('/api/consignments/override-status').send(body)).status).toBe(401);
    expect((await send(body, driverToken)).status).toBe(403);
    expect((await load(id)).status).toBe('ASSIGNED');

    const operator = await ensureConsoleUser({ email: `op-override@${TEST_DOMAIN}`, name: 'Op' });
    const res = await send(body, operator.token);
    expect(res.status).toBe(200);
    expect((await load(id)).trackingEvents[0]!.actorEmail).toBe(operator.email);
  });

  it('refuses a body it cannot act on', async () => {
    const good = { consignmentIds: ['x'], status: 'FAILED', reason: REASON };
    const refused = async (change: object) => {
      const res = await send({ ...good, ...change });
      expect(res.status, JSON.stringify(change)).toBe(400);
    };

    await refused({ consignmentIds: [] });
    await refused({ consignmentIds: undefined });
    await refused({ status: 'LOST' });
    await refused({ status: undefined });
    await refused({ reason: undefined });
    await refused({ reason: '  no  ' });
    await refused({ reason: 'x'.repeat(501) });
    await refused({ driverForAll: true });
    await refused({ note: 'unknown key' });
  });

  it('takes 200 orders and not 201', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `gone-${i}`);
    const body = { status: 'FAILED', reason: REASON };

    expect((await send({ ...body, consignmentIds: ids })).status).toBe(400);

    const res = await send({ ...body, consignmentIds: ids.slice(0, 200) });
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ requested: 200, updated: 0, skipped: 0, failed: 200 });
  });

  it('leaves the ordinary status endpoint as strict as it was', async () => {
    const id = await placed('ASSIGNED');
    for (const status of ['DELIVERED', 'PICKED_UP', 'FAILED', 'CANCELLED']) {
      const res = await api.patch(`/api/consignments/${id}/status`).set(auth()).send({ status });
      expect(res.status, status).toBe(400);
    }
  });
});

/* ============================================================ what a driver sees */

describe('the driver opening a corrected order', () => {
  it('sees the order but no correction, no closed-off status and no invoice', async () => {
    const id = await newOrder();
    await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: ref.driverId })
      .expect(200);
    await move(id, 'CANCELLED');
    await move(id, 'EN_ROUTE_TO_PICKUP');
    // Written by the opt-in backfill, which is no override.
    await prisma.trackingEvent.create({
      data: { consignmentId: id, fromStatus: 'UNASSIGNED', toStatus: 'CANCELLED' },
    });

    const mine = await api.get(`/api/consignments/${id}`).set(authHeader(driverToken));
    expect(mine.status).toBe(200);
    expect(mine.body.status).toBe('EN_ROUTE_TO_PICKUP');
    expect(mine.body.timeline.map((e: { toStatus: string }) => e.toStatus).sort()).toEqual([
      'ASSIGNED',
      'UNASSIGNED',
    ]);
    expect(mine.body).not.toHaveProperty('invoiceNumber');
    expect(mine.body).not.toHaveProperty('generalNote');
    expect(JSON.stringify(mine.body)).not.toContain(REASON);

    const office = await api.get(`/api/consignments/${id}`).set(auth());
    expect(office.body.timeline).toHaveLength(5);
    expect(office.body).toHaveProperty('invoiceNumber');
  });

  it('hides the same things in the answer to his own status step', async () => {
    const id = await placed('AT_PICKUP');
    await move(id, 'PICKED_UP');
    const res = await api
      .patch(`/api/consignments/${id}/status`)
      .set(authHeader(driverToken))
      .send({ status: 'EN_ROUTE_TO_DELIVERY' });
    expect(res.status).toBe(200);
    expect(res.body.timeline.map((e: { toStatus: string }) => e.toStatus)).toEqual([
      'EN_ROUTE_TO_DELIVERY',
    ]);
  });
});

describe('paperwork signed on a phone that was offline', () => {
  it('is taken from the driver who had the job, and from nobody else', async () => {
    const id = await newOrder();
    await api
      .post(`/api/consignments/${id}/assign`)
      .set(auth())
      .send({ driverId: ref.driverId })
      .expect(200);
    await signedDocument(id, 'PICKUP', 'Current');
    await move(id, 'UNASSIGNED');

    const sign = (as: string) =>
      api
        .post(`/api/consignments/${id}/documents/bill-of-lading/sign/delivery`)
        .set(authHeader(as))
        .attach('signature', PNG_1X1, 'sig.png');

    expect((await sign(driverBToken)).status).toBe(403);
    expect((await sign(driverToken)).status).toBeLessThan(300);
  });
});
