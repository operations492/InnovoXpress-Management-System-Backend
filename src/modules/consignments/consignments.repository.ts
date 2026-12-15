import type { ConsignmentStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/httpError.js';
import { generateOrderNo } from '../../utils/orderNo.js';
import { rangeEnd, rangeStart } from '../../utils/businessTime.js';
import { MAP_TAB_STATUSES } from '../../constants/mapTabs.js';
import type { ListConsignmentsQuery } from '../../schemas/query.schema.js';

/** Everything a detail view needs, in one round trip. */
export const fullInclude = {
  client: { select: { id: true, name: true, code: true } },
  driver: { select: { id: true, name: true, code: true, mobile: true } },
  serviceLevel: { select: { id: true, name: true } },
  freightItem: { select: { id: true, name: true } },
  /// Accessorials ticked for this job. Name only — the price belongs to the
  /// rate card and is resolved when the job is invoiced, not when it is logged.
  services: {
    orderBy: { additionalService: { sortOrder: 'asc' } },
    select: { additionalService: { select: { id: true, name: true } } },
  },
  items: { orderBy: { createdAt: 'asc' } },
  proofs: true,
  documents: { select: { kind: true } },
  trackingEvents: {
    orderBy: { recordedAt: 'desc' },
    include: { driver: { select: { id: true, name: true } } },
  },
} satisfies Prisma.ConsignmentInclude;

export type FullConsignment = Prisma.ConsignmentGetPayload<{
  include: typeof fullInclude;
}>;

/** Slim projection for the grid — no tracking events, no proofs. */
export const summarySelect = {
  id: true,
  orderNo: true,
  clientReference: true,
  status: true,
  priority: true,
  taskType: true,
  senderName: true,
  senderLine1: true,
  senderCity: true,
  senderProvince: true,
  senderLat: true,
  senderLng: true,
  receiverName: true,
  receiverLine1: true,
  receiverCity: true,
  receiverProvince: true,
  receiverLat: true,
  receiverLng: true,
  pickupAfter: true,
  pickupBefore: true,
  deliverAfter: true,
  deliverBefore: true,
  generalNote: true,
  documents: { select: { kind: true } },
  createdAt: true,
  client: { select: { id: true, name: true, code: true } },
  driver: { select: { id: true, name: true } },
  serviceLevel: { select: { id: true, name: true } },
  freightItem: { select: { id: true, name: true } },
  _count: { select: { services: true } },
  items: { select: { qty: true, weightLb: true, lengthIn: true, widthIn: true, heightIn: true } },
} satisfies Prisma.ConsignmentSelect;

export type SummaryRow = Prisma.ConsignmentGetPayload<{
  select: typeof summarySelect;
}>;

export function findFullById(id: string): Promise<FullConsignment | null> {
  return prisma.consignment.findUnique({ where: { id }, include: fullInclude });
}

/**
 * A date arriving as `2026-08-13` parses to midnight, which would exclude the
 * whole day it names. Treat a midnight boundary as "end of that day".
 *
 * UTC getters, not local ones: `z.coerce.date('2026-08-13')` produces midnight
 * UTC, so on a server that is not itself on UTC the local hour is 05:00 or 19:00,
 * the midnight test never fired, and a date-only bound silently excluded the
 * entire day it was meant to include. An explicit time is still honoured exactly
 * as given — only a bare date is widened.
 */
function inclusiveEnd(d: Date): Date {
  // The day it names is a BUSINESS day (BUSINESS_TIME_ZONE), not a UTC one:
  // "created on the 13th" means the 13th as the office lived it.
  return rangeEnd(d);
}  

export function buildWhere(q: ListConsignmentsQuery): Prisma.ConsignmentWhereInput {
  const where: Prisma.ConsignmentWhereInput = {};

  if (q.status) where.status = q.status;
  if (q.clientId) where.clientId = q.clientId;
  if (q.driverId) where.driverId = q.driverId;
  if (q.unassigned === 'true') where.driverId = null;

  // The tab -> status mapping is owned by `constants/mapTabs.ts`: the map's badge
  // counts derive from that same constant, so a second copy here would drift.
  // Only `status` is touched, so a tab ANDs with `driverId`/`clientId` rather than
  // replacing them. An explicit `status` is the narrower filter and keeps winning —
  // but it is intersected with the tab, so a status outside the tab yields an empty
  // set instead of one filter silently overriding the other.
  if (q.tab) {
    const tabStatuses: readonly ConsignmentStatus[] = MAP_TAB_STATUSES[q.tab];
    if (!q.status) where.status = { in: [...tabStatuses] };
    else if (!tabStatuses.includes(q.status)) where.status = { in: [] };
  }

  if (q.taskType) where.taskType = q.taskType;

  if (q.deliverBy) where.deliverBefore = { lte: inclusiveEnd(q.deliverBy) };

  if (q.from || q.to) {
    where.createdAt = {
      ...(q.from ? { gte: rangeStart(q.from) } : {}),
      ...(q.to ? { lte: inclusiveEnd(q.to) } : {}),
    };
  }

  if (q.q) {
    const like = { contains: q.q, mode: 'insensitive' as const };
    where.OR = [
      { orderNo: like },
      { clientReference: like },
      // So an order is findable by its customer's name.
      { client: { name: like } },
      { senderName: like },
      { receiverName: like },
      { senderCity: like },
      { receiverCity: like },
      { receiverProvince: like },
    ];
  }

  // Ops Log flags. Retracted notes never count, so both filters exclude them; the
  // definitions match the Ops Log module's "open action" and "standing cancellation".
  if (q.opsFlag === 'open') {
    where.opsNotes = { some: { needsAction: true, resolvedAt: null, retractedAt: null } };
  } else if (q.opsFlag === 'cancelled') {
    where.opsNotes = {
      some: { kind: 'CANCELLATION', withdrawnAt: null, retractedAt: null },
    };
  }

  return where;
}

export function listSummaries(
  where: Prisma.ConsignmentWhereInput,
  orderBy: Prisma.ConsignmentOrderByWithRelationInput,
  skip: number,
  take: number,
): Promise<SummaryRow[]> {
  return prisma.consignment.findMany({ where, orderBy, skip, take, select: summarySelect });
}

export function countWhere(where: Prisma.ConsignmentWhereInput): Promise<number> {
  return prisma.consignment.count({ where });
}

/** The minimal Ops Log row the list folds into a per-order summary. */
export interface OpsLogRow {
  consignmentId: string;
  kind: string;
  needsAction: boolean;
  resolvedAt: Date | null;
  withdrawnAt: Date | null;
  createdAt: Date;
  authorName: string;
}

/**
 * Every live (unretracted) Ops Log note for a page of orders, newest first, in ONE
 * query — the service folds them per order. Retracted notes never count, so they
 * are left out here rather than filtered later.
 */
export function findOpsLogRows(consignmentIds: string[]): Promise<OpsLogRow[]> {
  if (consignmentIds.length === 0) return Promise.resolve([]);
  return prisma.consignmentNote.findMany({
    where: { consignmentId: { in: consignmentIds }, retractedAt: null },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      consignmentId: true,
      kind: true,
      needsAction: true,
      resolvedAt: true,
      withdrawnAt: true,
      createdAt: true,
      authorName: true,
    },
  });
}

/**
 * The customer cancellation that currently stands on an order (not withdrawn, not
 * retracted), or null. The partial unique index allows at most one.
 */
export function findStandingCancellation(
  consignmentId: string,
): Promise<{ createdAt: Date; authorName: string } | null> {
  return prisma.consignmentNote.findFirst({
    where: { consignmentId, kind: 'CANCELLATION', withdrawnAt: null, retractedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, authorName: true },
  });
}

export function findClientById(id: string) {
  return prisma.client.findUnique({
    select: { id: true, name: true, code: true, active: true },
    where: { id },
  });
}

export function findServiceLevelById(id: string) {
  return prisma.serviceLevel.findUnique({
    where: { id },
    select: { id: true, name: true, active: true },
  });
}

/**
 * Replace every accessorial on a job in one go.
 *
 * Delete-then-insert rather than a diff: the form hands back the whole
 * tick-list, so working out which boxes changed would be effort spent to
 * arrive at the same two rows. Done in a transaction so a half-applied list
 * cannot survive a failure.
 */
export function replaceServices(consignmentId: string, additionalServiceIds: string[]) {
  return prisma.$transaction([
    prisma.consignmentService.deleteMany({ where: { consignmentId } }),
    prisma.consignmentService.createMany({
      data: additionalServiceIds.map((additionalServiceId) => ({
        consignmentId,
        additionalServiceId,
      })),
      skipDuplicates: true,
    }),
  ]);
}

/**
 * What the consignment form reads off a rate card: its manual charges and the
 * service levels it prices.
 *
 * AFTER_HOURS is excluded by design — the system decides that one for itself
 * from the requested times, and offering it as a tick-box would invite an
 * operator to disagree with it.
 */
const cardServicesSelect = {
  id: true,
  name: true,
  // A card with no zone list prices nothing; the service falls back past it.
  zoneListId: true,
  services: {
    where: { additionalService: { active: true, trigger: 'MANUAL' } },
    orderBy: { additionalService: { sortOrder: 'asc' } },
    select: {
      rate: true,
      // A card prices each service per level, so the service picks one level's rows.
      serviceLevelId: true,
      additionalService: { select: { id: true, name: true, defaultRate: true } },
    },
  },
  // The service levels this card actually prices. A level only has a price
  // through a route rate, so "their levels" are the ones that appear in one.
  rates: {
    where: { active: true, serviceLevel: { active: true } },
    select: { serviceLevel: { select: { id: true, name: true, sortOrder: true } } },
  },
} satisfies Prisma.RateCardSelect;

/**
 * The customer's own rate card in force on `on` (a business day), reached
 * through the link table because one card may serve many customers. Newest
 * start date first, as every other card lookup does.
 */
export function findServicesForClient(clientId: string, on: Date) {
  return prisma.rateCard.findFirst({
    where: {
      clients: { some: { clientId } },
      active: true,
      validFrom: { lte: on },
      validTo: { gte: on },
    },
    orderBy: { validFrom: 'desc' },
    select: cardServicesSelect,
  });
}

/** The Generic card in force on `on`, or null when it is inactive or out of dates. */
export function findGenericCardServices(on: Date) {
  return prisma.rateCard.findFirst({
    where: { isGeneric: true, active: true, validFrom: { lte: on }, validTo: { gte: on } },
    orderBy: { validFrom: 'desc' },
    select: cardServicesSelect,
  });
}

export function findActiveServicesByIds(ids: string[]) {
  return prisma.additionalService.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, active: true, trigger: true },
  });
}

export function findFreightItemById(id: string) {
  return prisma.freightItem.findUnique({
    where: { id },
    select: { id: true, name: true, active: true },
  });
}

/** Is this client reference already used by another order of the same client? */
export async function clientReferenceTaken(
  clientId: string,
  clientReference: string,
  exceptId?: string,
): Promise<boolean> {
  const hit = await prisma.consignment.findFirst({
    where: {
      clientId,
      clientReference,
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    select: { id: true },
  });
  return hit !== null;
}

export function findForUpdate(id: string) {
  return prisma.consignment.findUnique({
    where: { id },
    // `orderNo` is here because it is the fallback reference: clearing the
    // reference box writes the order number rather than null.
    select: {
      id: true,
      orderNo: true,
      clientId: true,
      clientReference: true,
      status: true,
      driverId: true,
      // To tell whether an edit moved a pin, which voids the stored distance.
      senderLat: true,
      senderLng: true,
      receiverLat: true,
      receiverLng: true,
    },
  });
}

/** The pins an order's billable distance is measured between, and what is stored. */
export function findDistancePins(id: string) {
  return prisma.consignment.findUnique({
    where: { id },
    select: {
      senderLat: true,
      senderLng: true,
      receiverLat: true,
      receiverLng: true,
      billableDistanceM: true,
    },
  });
}

/**
 * Store a measured distance — only if the pins are still the ones measured and
 * nothing is stored yet, so a pin moved meanwhile never inherits a stale figure.
 */
export function storeBillableDistance(
  id: string,
  pins: { senderLat: number; senderLng: number; receiverLat: number; receiverLng: number },
  metres: number,
) {
  return prisma.consignment.updateMany({
    where: { id, ...pins, billableDistanceM: null },
    data: { billableDistanceM: metres },
  });
}

export function findDriverById(id: string) {
  return prisma.driver.findUnique({
    where: { id },
    // `onShift` is here so the service can refuse work to a driver who has gone
    // home; without it the check would need a second query.
    select: { id: true, name: true, code: true, active: true, onShift: true },
  });
}

/**
 * The driver's latest fix, for the arrival geofence. Read here rather than via
 * the locations module (no new cross-module import), the same way pod does.
 */
export function findDriverFix(driverId: string) {
  return prisma.driverPosition.findUnique({
    where: { driverId },
    select: { lat: true, lng: true, accuracyM: true, recordedAt: true },
  });
}

/* ------------------------------------------------------------------- writes */

/**
 * Allocate an order number.
 *
 * Standalone rather than inside the insert transaction: the counter row is the
 * serialization point for every create of this client on this day, so the lock
 * must be held for one statement, not a whole multi-statement transaction.
 */
export function allocateOrderNo(clientId: string, clientCode: string) {
  return generateOrderNo(prisma, { clientId, clientCode });
}

/**
 * One create with nested writes — Prisma wraps it in a transaction, so the
 * order, its items and its opening audit event land atomically in one round trip.
 */
export function createConsignment(data: Prisma.ConsignmentCreateInput) {
  return prisma.consignment.create({ data, select: { id: true } });
}

/**
 * Compare-and-swap a status.
 *
 * `expected` is the status that was read; matching zero rows means something
 * else moved the order first, and the caller must fail rather than overwrite.
 */
export async function changeStatusTx(input: {
  id: string;
  expected: ConsignmentStatus;
  next: ConsignmentStatus;
  actorId: string;
  actorEmail: string;
  driverId?: string | null;
  note?: string | null;
  // Unchecked variant: the checked one hides relation FK scalars like driverId,
  // which assignment needs to set alongside the status in one statement.
  extraData?: Prisma.ConsignmentUncheckedUpdateManyInput;
  conflictMessage: string;
}) {
  await prisma.$transaction(
    async (tx) => {
      const { count } = await tx.consignment.updateMany({
        where: { id: input.id, status: input.expected },
        data: {
          status: input.next,
          lastUpdatedByUserId: input.actorId,
          ...(input.extraData ?? {}),
        },
      });

      if (count !== 1) throw AppError.conflict(input.conflictMessage);

      await tx.trackingEvent.create({
        data: {
          consignmentId: input.id,
          fromStatus: input.expected,
          toStatus: input.next,
          driverId: input.driverId ?? null,
          actorUserId: input.actorId,
          actorEmail: input.actorEmail,
          note: input.note ?? null,
        },
      });
    },
    // Prisma's 5s default is tight once the database is a region away.
    { timeout: 15_000 },
  );
}

/** Edit the record, and optionally reconcile its items by id. */
export async function updateConsignmentTx(input: {
  id: string;
  data: Prisma.ConsignmentUpdateInput;
  items?: Array<{ id?: string; columns: Prisma.ItemCreateWithoutConsignmentInput }>;
}) {
  await prisma.$transaction(
    async (tx) => {
      await tx.consignment.update({ where: { id: input.id }, data: input.data });

      if (!input.items) return;

      // Keyed diff rather than delete-all-and-recreate: item ids stay stable, so
      // anything referencing an item still resolves.
      const keepIds = input.items
        .map((i) => i.id)
        .filter((v): v is string => typeof v === 'string');

      await tx.item.deleteMany({
        where: {
          consignmentId: input.id,
          ...(keepIds.length ? { id: { notIn: keepIds } } : {}),
        },
      });

      for (const item of input.items) {
        if (item.id) {
          // Scoped by consignmentId so an id from another order cannot be hijacked.
          const { count } = await tx.item.updateMany({
            where: { id: item.id, consignmentId: input.id },
            data: item.columns,
          });
          if (count !== 1) {
            throw AppError.badRequest(`Item ${item.id} does not belong to this consignment`);
          }
        } else {
          await tx.item.create({ data: { consignmentId: input.id, ...item.columns } });
        }
      }
    },
    { timeout: 15_000 },
  );
}

/** Order numbers for a set of ids — so a bulk failure can name what it skipped. */
export function findOrderNumbers(ids: string[]) {
  return prisma.consignment.findMany({
    where: { id: { in: ids } },
    select: { id: true, orderNo: true },
  });
}

/**
 * Where to reach the person who drives for this roster entry.
 *
 * Lives here rather than being imported from the auth repository so the service
 * keeps talking to one repository, the way every other module does.
 *
 * Null is an ordinary answer, not an error: a driver may have no login yet, may
 * never have opened the app, or may have been deactivated. Assignment must
 * succeed in all three cases — the notification is the optional part.
 */
export async function findDriverPushToken(driverId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { driverId },
    select: { pushToken: true, active: true },
  });
  return user?.active ? user.pushToken : null;
}
