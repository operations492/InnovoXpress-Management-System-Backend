import { ConsignmentStatus, type PodLeg, type Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { isClosedOff, stepOf } from '../../constants/statusFlow.js';
import { AppError } from '../../utils/httpError.js';
import { syncOrderChatDriversTx } from '../chat/chat.order.repository.js';
import { driverRefusal } from './consignments.assign.rules.js';

/*
 * Setting an order's status by hand, whatever it is now.
 *
 * The driver's path (statusFlow.ts) is untouched: this is the one writer allowed
 * to go backwards, skip steps, or close an order off. Everything a correction
 * changes on ONE order is one transaction, taken with the order's row locked, so
 * the status can never disagree with its driver, times, proofs or cancellation.
 *
 * Used by the console's Change status (consignments.override.service) and by the
 * Ops Log, where recording or lifting a cancellation moves the order.
 */

export interface LockedOrder {
  id: string;
  orderNo: string;
  clientReference: string | null;
  status: ConsignmentStatus;
  driverId: string | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  assignedAt: Date | null;
}

export interface OverrideTxInput {
  id: string;
  target: ConsignmentStatus;
  /** The driver to set; undefined = keep the current one. */
  driverId?: string | null;
  /** Given only to an order that has no driver. Ignored when `driverId` is set. */
  fallbackDriverId?: string;
  reason: string;
  actorId: string;
  actorEmail: string;
  actorName: string;
  useEarlierProofs?: boolean;
  /**
   * Runs inside the same transaction, right after the order row is locked and
   * before anything is written, even when the status turns out not to change.
   * May throw an AppError to roll everything back.
   */
  within?: (tx: Prisma.TransactionClient, order: LockedOrder) => Promise<void>;
}

export interface OverrideTxResult {
  before: LockedOrder;
  after: { status: ConsignmentStatus; driverId: string | null };
  /** False when the order already had this status and driver; nothing was written. */
  changed: boolean;
}

export const LEGS: readonly PodLeg[] = ['PICKUP', 'DELIVERY'];

/**
 * Lock these orders for the rest of the transaction and read what they are now.
 * Unknown ids are simply missing from the answer.
 *
 * Always in id order, whatever order the caller has them in: two bulk actions over
 * the same orders then wait for each other instead of deadlocking.
 *
 * NO KEY UPDATE, not UPDATE: it keeps out everyone who changes the order, but not a new
 * row that only refers to it. An invoice adds a line per order in an order of its own,
 * in one transaction, and against a full lock on many orders that is a deadlock.
 */
export function lockOrdersTx(
  tx: Prisma.TransactionClient,
  ids: readonly string[],
): Promise<LockedOrder[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return tx.$queryRaw<LockedOrder[]>`
    SELECT id, "orderNo", "clientReference", status::text AS status, "driverId",
           "pickedUpAt", "deliveredAt", "assignedAt"
    FROM consignments WHERE id = ANY(${[...ids]}::text[]) ORDER BY id FOR NO KEY UPDATE
  `;
}

/** The stops a status says have been completed. */
function legsDoneAt(status: ConsignmentStatus): PodLeg[] {
  if (status === ConsignmentStatus.DELIVERED) return [...LEGS];
  return stepOf(status) >= stepOf(ConsignmentStatus.PICKED_UP) ? ['PICKUP'] : [];
}

/** Who holds the order afterwards. Only an open or delivered order needs someone. */
function driverAfter(order: LockedOrder, input: OverrideTxInput): string | null {
  if (input.target === ConsignmentStatus.UNASSIGNED) return null;
  if (isClosedOff(input.target)) return order.driverId;

  const next =
    input.driverId === undefined
      ? (order.driverId ?? input.fallbackDriverId ?? null)
      : input.driverId;
  if (!next) throw new AppError(400, 'DRIVER_REQUIRED', 'Pick a driver for this order');
  return next;
}

/**
 * The same bar as an ordinary assignment, with the same answers. Never asked about the driver the order already has: a correction must
 * not fail because they have since gone home.
 */
async function assertCanTakeWork(tx: Prisma.TransactionClient, driverId: string): Promise<void> {
  const driver = await tx.driver.findUnique({
    where: { id: driverId },
    select: { name: true, active: true, onShift: true },
  });
  const refused = driverRefusal(driver);
  if (refused) throw refused;
}

export function overrideStatusTx(input: OverrideTxInput): Promise<OverrideTxResult> {
  const { target } = input;

  return prisma.$transaction(
    async (tx) => {
      const [before] = await lockOrdersTx(tx, [input.id]);
      if (!before) throw AppError.notFound('Consignment not found');

      // Taken after the lock: whatever we waited for happened before this moment.
      const at = new Date();

      await input.within?.(tx, before);

      const driverId = driverAfter(before, input);
      const after = { status: target, driverId };
      const newDriver = driverId !== before.driverId;
      if (before.status === target && !newDriver) return { before, after, changed: false };
      if (newDriver && driverId) await assertCanTakeWork(tx, driverId);

      const data: Prisma.ConsignmentUncheckedUpdateInput = {
        status: target,
        driverId,
        lastUpdatedByUserId: input.actorId,
      };

      // Closing an order off keeps its proofs and times: they say how far it got.
      if (!isClosedOff(target)) {
        // Every stop is one or the other, so what is archived here is never what
        // is brought back.
        const done = legsDoneAt(target);
        const undone = LEGS.filter((leg) => !done.includes(leg));
        await archiveProofsTx(tx, [before.id], undone, input.reason, at);

        const restored = input.useEarlierProofs
          ? await restoreEarlierProofsTx(tx, before.id, done, driverId)
          : [];
        const provedAt = await provedAtOf(tx, before.id, restored);

        data.assignedAt =
          target === ConsignmentStatus.UNASSIGNED ? null : (before.assignedAt ?? at);
        data.pickedUpAt = done.includes('PICKUP')
          ? (before.pickedUpAt ?? provedAt.get('PICKUP') ?? at)
          : null;
        data.deliveredAt = done.includes('DELIVERY')
          ? (before.deliveredAt ?? provedAt.get('DELIVERY') ?? at)
          : null;
      }

      await tx.consignment.update({ where: { id: before.id }, data, select: { id: true } });
      if (newDriver) await syncOrderChatDriversTx(tx, [before], input.actorId);

      await tx.trackingEvent.create({
        data: {
          consignmentId: before.id,
          fromStatus: before.status,
          toStatus: target,
          // As an unassign records it: the driver who LOST the order.
          driverId: driverId ?? before.driverId,
          actorUserId: input.actorId,
          actorEmail: input.actorEmail,
          note: input.reason,
          isOverride: true,
          recordedAt: at,
        },
      });

      if (!isClosedOff(target)) await withdrawCancellationTx(tx, before.id, input, at);

      return { before, after, changed: true };
    },
    // Prisma's 5s default is tight once the database is a region away.
    { timeout: 15_000 },
  );
}

/**
 * Take the current proof of these stops out of use on every order given, and with
 * it every signature given on the paperwork there. Both get the same timestamp, which is what lets
 * `restoreEarlierProofsTx` bring them back together. Nothing is deleted.
 */
export async function archiveProofsTx(
  tx: Prisma.TransactionClient,
  consignmentIds: readonly string[],
  legs: readonly PodLeg[],
  reason: string,
  at: Date,
): Promise<void> {
  if (legs.length === 0 || consignmentIds.length === 0) return;
  const consignmentId = { in: [...consignmentIds] };

  await tx.proofOfDelivery.updateMany({
    where: { consignmentId, leg: { in: [...legs] }, supersededAt: null },
    data: { supersededAt: at, supersededReason: reason },
  });
  await tx.orderDocumentSignature.updateMany({
    where: { document: { consignmentId }, leg: { in: [...legs] }, supersededAt: null },
    data: { supersededAt: at },
  });
}

/**
 * Bring back the earlier proof of each of these stops that has no current one, with
 * the paperwork signatures archived alongside it. Returns the stops that got theirs
 * back.
 *
 * The latest handover wins, which is not the one archived last: a proof that came
 * late is archived when it arrives. One that never counted is taken only from the
 * driver who ends up with the order. Anyone else's may be a failed attempt from
 * before the order was given away, and no operator has looked at it. If its phone said
 * when it was signed, it is an ordinary proof from now on, and its waiting is billed.
 */
async function restoreEarlierProofsTx(
  tx: Prisma.TransactionClient,
  consignmentId: string,
  legs: readonly PodLeg[],
  driverId: string | null,
): Promise<PodLeg[]> {
  const restored: PodLeg[] = [];

  for (const leg of legs) {
    const proofs = await tx.proofOfDelivery.findMany({
      where: { consignmentId, leg },
      orderBy: [{ capturedAt: 'desc' }, { supersededAt: 'desc' }],
      select: {
        id: true,
        supersededAt: true,
        lateAs: true,
        lateTimeKnown: true,
        capturedByDriverId: true,
      },
    });
    if (proofs.some((p) => p.supersededAt === null)) continue;
    const earlier = proofs.find((p) => p.lateAs !== 'HISTORY' || p.capturedByDriverId === driverId);
    if (!earlier) continue;

    // A document signed again since keeps the newer signature.
    const signatures = await tx.orderDocumentSignature.findMany({
      where: {
        leg,
        supersededAt: earlier.supersededAt,
        document: { consignmentId, signatures: { none: { leg, supersededAt: null } } },
      },
      orderBy: { capturedAt: 'desc' },
      distinct: ['documentId'],
      select: { id: true },
    });

    await tx.proofOfDelivery.update({
      where: { id: earlier.id },
      data: {
        supersededAt: null,
        supersededReason: null,
        ...(earlier.lateAs ? { lateAs: earlier.lateTimeKnown ? null : 'COUNTED' } : {}),
      },
      select: { id: true },
    });
    if (signatures.length > 0) {
      await tx.orderDocumentSignature.updateMany({
        where: { id: { in: signatures.map((s) => s.id) } },
        data: { supersededAt: null },
      });
    }
    restored.push(leg);
  }

  return restored;
}

/** When the current proof of each of these stops was captured. */
async function provedAtOf(
  tx: Prisma.TransactionClient,
  consignmentId: string,
  legs: readonly PodLeg[],
): Promise<Map<PodLeg, Date>> {
  if (legs.length === 0) return new Map();
  const proofs = await tx.proofOfDelivery.findMany({
    where: { consignmentId, leg: { in: [...legs] }, supersededAt: null },
    select: { leg: true, capturedAt: true },
  });
  return new Map(proofs.map((p) => [p.leg, p.capturedAt]));
}

/**
 * An order back at work is no longer cancelled, so a customer cancellation still
 * standing in its Ops Log is closed out as if it had been reinstated there. The
 * table's append-only trigger wants all four fields at once.
 */
async function withdrawCancellationTx(
  tx: Prisma.TransactionClient,
  consignmentId: string,
  by: Pick<OverrideTxInput, 'actorId' | 'actorName' | 'reason'>,
  at: Date,
): Promise<void> {
  await tx.consignmentNote.updateMany({
    where: { consignmentId, kind: 'CANCELLATION', withdrawnAt: null, retractedAt: null },
    data: {
      withdrawnAt: at,
      withdrawnByUserId: by.actorId,
      withdrawnByName: by.actorName,
      withdrawReason: by.reason,
    },
  });
}

/** The name an operator signs with: their own, or their email when none is set. */
export async function findActorName(userId: string): Promise<string | null> {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true },
  });
  if (!row) return null;
  return row.name?.trim() || row.email;
}
