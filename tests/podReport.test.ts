import { inflateSync } from 'node:zlib';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  TEST_DOMAIN,
  api,
  authHeader,
  ensureConsoleUser,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { buildConsignment } from './helpers/factory.js';
import { JPEG_1X1, PNG_1X1, WEBP_HEADER } from './helpers/files.js';
import { POD_BUCKET, supabase } from '../src/config/supabase.js';
import { fmtDateTime } from '../src/modules/documents/documents.brand.js';

/**
 * The POD report: the one document gated on the lifecycle, and the one that
 * reads data captured by the phone rather than typed by a dispatcher.
 *
 * Self-cleaning on purpose — it deletes only the orders it created and the
 * storage objects it wrote. It must never call `cleanConsignments()`, which
 * truncates every operational table including the proofs this suite is about.
 */

let ref: Reference;
let admin: string;
let operator: string;
let driverToken: string;
/** The operator dispatch acts as in the "no proof" cases. */
let operatorId: string;
const OPERATOR_EMAIL = `ops-podrep@${TEST_DOMAIN}`;
const createdIds: string[] = [];
/** Only true if this suite wrote the row, so teardown never removes live state. */
let positionWasOurs = false;

beforeAll(async () => {
  ref = await seedReference();
  admin = await getToken();
  operator = (
    await ensureConsoleUser({ email: OPERATOR_EMAIL, name: 'Ops PODREP', role: 'operator' })
  ).token;
  operatorId = (await prisma.user.findUniqueOrThrow({ where: { email: OPERATOR_EMAIL } })).id;
  driverToken = await getDriverToken(ref.driverId);
});

afterAll(async () => {
  // Only what this suite made — no truncation, so it is safe against a shared db.
  if (createdIds.length) {
    // The paths are read back, not guessed: every attempt gets its own file name.
    const proofs = await prisma.proofOfDelivery.findMany({
      where: { consignmentId: { in: createdIds } },
      select: { photoPath: true, signaturePath: true },
    });
    const paths = proofs.flatMap((p) => [p.photoPath, p.signaturePath]);
    // Storage is not transactional, so objects have to be swept explicitly.
    if (paths.length) await supabase.storage.from(POD_BUCKET).remove(paths);
    await prisma.consignment.deleteMany({ where: { id: { in: createdIds } } });
  }

  if (positionWasOurs) {
    await prisma.driverPosition.deleteMany({ where: { driverId: ref.driverId } });
  }
});

const asAdmin = () => authHeader(admin);
const asOperator = () => authHeader(operator);
const asDriver = () => authHeader(driverToken);

/** See documents.test.ts — pdfkit leaves the page tree uncompressed. */
function pageCount(body: Buffer): number {
  const m = /\/Count (\d+)/.exec(body.toString('latin1'));
  return m ? Number(m[1]) : 0;
}

function isPdf(body: Buffer): boolean {
  return body.subarray(0, 5).toString('ascii') === '%PDF-';
}

/**
 * Everything the PDF prints, one entry per line of type. pdfkit compresses each
 * page's drawing commands and writes the words as hex between kerning numbers.
 */
function printed(body: Buffer): string[] {
  const lines: string[] = [];
  const raw = body.toString('latin1');
  for (const m of raw.matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
    let content: string;
    try {
      content = inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1');
    } catch {
      continue; // a picture, not a page
    }
    for (const run of content.matchAll(/\[([^\]]*)\] TJ/g)) {
      const hex = [...run[1]!.matchAll(/<([0-9a-f]*)>/g)].map((h) => h[1]).join('');
      lines.push(Buffer.from(hex, 'hex').toString('latin1'));
    }
  }
  return lines;
}

/** The value printed right after a label. */
function valueOf(lines: string[], label: string): string | undefined {
  const i = lines.indexOf(label);
  return i === -1 ? undefined : lines[i + 1];
}

const NO_PROOF = 'Marked delivered by dispatch, no proof';

async function report(id: string): Promise<{ pages: number; lines: string[] }> {
  const res = await api
    .get(`/api/consignments/${id}/pod-report.pdf`)
    .set(asOperator())
    .responseType('blob');
  if (res.status !== 200) throw new Error(`report failed: ${res.status} ${String(res.body)}`);
  return { pages: pageCount(res.body as Buffer), lines: printed(res.body as Buffer) };
}

/** The rows an operator's change to Delivered leaves behind, without a proof. */
async function markDelivered(
  id: string,
  opts: { reason?: string; at?: Date; actorUserId?: string; actorEmail?: string } = {},
): Promise<Date> {
  const at = opts.at ?? new Date();
  await prisma.consignment.update({
    where: { id },
    data: { status: 'DELIVERED', driverId: ref.driverId, pickedUpAt: at, deliveredAt: at },
  });
  await prisma.trackingEvent.create({
    data: {
      consignmentId: id,
      fromStatus: 'ASSIGNED',
      toStatus: 'DELIVERED',
      driverId: ref.driverId,
      actorUserId: opts.actorUserId ?? operatorId,
      actorEmail: opts.actorEmail ?? OPERATOR_EMAIL,
      note: opts.reason ?? 'Phone was dead, receiver confirmed by phone',
      isOverride: true,
      recordedAt: at,
    },
  });
  return at;
}

/** What a correction does to a proof: it stays on file, but it is no longer current. */
async function archiveProof(id: string, leg: 'PICKUP' | 'DELIVERY'): Promise<void> {
  await prisma.proofOfDelivery.updateMany({
    where: { consignmentId: id, leg, supersededAt: null },
    data: { supersededAt: new Date(), supersededReason: 'Wrong door' },
  });
}

async function newOrder(): Promise<string> {
  const created = await api
    .post('/api/consignments')
    .set(asAdmin())
    .send(buildConsignment(ref.clientId));
  if (created.status !== 201) {
    throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const id = created.body.id as string;
  createdIds.push(id);
  return id;
}

/** The whole happy path: assign, walk the manual steps, prove both legs. */
async function deliveredOrder(photo: Buffer = PNG_1X1, ext = 'png'): Promise<string> {
  const id = await newOrder();

  await api.post(`/api/consignments/${id}/assign`).set(asAdmin()).send({ driverId: ref.driverId });
  await api.patch(`/api/consignments/${id}/status`).set(asAdmin()).send({ status: 'EN_ROUTE_TO_PICKUP' });
  await api.patch(`/api/consignments/${id}/status`).set(asAdmin()).send({ status: 'AT_PICKUP' });

  const pickup = await api
    .post(`/api/consignments/${id}/pod/pickup`)
    .set(asAdmin())
    .field('signedByName', 'Warehouse Supervisor')
    .field('itemCount', '3')
    .attach('photo', photo, `photo.${ext}`)
    .attach('signature', PNG_1X1, 'signature.png');
  if (pickup.status !== 201) {
    throw new Error(`pickup pod failed: ${pickup.status} ${JSON.stringify(pickup.body)}`);
  }

  await api.patch(`/api/consignments/${id}/status`).set(asAdmin()).send({ status: 'EN_ROUTE_TO_DELIVERY' });
  await api.patch(`/api/consignments/${id}/status`).set(asAdmin()).send({ status: 'AT_DELIVERY' });

  const delivery = await api
    .post(`/api/consignments/${id}/pod/delivery`)
    .set(asAdmin())
    .field('signedByName', 'Kelly Bradley')
    .field('itemCount', '3')
    .attach('photo', photo, `photo.${ext}`)
    .attach('signature', JPEG_1X1, 'signature.jpg');
  if (delivery.status !== 201) {
    throw new Error(`delivery pod failed: ${delivery.status} ${JSON.stringify(delivery.body)}`);
  }

  return id;
}

describe('printing the POD report', () => {
  it('returns the report sheet plus a page of photographs', async () => {
    const id = await deliveredOrder();

    const res = await api
      .get(`/api/consignments/${id}/pod-report.pdf`)
      .set(asOperator())
      .responseType('blob');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain('-pod-report.pdf');
    expect(isPdf(res.body as Buffer)).toBe(true);
    // One report sheet; both proofs' photos fit on a single picture page.
    expect(pageCount(res.body as Buffer)).toBe(2);
  });

  it('is never cached — a reprint must show the latest proof', async () => {
    const id = await deliveredOrder();

    const res = await api.get(`/api/consignments/${id}/pod-report.pdf`).set(asOperator());

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('still renders when a photo is a format pdfkit cannot embed', async () => {
    // WebP passes the POD sniffer and cannot be drawn. The report must print a
    // labelled gap, not fail — this is the one case that would 500 in the field.
    const id = await deliveredOrder(WEBP_HEADER, 'webp');

    const res = await api
      .get(`/api/consignments/${id}/pod-report.pdf`)
      .set(asOperator())
      .responseType('blob');

    expect(res.status).toBe(200);
    expect(isPdf(res.body as Buffer)).toBe(true);
    // The picture page is still there, with a framed gap per stop: a photo WAS
    // taken, and silently dropping the block would shorten the evidence.
    expect(pageCount(res.body as Buffer)).toBe(2);
  });
});

describe('an order delivered with both proofs prints as before', () => {
  it('has one block per stop and no word about dispatch', async () => {
    const id = await deliveredOrder();

    const { lines } = await report(id);

    expect(lines).toContain('Warehouse Supervisor');
    expect(lines).toContain('Kelly Bradley');
    expect(lines.filter((l) => l === 'Consignment Number:')).toHaveLength(2);
    expect(lines).not.toContain(NO_PROOF);
    // Pickup first, then delivery.
    expect(lines.indexOf('Warehouse Supervisor')).toBeLessThan(lines.indexOf('Kelly Bradley'));
    expect(valueOf(lines, 'Delivery Waiting Time:')).toBe('0 min');
  });

  it('keeps pickup first when the delivery proof is the older one', async () => {
    // Restarted, collected again, then marked Delivered with the earlier
    // delivery proof brought back: that proof is older than the new pickup.
    const id = await deliveredOrder();
    await prisma.proofOfDelivery.updateMany({
      where: { consignmentId: id, leg: 'DELIVERY' },
      data: { capturedAt: new Date(Date.now() - 60 * 60_000) },
    });

    const { lines } = await report(id);

    expect(lines.indexOf('Warehouse Supervisor')).toBeLessThan(lines.indexOf('Kelly Bradley'));
  });
});

// Problem 1, "POD report": without proof it prints "Marked delivered by dispatch,
// no proof", with name, time and reason.
describe('an order dispatch marked Delivered, with no delivery proof', () => {
  it('says so, with who, when and why, and still names the order and receiver', async () => {
    const id = await newOrder();
    const at = await markDelivered(id, { at: new Date(Date.now() - 3 * 60 * 60_000) });
    const order = await prisma.consignment.findUniqueOrThrow({ where: { id } });

    const { pages, lines } = await report(id);

    expect(lines).toContain(NO_PROOF);
    expect(valueOf(lines, 'Marked By:')).toBe('Ops PODREP');
    expect(valueOf(lines, 'Marked Time:')).toBe(fmtDateTime(at));
    expect(valueOf(lines, 'Reason:')).toBe('Phone was dead, receiver confirmed by phone');
    expect(valueOf(lines, 'Consignment Number:')).toBe(order.orderNo);
    expect(valueOf(lines, 'To:')).toBe(order.receiverName.toUpperCase());
    // Nothing was measured, so nothing is claimed.
    expect(valueOf(lines, 'Total Waiting Time:')).toBe('Not recorded');
    // No photographs, so no picture page.
    expect(pages).toBe(1);
  });

  it('prints the pickup proof beside it when the parcel was collected with one', async () => {
    const id = await deliveredOrder();
    await archiveProof(id, 'DELIVERY');
    await markDelivered(id);

    const { pages, lines } = await report(id);

    expect(lines).toContain('Warehouse Supervisor');
    expect(lines).toContain(NO_PROOF);
    expect(lines).not.toContain('Kelly Bradley');
    expect(valueOf(lines, 'Delivery Waiting Time:')).toBe('Not recorded');
    expect(pages).toBe(2);
  });

  it('uses the last time it was marked, not the first', async () => {
    const id = await newOrder();
    await markDelivered(id, { reason: 'First try', at: new Date(Date.now() - 60 * 60_000) });
    await markDelivered(id, { reason: 'Second try' });

    const { lines } = await report(id);

    expect(valueOf(lines, 'Reason:')).toBe('Second try');
  });

  it('is not confused by a later change of driver on the delivered order', async () => {
    const id = await newOrder();
    await markDelivered(id, { at: new Date(Date.now() - 60_000) });
    await prisma.trackingEvent.create({
      data: {
        consignmentId: id,
        fromStatus: 'DELIVERED',
        toStatus: 'DELIVERED',
        driverId: ref.driverBId,
        actorUserId: operatorId,
        actorEmail: OPERATOR_EMAIL,
        note: 'Wrong driver on the job',
        isOverride: true,
      },
    });

    const { lines } = await report(id);

    expect(valueOf(lines, 'Reason:')).toBe('Phone was dead, receiver confirmed by phone');
  });

  it('falls back to the email when the account is gone', async () => {
    const id = await newOrder();
    await markDelivered(id, {
      actorUserId: '00000000-0000-4000-8000-000000000000',
      actorEmail: 'gone@innovoxpress.com',
    });

    const { lines } = await report(id);

    expect(valueOf(lines, 'Marked By:')).toBe('gone@innovoxpress.com');
  });

  it('still prints when nothing recorded who marked it', async () => {
    const id = await newOrder();
    const at = new Date();
    await prisma.consignment.update({
      where: { id },
      data: { status: 'DELIVERED', driverId: ref.driverId, deliveredAt: at },
    });

    const { pages, lines } = await report(id);

    expect(lines).toContain(NO_PROOF);
    expect(valueOf(lines, 'Marked Time:')).toBe(fmtDateTime(at));
    expect(pages).toBe(1);
  });

  it('keeps the longest reason on the sheet', async () => {
    const id = await deliveredOrder();
    await archiveProof(id, 'DELIVERY');
    // 500 wide characters with line breaks in them: the worst the form allows.
    await markDelivered(id, { reason: 'WRONG ADDRESS\n\n\n'.repeat(40).slice(0, 500) });

    const { pages, lines } = await report(id);

    expect(pages).toBe(2);
    expect(lines).toContain('Summary');
  });

  it('works end to end from the operator\'s change of status', async () => {
    const id = await newOrder();
    const changed = await api
      .post('/api/consignments/override-status')
      .set(asOperator())
      .send({
        consignmentIds: [id],
        status: 'DELIVERED',
        reason: 'Receiver confirmed by phone',
        driverId: ref.driverId,
      });
    expect(changed.status).toBe(200);
    expect(changed.body.updated).toEqual([id]);

    const { lines } = await report(id);

    expect(lines).toContain(NO_PROOF);
    expect(valueOf(lines, 'Marked By:')).toBe('Ops PODREP');
    expect(valueOf(lines, 'Reason:')).toBe('Receiver confirmed by phone');
  });
});

// Problem 1: "Phones, docket, POD report, waiting time and batch counts read
// current proofs only."
describe('a proof a correction replaced', () => {
  /** Delivered, moved back, and delivered again to somebody else. */
  async function deliveredAgain(): Promise<string> {
    const id = await deliveredOrder();
    const old = await prisma.proofOfDelivery.findFirstOrThrow({
      where: { consignmentId: id, leg: 'DELIVERY' },
    });
    await archiveProof(id, 'DELIVERY');
    await prisma.proofOfDelivery.create({
      data: {
        consignmentId: id,
        leg: 'DELIVERY',
        photoPath: old.photoPath,
        photoMime: old.photoMime,
        photoBytes: old.photoBytes,
        signaturePath: old.signaturePath,
        signatureMime: old.signatureMime,
        signatureBytes: old.signatureBytes,
        signedByName: 'Right Person',
      },
    });
    return id;
  }

  it('is left out of the POD report', async () => {
    const { pages, lines } = await report(await deliveredAgain());

    expect(lines).toContain('Right Person');
    expect(lines).not.toContain('Kelly Bradley');
    expect(lines).not.toContain(NO_PROOF);
    expect(lines.filter((l) => l === 'Consignment Number:')).toHaveLength(2);
    expect(pages).toBe(2);
  });

  it('is left out of the docket', async () => {
    const id = await deliveredAgain();

    const res = await api
      .get(`/api/consignments/${id}/docket.pdf`)
      .set(asOperator())
      .responseType('blob');

    expect(res.status).toBe(200);
    const text = printed(res.body as Buffer).join('\n');
    expect(text).toContain('Right Person');
    expect(text).not.toContain('Kelly Bradley');
  });
});

// Problem 1, "Waiting charge": runs from the last arrival before that stop's proof.
describe('the waiting time on the report', () => {
  /** Rewrites the audit trail to an exact timetable, in minutes before the delivery proof. */
  async function withTrail(trail: Array<[string, number]>): Promise<string> {
    const id = await deliveredOrder();
    const proof = await prisma.proofOfDelivery.findFirstOrThrow({
      where: { consignmentId: id, leg: 'DELIVERY' },
    });
    await prisma.trackingEvent.deleteMany({ where: { consignmentId: id } });
    await prisma.trackingEvent.createMany({
      data: trail.map(([toStatus, minutesBefore]) => ({
        consignmentId: id,
        toStatus: toStatus as 'AT_DELIVERY',
        recordedAt: new Date(proof.capturedAt.getTime() - minutesBefore * 60_000),
      })),
    });
    return id;
  }

  it('counts from the last arrival before the proof', async () => {
    const id = await withTrail([
      ['AT_DELIVERY', 90],
      ['EN_ROUTE_TO_DELIVERY', 60],
      ['AT_DELIVERY', 25],
      ['DELIVERED', 0],
      ['AT_DELIVERY', -30],
    ]);

    const { lines } = await report(id);

    expect(valueOf(lines, 'Delivery Waiting Time:')).toBe('25 min');
  });

  it('claims no wait for a proof that came late: its time is when dispatch ended the stop', async () => {
    const id = await withTrail([
      ['AT_DELIVERY', 5 * 60],
      ['DELIVERED', 0],
    ]);
    await prisma.proofOfDelivery.updateMany({
      where: { consignmentId: id, leg: 'DELIVERY' },
      data: { lateAs: 'COUNTED' },
    });

    const { lines } = await report(id);

    expect(valueOf(lines, 'Delivery Waiting Time:')).toBe('Not recorded');
  });

  it('forgets an arrival from before the order was moved back', async () => {
    const id = await withTrail([
      ['AT_DELIVERY', 24 * 60],
      ['ASSIGNED', 23 * 60],
      ['DELIVERED', 0],
    ]);

    const { lines } = await report(id);

    expect(valueOf(lines, 'Delivery Waiting Time:')).toBe('Not recorded');
  });
});

describe('the report is gated on the lifecycle', () => {
  it('refuses an order that has not been delivered', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(asAdmin()).send({ driverId: ref.driverId });

    const res = await api.get(`/api/consignments/${id}/pod-report.pdf`).set(asOperator());

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/delivered/i);
  });

  it('refuses an order that is still in motion', async () => {
    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(asAdmin()).send({ driverId: ref.driverId });
    await api.patch(`/api/consignments/${id}/status`).set(asAdmin()).send({ status: 'EN_ROUTE_TO_PICKUP' });

    const res = await api.get(`/api/consignments/${id}/pod-report.pdf`).set(asOperator());

    expect(res.status).toBe(409);
  });

  it.each(['FAILED', 'CANCELLED'] as const)('refuses a %s order, even with proofs on it', async (status) => {
    const id = await deliveredOrder();
    await prisma.consignment.update({ where: { id }, data: { status } });

    const res = await api.get(`/api/consignments/${id}/pod-report.pdf`).set(asOperator());

    expect(res.status).toBe(409);
  });
});

describe('who may print the POD report', () => {
  it('is operator+ — a driver cannot pull the paperwork', async () => {
    const id = await deliveredOrder();

    const res = await api.get(`/api/consignments/${id}/pod-report.pdf`).set(asDriver());

    expect(res.status).toBe(403);
  });

  it('requires a token', async () => {
    const id = await deliveredOrder();

    const res = await api.get(`/api/consignments/${id}/pod-report.pdf`);

    expect(res.status).toBe(401);
  });

  it('is 404 for an order that does not exist', async () => {
    const res = await api
      .get('/api/consignments/ckzzzzzzzzzzzzzzzzzzzzzzz/pod-report.pdf')
      .set(asOperator());

    expect(res.status).toBe(404);
  });
});

describe('the coordinate snapshot', () => {
  it('copies the driver live position onto the proof at capture', async () => {
    // The phone sends no coordinate; the capture transaction reads the position
    // the driver has been reporting anyway. Seed one so there is something to read.
    const fixAt = new Date(Date.now() - 4 * 60_000);
    await prisma.driverPosition.upsert({
      where: { driverId: ref.driverId },
      create: { driverId: ref.driverId, lat: 43.653264, lng: -79.382894, accuracyM: 12, recordedAt: fixAt },
      update: { lat: 43.653264, lng: -79.382894, accuracyM: 12, recordedAt: fixAt },
    });
    positionWasOurs = true;

    const id = await deliveredOrder();

    const proofs = await prisma.proofOfDelivery.findMany({
      where: { consignmentId: id },
      orderBy: { capturedAt: 'asc' },
    });

    expect(proofs).toHaveLength(2);
    for (const p of proofs) {
      expect(p.podLat).toBeCloseTo(43.653264, 5);
      expect(p.podLng).toBeCloseTo(-79.382894, 5);
      expect(p.podAccuracyM).toBe(12);
      // The device's fix time, not the moment of capture — they differ by design.
      expect(p.podFixAt?.getTime()).toBe(fixAt.getTime());
      expect(p.podFixAt!.getTime()).toBeLessThan(p.capturedAt.getTime());
    }
  });

  it('still captures a proof when the driver has never reported a position', async () => {
    await prisma.driverPosition.deleteMany({ where: { driverId: ref.driverBId } });

    const id = await newOrder();
    await api.post(`/api/consignments/${id}/assign`).set(asAdmin()).send({ driverId: ref.driverBId });
    await api.patch(`/api/consignments/${id}/status`).set(asAdmin()).send({ status: 'EN_ROUTE_TO_PICKUP' });
    await api.patch(`/api/consignments/${id}/status`).set(asAdmin()).send({ status: 'AT_PICKUP' });

    const res = await api
      .post(`/api/consignments/${id}/pod/pickup`)
      .set(asAdmin())
      .attach('photo', PNG_1X1, 'photo.png')
      .attach('signature', PNG_1X1, 'signature.png');

    expect(res.status).toBe(201);

    const proof = await prisma.proofOfDelivery.findFirst({ where: { consignmentId: id } });
    expect(proof).not.toBeNull();
    expect(proof!.podLat).toBeNull();
    expect(proof!.podFixAt).toBeNull();
  });
});
