import { Prisma, type ConsignmentStatus, type PodLeg } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import type { ArrivalFix } from '../../utils/geo.js';
import { AppError } from '../../utils/httpError.js';
import { changeStatusManyTx, lockOrdersTx } from '../consignments/consignments.repository.js';
import { LEG_RULES, type StopFacts } from './pod.rules.js';

/** All Prisma access for proof of delivery. */

/**
 * What the rules ask about one stop of each of these orders, in a few queries however
 * many they are. An order that does not exist is missing from the answer.
 *
 * The proofs are read last and in one go. If a first copy of this very send lands in
 * between, it is then seen with its key and recognised, not refused as somebody
 * else's proof.
 */
export async function loadBatchFacts(
  ids: readonly string[],
  leg: PodLeg,
  keyOf: (id: string) => string | undefined,
  db: Prisma.TransactionClient = prisma,
): Promise<Map<string, StopFacts>> {
  const orders = await db.consignment.findMany({
    where: { id: { in: [...ids] } },
    select: {
      id: true,
      orderNo: true,
      clientReference: true,
      status: true,
      driverId: true,
      createdAt: true,
      pickedUpAt: true,
      deliveredAt: true,
      formerScanCodes: true,
      items: { select: { barcode: true, qty: true } },
      trackingEvents: {
        select: {
          fromStatus: true,
          toStatus: true,
          recordedAt: true,
          driverId: true,
          isOverride: true,
        },
      },
    },
  });
  const facts = new Map<string, StopFacts>(
    orders.map(({ trackingEvents: events, ...order }) => [
      order.id,
      { order, events, proved: false, stored: null },
    ]),
  );

  const proofs = await db.proofOfDelivery.findMany({
    where: { consignmentId: { in: [...facts.keys()] }, leg },
    select: { consignmentId: true, supersededAt: true, idempotencyKey: true, lateAs: true },
  });
  for (const proof of proofs) {
    const stop = facts.get(proof.consignmentId)!;
    if (proof.supersededAt === null) stop.proved = true;
    // One in the history counts too: a phone repeating itself is told "received" either way.
    if (proof.idempotencyKey !== null && proof.idempotencyKey === keyOf(proof.consignmentId)) {
      stop.stored = proof.lateAs === 'HISTORY' ? 'HISTORY' : 'COUNTED';
    }
  }
  return facts;
}

export function consignmentExists(id: string) {
  return prisma.consignment.findUnique({ where: { id }, select: { id: true } });
}

/** The CURRENT proof for a leg. One a correction replaced is history, not the proof. */
export function findProof(consignmentId: string, leg: PodLeg) {
  return prisma.proofOfDelivery.findFirst({
    where: { consignmentId, leg, supersededAt: null },
  });
}

/** Whose proofs could point at a stored file: one order's, or all those of one batch. */
export type FileOwner = { consignmentId: string } | { batchId: string };

/** Which of these object paths some proof of theirs points at, history included. */
export async function findUsedPaths(owner: FileOwner, paths: string[]): Promise<Set<string>> {
  const rows = await prisma.proofOfDelivery.findMany({
    where: {
      ...owner,
      OR: [{ photoPath: { in: paths } }, { signaturePath: { in: paths } }],
    },
    select: { photoPath: true, signaturePath: true },
  });
  return new Set(rows.flatMap((r) => [r.photoPath, r.signaturePath]));
}

export function findDriverName(driverId: string) {
  return prisma.driver.findUnique({ where: { id: driverId }, select: { name: true } });
}

/** The current proofs, one per leg at most. */
export function listProofs(consignmentId: string) {
  return prisma.proofOfDelivery.findMany({
    where: { consignmentId, supersededAt: null },
    include: { capturedByDriver: { select: { id: true, name: true } } },
    orderBy: { leg: 'asc' },
  });
}

/** The proofs a correction replaced, or that came after one. Newest first. */
export function listEarlierProofs(consignmentId: string) {
  return prisma.proofOfDelivery.findMany({
    where: { consignmentId, supersededAt: { not: null } },
    include: { capturedByDriver: { select: { id: true, name: true } } },
    orderBy: [{ supersededAt: 'desc' }, { capturedAt: 'desc' }],
  });
}

/** How many current proofs share each batch id — one signature covering N orders. */
export async function countProofsByBatch(batchIds: string[]): Promise<Map<string, number>> {
  if (!batchIds.length) return new Map();
  const rows = await prisma.proofOfDelivery.groupBy({
    by: ['batchId'],
    where: { batchId: { in: batchIds }, supersededAt: null },
    _count: { _all: true },
  });
  const sizes = new Map<string, number>();
  for (const r of rows) if (r.batchId) sizes.set(r.batchId, r._count._all);
  return sizes;
}

export interface StoredFile {
  path: string;
  mime: string;
  bytes: number;
}

/** What every proof row carries, whichever way it is filed. */
export interface ProofInput {
  consignmentId: string;
  leg: PodLeg;
  photo: StoredFile;
  signature: StoredFile;
  /** Who captured it. */
  driverId: string;
  /** Where the phone was at the handover, when it says so. Otherwise it is where the driver is now. */
  fix?: ArrivalFix | null;
  /** For a proof sent late without a `fix`: a live position from after this is from somewhere else. */
  liveFixUntil?: Date;
  actorId: string;
  /** The person who signed for the handover. See the schema comment. */
  signedByName?: string;
  /** Pieces the driver counted, matching the order or not. See the schema comment. */
  itemCount?: number;
  idempotencyKey?: string;
  /** The barcode read at the handover, and how ('SCANNED' / 'KEYED'). */
  scanCode?: string | null;
  scanMethod?: string | null;
  /** Shared by every proof one batch pickup wrote. */
  batchId?: string | null;
}

/** Signatures of this visit that dispatch had archived: they count again with the proof. */
interface WithPaperwork {
  signatureIds: string[];
}

export interface CaptureInput extends ProofInput, WithPaperwork {
  from: ConsignmentStatus;
  to: ConsignmentStatus;
  stamp: 'pickedUpAt' | 'deliveredAt';
  actorEmail: string;
  note: string;
  /** When it happened, for a proof the phone sends late. Otherwise now. */
  at?: Date;
  /**
   * Set when a driver sends it: the order must still be theirs. Dispatch can give
   * a job to someone else without moving its status, which the status check alone
   * would not notice.
   */
  heldBy?: string;
}

/** The order as it was when the late proof was judged; it must still be so. */
export interface SeenOrder {
  status: ConsignmentStatus;
  driverId: string | null;
}

/** Thrown inside a transaction to roll it back; never leaves this file. */
class OrderMoved extends Error {}

/**
 * Something else wrote first. P2002: one current proof per leg, or one row per key.
 * P2034: a write conflict, which the database itself says to try again.
 */
function isConflict(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && (e.code === 'P2002' || e.code === 'P2034')
  );
}

/**
 * Run one proof write. False = nothing was written, because something else got
 * there first: dispatch moved the order, or another copy of the same proof landed.
 * The caller reads again and decides again. A real failure still throws.
 *
 * The timeout is explicit because Prisma's 5s default is tight once the database
 * is a region away.
 */
async function writeProof(
  work: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<boolean> {
  try {
    await prisma.$transaction(work, { timeout: 15_000 });
    return true;
  } catch (e) {
    if (e instanceof OrderMoved || isConflict(e)) return false;
    throw e;
  }
}

/** Where a proof belongs among the others of its stop. Nothing set = an ordinary one, now. */
interface Filing {
  capturedAt?: Date;
  supersededAt?: Date;
  supersededReason?: string;
  lateAs?: 'COUNTED' | 'HISTORY';
  lateTimeKnown?: boolean;
}

/**
 * Store proofs, each with where it was taken: where the phone says it was, else where
 * the driver is, copied while it still means something. The live `driver_positions` row
 * is overwritten within seconds and no GPS history is kept, so a proof that does not keep
 * its own copy can never be placed on a map again.
 *
 * Tolerant of a missing position: a driver whose phone has never reported one still gets
 * to deliver. And none is better than one from hours later, for a proof sent late.
 */
async function insertProofs(
  tx: Prisma.TransactionClient,
  proofs: { input: ProofInput; filing: Filing }[],
) {
  const positions = await tx.driverPosition.findMany({
    where: { driverId: { in: [...new Set(proofs.map((p) => p.input.driverId))] } },
    select: { driverId: true, lat: true, lng: true, accuracyM: true, recordedAt: true },
  });
  const liveOf = new Map(positions.map((p) => [p.driverId, p]));
  const placeOf = ({ driverId, fix, liveFixUntil }: ProofInput) => {
    if (fix) return fix;
    const live = liveOf.get(driverId);
    return live && liveFixUntil && live.recordedAt > liveFixUntil ? undefined : live;
  };

  await tx.proofOfDelivery.createMany({
    data: proofs.map(({ input, filing }) => {
      const fix = placeOf(input);
      return {
        consignmentId: input.consignmentId,
        leg: input.leg,
        photoPath: input.photo.path,
        photoMime: input.photo.mime,
        photoBytes: input.photo.bytes,
        signaturePath: input.signature.path,
        signatureMime: input.signature.mime,
        signatureBytes: input.signature.bytes,
        signedByName: input.signedByName ?? null,
        itemCount: input.itemCount ?? null,
        capturedByDriverId: input.driverId,
        capturedByUserId: input.actorId,
        podLat: fix?.lat ?? null,
        podLng: fix?.lng ?? null,
        podAccuracyM: fix?.accuracyM ?? null,
        podFixAt: fix?.recordedAt ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        scanCode: input.scanCode ?? null,
        scanMethod: input.scanMethod ?? null,
        batchId: input.batchId ?? null,
        ...filing,
      };
    }),
  });
}

/** A document signed again meanwhile makes this a P2002, and the caller decides again. */
async function bringBackSignatures(tx: Prisma.TransactionClient, ids: string[]) {
  if (ids.length === 0) return;
  await tx.orderDocumentSignature.updateMany({
    where: { id: { in: ids } },
    data: { supersededAt: null },
  });
}

/** A proof that is kept as history, and how much of the paperwork goes with it. */
interface LateProof {
  consignmentId: string;
  leg: PodLeg;
  driverId: string;
  /** The driver has the order still, so their current signatures belong to this visit. */
  archiveCurrent: boolean;
}

/**
 * The paperwork each of these drivers signed at the same visit gets the SAME
 * timestamp as the late proof, as every archived stop has it: "Use the earlier
 * proof" brings back what shares it. That is what was archived before the proof got
 * here, on its way in or by dispatch moving the order, and so belongs to no other
 * proof. For a driver who still holds the order it is their current signatures too:
 * left current, they would stand for a visit that no longer counts. Unless the stop
 * has a current proof: then they are that proof's.
 */
async function archivePaperwork(tx: Prisma.TransactionClient, late: LateProof[], at: Date) {
  if (late.length === 0) return;
  const lateOf = new Map(late.map((l) => [l.consignmentId, l]));
  const consignmentId = { in: [...lateOf.keys()] };
  const leg = late[0]!.leg;

  const signatures = await tx.orderDocumentSignature.findMany({
    where: { leg, document: { consignmentId } },
    select: {
      id: true,
      capturedByDriverId: true,
      supersededAt: true,
      document: { select: { consignmentId: true } },
    },
  });
  if (signatures.length === 0) return;
  const others = await tx.proofOfDelivery.findMany({
    where: { consignmentId, leg },
    select: { consignmentId: true, supersededAt: true },
  });

  const theirs = signatures.filter((s) => {
    const proof = lateOf.get(s.document.consignmentId)!;
    if (s.capturedByDriverId !== proof.driverId) return false;
    if (s.supersededAt === null && !proof.archiveCurrent) return false;
    return !others.some(
      (p) =>
        p.consignmentId === proof.consignmentId &&
        p.supersededAt?.getTime() === s.supersededAt?.getTime(),
    );
  });
  await tx.orderDocumentSignature.updateMany({
    where: { id: { in: theirs.map((s) => s.id) } },
    data: { supersededAt: at },
  });
}

/**
 * Advance the status, insert the proof and write the audit event as one unit.
 *
 * The status update is a compare-and-swap on the status that was read: if
 * anything moved the order in the meantime this matches zero rows and the whole
 * transaction rolls back, so a proof can never be recorded against a job that
 * has already moved on. False then; see `writeProof`.
 */
export function captureProofTx(input: CaptureInput): Promise<boolean> {
  return writeProof(async (tx) => {
    const { count } = await tx.consignment.updateMany({
      where: {
        id: input.consignmentId,
        status: input.from,
        ...(input.heldBy ? { driverId: input.heldBy } : {}),
      },
      data: {
        status: input.to,
        [input.stamp]: input.at ?? new Date(),
        lastUpdatedByUserId: input.actorId,
      },
    });
    if (count !== 1) throw new OrderMoved();

    await insertProofs(tx, [{ input, filing: { capturedAt: input.at } }]);
    await bringBackSignatures(tx, input.signatureIds);

    await tx.trackingEvent.create({
      data: {
        consignmentId: input.consignmentId,
        fromStatus: input.from,
        toStatus: input.to,
        driverId: input.driverId,
        actorUserId: input.actorId,
        actorEmail: input.actorEmail,
        note: input.note,
        recordedAt: input.at,
      },
    });
  });
}

/** When a late proof was taken, and whether anyone knows it. */
interface LateTime {
  capturedAt: Date;
  /** The phone said when. If not, the stop ended nobody knows when, and bills no waiting (`lateAs`). */
  timeKnown: boolean;
}

const attachedFiling = ({ capturedAt, timeKnown }: LateTime): Filing => ({
  capturedAt,
  ...(!timeKnown && { lateAs: 'COUNTED' }),
});

/**
 * Give an order dispatch already moved past this stop the proof it is missing.
 *
 * The status and the times stay as dispatch set them, and no tracking event is
 * written: everything that times a stop reads the events, and this is not a step.
 * Touching `lastUpdatedByUserId` is what tells open consoles to look again.
 */
export function attachProofTx(
  input: ProofInput & WithPaperwork & LateTime & { seen: SeenOrder },
): Promise<boolean> {
  return writeProof(async (tx) => {
    const { count } = await tx.consignment.updateMany({
      where: { id: input.consignmentId, status: input.seen.status, driverId: input.seen.driverId },
      data: { lastUpdatedByUserId: input.actorId },
    });
    if (count !== 1) throw new OrderMoved();

    await insertProofs(tx, [{ input, filing: attachedFiling(input) }]);
    await bringBackSignatures(tx, input.signatureIds);
  });
}

/**
 * Keep a late proof as history: it arrives already superseded, so it never counts
 * as the stop's proof and never blocks the next one.
 */
export function saveProofToHistoryTx(
  input: ProofInput & LateProof & LateTime & { seen: SeenOrder; reason: string },
): Promise<boolean> {
  return writeProof(async (tx) => {
    // Locked rather than updated: a driver who no longer has the order must not
    // become the last person who changed it.
    const [order] = await tx.$queryRaw<{ status: string; driverId: string | null }[]>`
      SELECT status::text AS status, "driverId" FROM consignments WHERE id = ${input.consignmentId} FOR UPDATE
    `;
    if (order?.status !== input.seen.status || order.driverId !== input.seen.driverId) {
      throw new OrderMoved();
    }

    const at = new Date();
    await archivePaperwork(tx, [input], at);
    await insertProofs(tx, [{ input, filing: historyFiling(input, at) }]);
  });
}

const historyFiling = (late: LateTime & { reason: string }, at: Date): Filing => ({
  capturedAt: late.capturedAt,
  supersededAt: at,
  supersededReason: late.reason,
  lateAs: 'HISTORY',
  lateTimeKnown: late.timeKnown,
});

/** One order's part of a batch, as it was judged. The files are the batch's. */
export interface BatchRow
  extends Omit<ProofInput, 'photo' | 'signature'>,
    WithPaperwork,
    LateProof,
    LateTime {
  action: 'CAPTURE' | 'ATTACH' | 'HISTORY';
  /** What the lock found the order at. */
  from: ConsignmentStatus;
  /** For the timeline, when the order moves. */
  note: string;
  /** For the history, when the proof goes there. */
  reason: string;
}

/**
 * Store the proof of many orders under one photo and one signature: all of them, or
 * after a failure none.
 *
 * The orders are locked first and `judge` decides on what they are then, so nothing can
 * change between the judgement and the write, and no order has to be tried again. It
 * must return its refusals: anything it throws undoes the whole batch.
 *
 * What is written for each order is what a single proof writes (`captureProofTx`,
 * `attachProofTx`, `saveProofToHistoryTx`).
 */
export function captureBatchTx<T>(input: {
  ids: readonly string[];
  leg: PodLeg;
  photo: StoredFile;
  signature: StoredFile;
  actorId: string;
  actorEmail: string;
  judge: (
    tx: Prisma.TransactionClient,
    at: Date,
  ) => Promise<{ rows: BatchRow[]; answer: T }>;
}): Promise<{ answer: T; written: number }> {
  const { photo, signature, actorId, actorEmail } = input;
  const { to, stamp } = LEG_RULES[input.leg];

  return prisma
    .$transaction(
      async (tx) => {
        await lockOrdersTx(tx, input.ids);
        const at = new Date();
        const { rows, answer } = await input.judge(tx, at);
        if (rows.length === 0) return { answer, written: 0 };

        const captured = rows.filter((r) => r.action === 'CAPTURE');
        const attached = rows.filter((r) => r.action === 'ATTACH');
        const late = rows.filter((r) => r.action === 'HISTORY');

        // Nearly always one moment: they signed once. Only an order whose arrival is on
        // record as later than that is timed after it.
        const moments = new Set(captured.map((r) => r.capturedAt.getTime()));
        for (const moment of moments) {
          await changeStatusManyTx(tx, {
            next: to,
            data: { [stamp]: new Date(moment) },
            rows: captured
              .filter((r) => r.capturedAt.getTime() === moment)
              .map((r) => ({
                id: r.consignmentId,
                from: r.from,
                driverId: r.driverId,
                at: r.capturedAt,
                note: r.note,
              })),
            actorId,
            actorEmail,
          });
        }
        if (attached.length > 0) {
          await tx.consignment.updateMany({
            where: { id: { in: attached.map((r) => r.consignmentId) } },
            data: { lastUpdatedByUserId: actorId },
          });
        }

        await archivePaperwork(tx, late, at);
        await insertProofs(
          tx,
          rows.map((r) => ({
            input: { ...r, photo, signature },
            filing:
              r.action === 'HISTORY'
                ? historyFiling(r, at)
                : r.action === 'ATTACH'
                  ? attachedFiling(r)
                  : { capturedAt: r.capturedAt },
          })),
        );
        await bringBackSignatures(
          tx,
          [...captured, ...attached].flatMap((r) => r.signatureIds),
        );
        return { answer, written: rows.length };
      },
      // Longer than one proof gets: a thousand rows, with the database a region away.
      { timeout: 30_000 },
    )
    .catch((e: unknown) => {
      // Left alone it would leave as a 409, and the phone would drop every proof in it.
      if (isConflict(e)) throw new AppError(503, 'ORDER_BUSY', 'The orders are busy, please retry');
      throw e;
    });
}

/** Swap the files of one proof. By id, and only while it is still the current one. */
export function replaceProofFiles(
  id: string,
  photo: StoredFile,
  signature: StoredFile,
  actorId: string,
) {
  return prisma.proofOfDelivery.update({
    where: { id, supersededAt: null },
    data: {
      photoPath: photo.path,
      photoMime: photo.mime,
      photoBytes: photo.bytes,
      signaturePath: signature.path,
      signatureMime: signature.mime,
      signatureBytes: signature.bytes,
      replacedAt: new Date(),
      capturedByUserId: actorId,
    },
  });
}
