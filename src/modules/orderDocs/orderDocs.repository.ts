import type { ConsignmentStatus, OrderDocumentKind, PodLeg, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import type { TapEvent } from '../../utils/lateTap.js';
import { ARRIVED } from '../../utils/stopWait.js';

/** All Prisma access for an order's documents and their signatures. */

/**
 * A document always travels with its signatures — the console shows both.
 *
 * Only the CURRENT ones: a signature archived with its stop must not make the
 * stop look signed, on the console or to the driver app, which reads any
 * signature for a leg as "already signed".
 */
export const docInclude = {
  signatures: { where: { supersededAt: null }, orderBy: { capturedAt: 'asc' } },
} satisfies Prisma.OrderDocumentInclude;

export type DocumentWithSignatures = Prisma.OrderDocumentGetPayload<{
  include: typeof docInclude;
}>;

export function consignmentExists(id: string) {
  return prisma.consignment.findUnique({
    where: { id },
    select: { id: true, driverId: true, status: true, clientId: true },
  });
}

export function listForConsignment(consignmentId: string) {
  return prisma.orderDocument.findMany({
    where: { consignmentId },
    include: docInclude,
    orderBy: { kind: 'asc' },
  });
}

export function findByKind(consignmentId: string, kind: OrderDocumentKind) {
  return prisma.orderDocument.findUnique({
    where: { consignmentId_kind: { consignmentId, kind } },
    include: docInclude,
  });
}

/**
 * Create the document or replace its file in place.
 *
 * An upsert rather than delete-then-insert, so replacing a letter keeps the row
 * id, keeps the flags the operator already configured, and keeps any signature
 * already collected — re-uploading a clearer scan of the same BOL must not throw
 * away a signature taken at the dock.
 */
export function upsertDoc(
  consignmentId: string,
  kind: OrderDocumentKind,
  file: { path: string; mime: string; bytes: number },
  uploadedByUserId: string | null,
) {
  return prisma.orderDocument.upsert({
    where: { consignmentId_kind: { consignmentId, kind } },
    create: { consignmentId, kind, ...file, uploadedByUserId },
    update: { ...file, uploadedByUserId },
    include: docInclude,
  });
}

export function updateFlags(id: string, flags: Prisma.OrderDocumentUpdateInput) {
  return prisma.orderDocument.update({ where: { id }, data: flags, include: docInclude });
}

/** Answers with every signature the cascade took, archived ones too: their files go as well. */
export function deleteDoc(id: string) {
  return prisma.orderDocument.delete({ where: { id }, include: { signatures: true } });
}

/** Where an order stands and how it got there: what decides if a signature still counts. */
export interface OrderState {
  driverId: string | null;
  status: ConsignmentStatus;
  createdAt: Date;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  events: TapEvent[];
  /** The document has a current signature for this leg. */
  signed: boolean;
}

/** Null when the order does not exist. In a transaction, `lock` holds the order as read. */
export async function findOrderState(
  consignmentId: string,
  documentId: string,
  leg: PodLeg,
  db: Prisma.TransactionClient = prisma,
  lock = false,
): Promise<OrderState | null> {
  if (lock) await db.$queryRaw`SELECT 1 FROM consignments WHERE id = ${consignmentId} FOR UPDATE`;
  const order = await db.consignment.findUnique({
    where: { id: consignmentId },
    select: {
      driverId: true,
      status: true,
      createdAt: true,
      pickedUpAt: true,
      deliveredAt: true,
      trackingEvents: {
        select: {
          fromStatus: true,
          toStatus: true,
          recordedAt: true,
          driverId: true,
          isOverride: true,
        },
      },
      documents: {
        where: { id: documentId, signatures: { some: { leg, supersededAt: null } } },
        select: { id: true },
      },
    },
  });
  if (!order) return null;
  const { trackingEvents: events, documents, ...state } = order;
  return { ...state, events, signed: documents.length > 0 };
}

/**
 * `judge` says whether the signature comes late, and when it was given (nothing = now).
 * It is asked under a lock on the order, not before it. Storing the file takes long
 * enough for dispatch to move the order meanwhile, and a signature saved as current
 * after that would keep the right person from signing.
 *
 * Answers with the order it was saved against, which is what the caller may show.
 */
export function createSignature(
  consignmentId: string,
  documentId: string,
  leg: PodLeg,
  file: { signaturePath: string; signatureMime: string; signatureBytes: number },
  capturedByDriverId: string | null,
  capturedByUserId: string | null,
  signerName: string | null,
  judge: (order: OrderState) => { late: boolean; signedAt?: Date },
) {
  return prisma.$transaction(
    async (tx) => {
      const order = await findOrderState(consignmentId, documentId, leg, tx, true);
      const { late, signedAt } = order ? judge(order) : { late: false };
      const row = await tx.orderDocumentSignature.create({
        data: {
          documentId,
          leg,
          ...file,
          capturedByDriverId,
          capturedByUserId,
          signerName,
          capturedAt: signedAt,
          supersededAt: late ? new Date() : null,
        },
      });
      return { row, order };
    },
    { timeout: 15_000 },
  );
}

export function setSignedCopy(
  id: string,
  signed: { signedPath: string; signedMime: string; signedBytes: number },
) {
  return prisma.orderDocumentSignature.update({ where: { id }, data: signed });
}

/**
 * The documents of these orders that must be signed at this leg and have no current
 * signature for it. An archived one does not count: it belongs to the attempt
 * dispatch undid.
 *
 * This is the whole blocking rule, as one query. None for an order means the leg's
 * paperwork is complete and proof capture may proceed.
 */
export function findRequiredUnsigned(
  consignmentIds: readonly string[],
  leg: PodLeg,
  db: Prisma.TransactionClient = prisma,
) {
  return db.orderDocument.findMany({
    where: {
      consignmentId: { in: [...consignmentIds] },
      ...(leg === 'PICKUP' ? { signAtPickup: true } : { signAtDelivery: true }),
      signatures: { none: { leg, supersededAt: null } },
    },
    select: { id: true, kind: true, consignmentId: true },
    orderBy: { kind: 'asc' },
  });
}

/**
 * Signatures this driver took at their present visit to the stop, on documents that
 * have no current one: dispatch moved the order away and back while the proof was
 * still on the phone, and moving it archived them.
 *
 * Not one archived with a proof: that is a finished visit. And not one from before
 * the driver last arrived by themselves: whoever stood there then may not be who
 * hands the parcel over now.
 */
export async function findArchivedOfVisit(
  consignmentIds: readonly string[],
  leg: PodLeg,
  driverId: string,
  db: Prisma.TransactionClient = prisma,
) {
  const archived = await db.orderDocumentSignature.findMany({
    where: {
      leg,
      capturedByDriverId: driverId,
      supersededAt: { not: null },
      document: {
        consignmentId: { in: [...consignmentIds] },
        signatures: { none: { leg, supersededAt: null } },
      },
    },
    orderBy: { capturedAt: 'desc' },
    distinct: ['documentId'],
    select: {
      id: true,
      documentId: true,
      capturedAt: true,
      supersededAt: true,
      document: { select: { consignmentId: true } },
    },
  });
  if (archived.length === 0) return [];
  const newest = archived.map(({ document, ...s }) => ({ ...s, ...document }));

  const consignmentId = { in: [...new Set(newest.map((s) => s.consignmentId))] };
  const proofs = await db.proofOfDelivery.findMany({
    where: { consignmentId, leg },
    select: { consignmentId: true, supersededAt: true },
  });
  const arrivals = await db.trackingEvent.findMany({
    where: { consignmentId, driverId, toStatus: ARRIVED[leg], isOverride: false },
    orderBy: { recordedAt: 'asc' },
    select: { consignmentId: true, recordedAt: true },
  });
  const lastArrival = new Map(arrivals.map((a) => [a.consignmentId, a.recordedAt]));

  return newest.filter((s) => {
    const arrivedAt = lastArrival.get(s.consignmentId);
    const withProof = proofs.some(
      (p) =>
        p.consignmentId === s.consignmentId &&
        p.supersededAt?.getTime() === s.supersededAt!.getTime(),
    );
    return !withProof && (!arrivedAt || s.capturedAt >= arrivedAt);
  });
}
