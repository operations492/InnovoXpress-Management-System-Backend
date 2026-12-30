import type { Prisma } from '@prisma/client';
import { ConsignmentStatus } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { DRIVER_VISIBLE_STATUSES, OPEN_STATUSES } from '../../constants/statusFlow.js';

/**
 * All Prisma access for drivers lives here.
 *
 * The services above must not import `prisma` — that is the boundary that keeps
 * the business rules testable without a database, and it is the layer the
 * drivers module skipped while it was growing.
 */

/** Console roster: each driver with the number of jobs still on their plate. */
export function findDriversWithLoad(where: Prisma.DriverWhereInput) {
  return prisma.driver.findMany({
    where,
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      code: true,
      mobile: true,
      email: true,
      inHouse: true,
      active: true,
      onShift: true,
      shiftStartedAt: true,
      shiftEndedAt: true,
      photoPath: true,
      user: { select: { email: true, defaultPassword: true } },
      _count: {
        select: {
          consignments: { where: { status: { in: OPEN_STATUSES } } },
        },
      },
    },
  });
}

// findActiveDriversForPicker / findDriverForSession are gone along with the
// password-free sign-in they served.

export function findDriverById(id: string) {
  return prisma.driver.findUnique({ where: { id }, select: { id: true, name: true } });
}

/** The jobs assigned to one driver. Scoping is the caller's responsibility. */
/** Which slice of a driver's work a caller is asking for. */
export type DriverScope = 'live' | 'delivered' | 'all';

/**
 * `hidden` are orders of routes the phone was not given. They are left out only while
 * ASSIGNED, and that is decided here rather than when the list was made: work the driver
 * has started must never vanish from his phone.
 */
function scopeWhere(
  driverId: string,
  scope: DriverScope,
  hidden: string[],
): Prisma.ConsignmentWhereInput {
  if (scope === 'delivered') return { driverId, status: ConsignmentStatus.DELIVERED };
  return {
    driverId,
    // Never "everything": installed apps do not know FAILED or CANCELLED.
    status: { in: scope === 'live' ? OPEN_STATUSES : DRIVER_VISIBLE_STATUSES },
    NOT: { status: ConsignmentStatus.ASSIGNED, id: { in: hidden } },
  };
}

/** How many rows that slice holds — what lets a client show a count it has not downloaded. */
export function countConsignmentsForDriver(
  driverId: string,
  scope: DriverScope,
  hidden: string[],
) {
  return prisma.consignment.count({ where: scopeWhere(driverId, scope, hidden) });
}

export function findConsignmentsForDriver(
  driverId: string,
  scope: DriverScope,
  hidden: string[],
  paging?: { skip: number; take: number },
) {
  return prisma.consignment.findMany({
    where: scopeWhere(driverId, scope, hidden),
    ...(paging ?? {}),
    /*
     * Delivered history reads newest-first; live work reads by deadline.
     *
     * The ordering matters far more once a slice is paged. An unpaged client can
     * re-sort whatever it receives, and the app does — but a client holding page
     * 3 of 40 can only sort the twenty rows in its hand, so the server's order
     * IS the order. `deliveredAt`, not `updatedAt`: a delivered order can still
     * be edited, and a corrected address must not lift it to the top.
     *
     * `id` breaks ties. Without it two rows sharing a timestamp can swap places
     * between queries, and a row that moves across a page boundary is either
     * fetched twice or skipped entirely.
     */
    orderBy:
      scope === 'delivered'
        ? [{ deliveredAt: { sort: 'desc' as const, nulls: 'last' as const } }, { id: 'desc' as const }]
        : [{ deliverBefore: 'asc' as const }, { createdAt: 'asc' as const }],
    select: {
      id: true,
      orderNo: true,
      clientReference: true,
      status: true,
      priority: true,
      taskType: true,
      client: { select: { name: true } },
      senderName: true,
      senderPhone: true,
      senderLine1: true,
      senderProvince: true,
      senderCity: true,
      senderInstructions: true,
      receiverName: true,
      receiverPhone: true,
      receiverLine1: true,
      receiverProvince: true,
      receiverCity: true,
      receiverNotes: true,
      // The app checks the 100 m rule itself before it queues an Arrived, and has no
      // other source for a job that is on no route and was never opened.
      senderLat: true,
      senderLng: true,
      receiverLat: true,
      receiverLng: true,
      pickupAfter: true,
      deliverBefore: true,
      // No `generalNote`: it is the operators' internal note. Pickup and drop
      // notes above are the driver-facing ones, and are deliberately included.
      documents: { select: { kind: true } },
      /// Lets the driver app order its list by most recently touched. Moves on
      /// every write — assignment, each status step, proof capture — so it is
      /// the only field in this payload that answers "what changed last".
      updatedAt: true,
      items: {
        select: {
          id: true,
          barcode: true,
          description: true,
          qty: true,
          weightLb: true,
          lengthIn: true,
          widthIn: true,
          heightIn: true,
        },
      },
      // Current proofs only: the app deletes its own waiting copy when it sees one.
      proofs: { where: { supersededAt: null }, select: { leg: true, capturedAt: true } },
    },
  });
}

export type DriverConsignmentRow = Awaited<
  ReturnType<typeof findConsignmentsForDriver>
>[number];

/* ------------------------------------------------------------ roster writes
 * The Drivers tab owns these. `users.repository` keeps its own driver writes for
 * the create-a-login-with-a-new-driver flow; the two are deliberately separate so
 * moving the roster did not touch a working account path.
 */

/** One driver, with the live load and the document paths the tab needs. */
export function findDriverDetail(id: string) {
  return prisma.driver.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      code: true,
      mobile: true,
      email: true,
      inHouse: true,
      active: true,
      onShift: true,
      shiftStartedAt: true,
      shiftEndedAt: true,
      mapColorIndex: true,
      photoPath: true,
      idCardPath: true,
      createdAt: true,
      updatedAt: true,
      user: { select: { id: true, email: true, defaultPassword: true } },
      _count: {
        select: {
          consignments: { where: { status: { in: OPEN_STATUSES } } },
        },
      },
    },
  });
}

export function createDriver(data: Prisma.DriverCreateInput) {
  return prisma.driver.create({ select: { id: true }, data });
}

/** Does another driver have this External ID? Capitals make no difference, as in an import. */
export async function isCodeTaken(code: string, exceptId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<unknown[]>`
    SELECT 1 FROM drivers WHERE lower(code) = ${code.toLowerCase()} AND id <> ${exceptId} LIMIT 1
  `;
  return rows.length > 0;
}

export function updateDriver(id: string, data: Prisma.DriverUpdateInput) {
  return prisma.driver.update({ where: { id }, select: { id: true }, data });
}

/**
 * Employment flag. Deactivating also closes an open shift — `shiftEndedAt` is
 * stamped only if one was genuinely open, so re-deactivating never moves it.
 *
 * Twin of `users.repository.setDriverActive`. If the clock-off rule changes,
 * change both.
 */
export function setDriverActive(id: string, active: boolean) {
  if (active) {
    return prisma.driver.update({ where: { id }, select: { id: true }, data: { active: true } });
  }
  return prisma.$transaction(async (tx) => {
    await tx.driver.updateMany({
      where: { id, onShift: true },
      data: { onShift: false, shiftEndedAt: new Date() },
    });
    return tx.driver.update({
      where: { id },
      select: { id: true },
      data: { active: false, onShift: false },
    });
  });
}

export function findDocPaths(id: string) {
  return prisma.driver.findUnique({
    where: { id },
    select: { id: true, name: true, photoPath: true, idCardPath: true },
  });
}

export function setDocPath(id: string, field: 'photoPath' | 'idCardPath', path: string | null) {
  return prisma.driver.update({
    where: { id },
    select: { id: true, photoPath: true, idCardPath: true },
    data: { [field]: path },
  });
}
