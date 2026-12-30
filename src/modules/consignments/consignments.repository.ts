import type { ConsignmentStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/httpError.js';
import { generateOrderNo, generateOrderNos } from '../../utils/orderNo.js';
import { dayOf, rangeEnd, rangeStart } from '../../utils/businessTime.js';
import { MAP_TAB_STATUSES } from '../../constants/mapTabs.js';
import { isBeforeStart } from '../../constants/statusFlow.js';
import type { TapEvent } from '../../utils/lateTap.js';
import { boardWhere } from '../../utils/orderBoard.js';
import { retiredScanCodes } from '../../utils/scanMatch.js';
import type { ListConsignmentsQuery } from '../../schemas/query.schema.js';
// The order's chat changes hands in the same transaction as the order.
import { syncOrderChatDriversTx } from '../chat/chat.order.repository.js';
import {
  assignNote,
  assignRefusal,
  isStartedNotCollected,
  sortOrders,
  unassignNote,
  unassignRefusal,
  type AssignableDriver,
  type BulkRefusal,
  type StandingCancellation,
  type StartedOption,
} from './consignments.assign.rules.js';
import {
  archiveProofsTx,
  LEGS,
  lockOrdersTx,
  type LockedOrder,
} from './consignments.override.repository.js';

// Defined there because a correction needs it too, and that file cannot import this one back.
export { lockOrdersTx, type LockedOrder };

/** The invoice an order is on, if any: a job is billed at most once. */
const invoiceNumberSelect = { select: { invoice: { select: { number: true } } } } as const;

/** The unfinished route an order is on. There is at most one: saving a route checks it. */
export const orderRouteSelect = {
  where: { route: { status: 'ACTIVE' } },
  select: { route: { select: { id: true, routeNo: true, routeDate: true } } },
} satisfies Prisma.Consignment$routeStopsArgs;

/** What the console calls that route by; null when the order is on none. */
export interface OrderRouteRef {
  id: string;
  routeNo: number;
  /** `YYYY-MM-DD`; null only on a route from before routes had numbers. */
  routeDate: string | null;
}

export function orderRouteOf(
  stops: readonly { route: { id: string; routeNo: number | null; routeDate: Date | null } }[],
): OrderRouteRef | null {
  const route = stops[0]?.route;
  if (!route) return null;
  return {
    id: route.id,
    routeNo: route.routeNo ?? 1,
    routeDate: route.routeDate && dayOf(route.routeDate),
  };
}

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
  // Current proofs only. The ones a correction replaced are history, and only
  // the pod module shows them.
  proofs: { where: { supersededAt: null }, orderBy: { leg: 'asc' } },
  invoiceLine: invoiceNumberSelect,
  documents: { select: { kind: true } },
  trackingEvents: {
    orderBy: { recordedAt: 'desc' },
    include: { driver: { select: { id: true, name: true } } },
  },
} satisfies Prisma.ConsignmentInclude;

export type FullConsignment = Prisma.ConsignmentGetPayload<{
  include: typeof fullInclude;
}>;

/** Slim projection for the grid — no tracking events, and of the proofs only which legs have one. */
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
  pickedUpAt: true,
  documents: { select: { kind: true } },
  createdAt: true,
  // Only to tell a new order from one somebody changed: see `isNewOrder`.
  updatedAt: true,
  client: { select: { id: true, name: true, code: true } },
  driver: { select: { id: true, name: true } },
  serviceLevel: { select: { id: true, name: true } },
  freightItem: { select: { id: true, name: true } },
  routeStops: orderRouteSelect,
  _count: { select: { services: true } },
  proofs: { where: { supersededAt: null }, orderBy: { leg: 'asc' }, select: { leg: true } },
  invoiceLine: invoiceNumberSelect,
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
  // "No driver" alone is not the dispatcher's queue: a cancelled or failed order
  // may have none either. ANDed, so it narrows an explicit `status` or `tab`.
  if (q.unassigned === 'true') {
    where.driverId = null;
    where.AND = [{ status: 'UNASSIGNED' }];
  }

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

  // Always ANDed: a board has a status and a deadline of its own, and must narrow the
  // filters beside it, never replace one.
  if (q.board) where.AND = [where.AND ?? [], boardWhere(q.board)].flat();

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
  orderBy: Prisma.ConsignmentFindManyArgs['orderBy'],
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
): Promise<StandingCancellation | null> {
  return prisma.consignmentNote.findFirst({
    where: { consignmentId, kind: 'CANCELLATION', withdrawnAt: null, retractedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, authorName: true },
  });
}

/** The same for many orders at once, by order id. Orders without one are not in the map. */
export async function findStandingCancellationsTx(
  tx: Prisma.TransactionClient,
  consignmentIds: readonly string[],
): Promise<Map<string, StandingCancellation>> {
  const notes = await tx.consignmentNote.findMany({
    where: {
      consignmentId: { in: [...consignmentIds] },
      kind: 'CANCELLATION',
      withdrawnAt: null,
      retractedAt: null,
    },
    select: { consignmentId: true, createdAt: true, authorName: true },
  });
  return new Map(notes.map(({ consignmentId, ...note }) => [consignmentId, note]));
}

export function findClientById(id: string) {
  return prisma.client.findUnique({
    select: { id: true, name: true, code: true, active: true },
    where: { id },
  });
}

/* What new orders are checked against: one read each, for one order or a whole import. */

export function findClientsByIds(ids: string[]) {
  return prisma.client.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, code: true, active: true },
  });
}

export function findServiceLevelsByIds(ids: string[]) {
  return prisma.serviceLevel.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, active: true },
  });
}

export function findFreightItemsByIds(ids: string[]) {
  return prisma.freightItem.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, active: true },
  });
}

/** The accessorials already on an order, which an edit may keep even once retired. */
export async function findServiceIds(consignmentId: string): Promise<string[]> {
  const rows = await prisma.consignmentService.findMany({
    where: { consignmentId },
    select: { additionalServiceId: true },
  });
  return rows.map((r) => r.additionalServiceId);
}

/** Who signs the Ops Log note an edit leaves: display name and role, from our own users table. */
export function findNoteAuthor(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true, role: true },
  });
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

/** The orders that already use any of these External IDs, each within its own customer. */
export async function findReferenceHolders(
  wanted: { clientId: string; clientReference: string }[],
) {
  const byClient = new Map<string, string[]>();
  for (const { clientId, clientReference } of wanted) {
    byClient.set(clientId, [...(byClient.get(clientId) ?? []), clientReference]);
  }
  if (byClient.size === 0) return [];
  return prisma.consignment.findMany({
    where: {
      OR: [...byClient].map(([clientId, list]) => ({ clientId, clientReference: { in: list } })),
    },
    select: { id: true, orderNo: true, clientId: true, clientReference: true, importKey: true },
  });
}

/** The orders these import keys already made, by key. */
export async function findByImportKeys(
  keys: string[],
): Promise<Map<string, { id: string; orderNo: string }>> {
  if (keys.length === 0) return new Map();
  const rows = await prisma.consignment.findMany({
    where: { importKey: { in: keys } },
    select: { id: true, orderNo: true, importKey: true },
  });
  return new Map(rows.map(({ importKey, ...order }) => [importKey as string, order]));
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
      // To tell whether an edit changes the level: a retired one may stay.
      serviceLevelId: true,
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
 *
 * Raw on purpose: `updatedAt` stays as it was, because nobody changed the order, and
 * a new order would otherwise stop being new seconds after it was logged.
 */
export async function storeBillableDistance(
  id: string,
  pins: { senderLat: number; senderLng: number; receiverLat: number; receiverLng: number },
  metres: number,
): Promise<{ count: number }> {
  const count = await prisma.$executeRaw`
    UPDATE consignments SET "billableDistanceM" = ${metres}::int
    WHERE id = ${id} AND "billableDistanceM" IS NULL
      AND "senderLat" = ${pins.senderLat}::float8 AND "senderLng" = ${pins.senderLng}::float8
      AND "receiverLat" = ${pins.receiverLat}::float8 AND "receiverLng" = ${pins.receiverLng}::float8
  `;
  return { count };
}

export function findDriverById(id: string) {
  return prisma.driver.findUnique({
    where: { id },
    // `onShift` is here so the service can refuse work to a driver who has gone
    // home; without it the check would need a second query.
    select: { id: true, name: true, code: true, active: true, onShift: true },
  });
}

const fixSelect = {
  lat: true,
  lng: true,
  accuracyM: true,
  recordedAt: true,
} satisfies Prisma.DriverPositionSelect;

export type DriverFix = Prisma.DriverPositionGetPayload<{ select: typeof fixSelect }>;

/**
 * The driver's latest fix, for the arrival geofence. Read here rather than via
 * the locations module (no new cross-module import), the same way pod does.
 */
export function findDriverFix(driverId: string): Promise<DriverFix | null> {
  return prisma.driverPosition.findUnique({ where: { driverId }, select: fixSelect });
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

/** The same for many orders of one client: an unbroken run, in one statement. */
export function allocateOrderNos(clientId: string, clientCode: string, count: number) {
  return generateOrderNos(prisma, { clientId, clientCode, count });
}

/**
 * One create with nested writes — Prisma wraps it in a transaction, so the
 * order, its items and its opening audit event land atomically in one round trip.
 */
export function createConsignment(data: Prisma.ConsignmentUncheckedCreateInput) {
  return prisma.consignment.create({ data, select: { id: true } });
}

export interface NewOrder {
  columns: Prisma.ConsignmentCreateManyInput;
  items: Prisma.ItemCreateManyConsignmentInput[];
  serviceIds: string[];
}

/**
 * Many new orders with their items, services and opening audit event, all or
 * nothing. One statement per table, however many orders. Answers the ids by order
 * number, because an INSERT does not promise to return its rows in order.
 */
export function createConsignments(
  orders: NewOrder[],
  opening: Prisma.TrackingEventCreateManyConsignmentInput,
): Promise<Map<string, string>> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.consignment.createManyAndReturn({
        data: orders.map((o) => o.columns),
        select: { id: true, orderNo: true },
      });
      const idOf = new Map(rows.map((r) => [r.orderNo, r.id]));
      const saved = orders.map((o) => ({ ...o, id: idOf.get(o.columns.orderNo) as string }));

      await tx.item.createMany({
        data: saved.flatMap((o) => o.items.map((item) => ({ ...item, consignmentId: o.id }))),
      });
      const services = saved.flatMap((o) =>
        o.serviceIds.map((additionalServiceId) => ({ consignmentId: o.id, additionalServiceId })),
      );
      if (services.length > 0) await tx.consignmentService.createMany({ data: services });
      await tx.trackingEvent.createMany({
        data: saved.map((o) => ({ ...opening, consignmentId: o.id })),
      });

      return idOf;
    },
    { timeout: 15_000 },
  );
}

/**
 * Compare-and-swap a status.
 *
 * `expected` and `expectedDriverId` are what was read; matching zero rows means
 * something else moved the order first, and the caller must fail rather than
 * overwrite. The driver counts too: dispatch can give an order to someone else
 * without changing its status.
 */
export async function changeStatusTx(input: {
  id: string;
  expected: ConsignmentStatus;
  expectedDriverId: string | null;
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
        where: { id: input.id, status: input.expected, driverId: input.expectedDriverId },
        data: {
          status: input.next,
          lastUpdatedByUserId: input.actorId,
          ...(input.extraData ?? {}),
        },
      });

      if (count !== 1) throw AppError.conflict(input.conflictMessage);
      if (input.extraData?.driverId !== undefined) {
        const before = { id: input.id, driverId: input.expectedDriverId };
        await syncOrderChatDriversTx(tx, [before], input.actorId);
      }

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

/* ------------------------------------------------- many orders in one step */

/*
 * A bulk action is one transaction with a fixed number of statements, however many
 * orders it covers. Each one locks first and decides after, so nobody can change an
 * order between the check and the write.
 *
 * Lock order, here and in `routes`: driver, then orders by id, then routes by id.
 */

/** Long enough to wait out another bulk action over the same orders. */
const BULK_TX = { timeout: 30_000 } as const;

interface BulkActor {
  actorId: string;
  actorEmail: string;
}

/** One order's part of a step taken by many. */
export interface StatusRow {
  id: string;
  /** What the lock found it at; for a step added afterwards, the one before it. */
  from: ConsignmentStatus;
  /** Whose step it is on the timeline; for an order taken away, the driver who lost it. */
  driverId: string | null;
  /**
   * When it happened. Taken after the lock, or it could be dated before what it waited
   * for; for a step a phone sends late, the time of the tap (`tapTime`).
   */
  at: Date;
  note?: string | null;
  /**
   * Dispatch did this to work already begun. It is what tells a proof still waiting
   * on the old driver's phone from one sent for a stop they never reached.
   */
  isOverride?: boolean;
}

/**
 * Move any number of LOCKED orders to one status: one UPDATE, one INSERT.
 *
 * `data` is what else changes, the same for all of them. A new driver goes in there,
 * because status and driver have to change in one statement (constraints.sql); the caller
 * then moves the orders' chats too (`syncOrderChatDriversTx`).
 */
export async function changeStatusManyTx(
  tx: Prisma.TransactionClient,
  input: BulkActor & {
    next: ConsignmentStatus;
    rows: readonly StatusRow[];
    data?: Prisma.ConsignmentUncheckedUpdateManyInput;
  },
): Promise<void> {
  const { next, rows, actorId, actorEmail } = input;
  if (rows.length === 0) return;

  // Not raw SQL: that would leave `updatedAt` behind.
  const { count } = await tx.consignment.updateMany({
    where: { id: { in: rows.map((r) => r.id) } },
    data: { ...input.data, status: next, lastUpdatedByUserId: actorId },
  });
  // Under the lock this cannot happen, so it is a fault here and not a conflict.
  if (count !== rows.length) {
    throw new Error(`Moved ${count} of ${rows.length} orders to ${next}`);
  }

  await insertStepsTx(tx, input);
}

/** Write one step on the timeline of any number of orders. By itself it moves nothing. */
async function insertStepsTx(
  tx: Prisma.TransactionClient,
  input: BulkActor & { next: ConsignmentStatus; rows: readonly StatusRow[] },
): Promise<void> {
  const { next, rows, actorId, actorEmail } = input;
  if (rows.length === 0) return;
  await tx.trackingEvent.createMany({
    data: rows.map((r) => ({
      consignmentId: r.id,
      fromStatus: r.from,
      toStatus: next,
      driverId: r.driverId,
      actorUserId: actorId,
      actorEmail,
      note: r.note ?? null,
      isOverride: r.isOverride ?? false,
      recordedAt: r.at,
    })),
  });
}

/**
 * Lock a driver and read whether they can take work. They stay as read until the
 * transaction ends: clocking off waits.
 *
 * NO KEY UPDATE, not UPDATE: every event and proof the driver's own phone sends
 * refers to this row, and a full lock would hold those up too.
 */
export async function lockDriverTx(
  tx: Prisma.TransactionClient,
  driverId: string,
): Promise<AssignableDriver | null> {
  const [driver] = await tx.$queryRaw<AssignableDriver[]>`
    SELECT id, name, active, "onShift" FROM drivers WHERE id = ${driverId} FOR NO KEY UPDATE
  `;
  return driver ?? null;
}

/** An order that changed hands. */
export interface MovedOrder {
  id: string;
  orderNo: string;
  clientReference: string | null;
  /** Who had it before; null when nobody did. */
  previousDriverId: string | null;
}

const movedOrder = ({ id, orderNo, clientReference, driverId }: LockedOrder): MovedOrder => ({
  id,
  orderNo,
  clientReference,
  previousDriverId: driverId,
});

/** The drivers these orders are with, by id. */
async function holdersTx(tx: Prisma.TransactionClient, orders: readonly LockedOrder[]) {
  const ids = new Set(orders.flatMap((o) => o.driverId ?? []));
  if (ids.size === 0) return new Map<string, { id: string; name: string }>();
  const drivers = await tx.driver.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, name: true },
  });
  return new Map(drivers.map((d) => [d.id, d]));
}

/**
 * Give any number of orders to one driver, inside the caller's transaction. Refusals
 * are returned, never thrown; a caller that wants all or nothing throws on them.
 *
 * With `startedToo` an order already begun comes along and starts again at Assigned,
 * also when it stays with the same driver: the arrival at the old pickup is forgotten,
 * or the next one would be billed its waiting, and paper signed there no longer counts.
 */
export async function assignOrdersTx(
  tx: Prisma.TransactionClient,
  input: BulkActor &
    StartedOption & { ids: readonly string[]; driver: AssignableDriver | null; note?: string },
): Promise<{ assigned: MovedOrder[]; refused: BulkRefusal[] }> {
  const { ids, driver, note, startedToo, actorId, actorEmail } = input;

  const locked = await lockOrdersTx(tx, ids);
  const standing = await findStandingCancellationsTx(tx, ids);
  const { accepted, refused } = sortOrders(ids, locked, (order) =>
    assignRefusal(order, driver, standing.get(order.id) ?? null, { startedToo }),
  );
  // Without a driver every order was refused above.
  if (!driver || accepted.length === 0) return { assigned: [], refused };

  const holders = await holdersTx(tx, accepted);
  const at = new Date();
  const move = (orders: LockedOrder[], data: Prisma.ConsignmentUncheckedUpdateManyInput) =>
    changeStatusManyTx(tx, {
      next: 'ASSIGNED',
      rows: orders.map((o) => ({
        id: o.id,
        from: o.status,
        driverId: driver.id,
        at,
        note: assignNote(holders.get(o.driverId ?? '') ?? null, driver, note),
        isOverride: isStartedNotCollected(o.status),
      })),
      data: { driverId: driver.id, ...data },
      actorId,
      actorEmail,
    });

  // Apart, because only an order that had no driver is assigned from now.
  await move(accepted.filter((o) => o.status === 'UNASSIGNED'), { assignedAt: at });
  await move(accepted.filter((o) => o.status !== 'UNASSIGNED'), { pickedUpAt: null, deliveredAt: null });
  await syncOrderChatDriversTx(tx, accepted, actorId);
  await archiveStartedTx(tx, accepted, assignNote(null, driver, note), at);

  return { assigned: accepted.map(movedOrder), refused };
}

/**
 * Take any number of orders off their drivers and back to the queue. The mirror of
 * `assignOrdersTx`; `startedToo` is for cancelling a route.
 */
export async function unassignOrdersTx(
  tx: Prisma.TransactionClient,
  input: BulkActor & StartedOption & { ids: readonly string[]; note?: string },
): Promise<{ unassigned: MovedOrder[]; refused: BulkRefusal[] }> {
  const { ids, note, startedToo, actorId, actorEmail } = input;

  const { accepted, refused } = sortOrders(ids, await lockOrdersTx(tx, ids), (order) =>
    unassignRefusal(order, { startedToo }),
  );
  if (accepted.length === 0) return { unassigned: [], refused };

  const holders = await holdersTx(tx, accepted);
  const at = new Date();
  await changeStatusManyTx(tx, {
    next: 'UNASSIGNED',
    rows: accepted.map((o) => ({
      id: o.id,
      from: o.status,
      driverId: o.driverId,
      at,
      note: unassignNote(holders.get(o.driverId ?? '') ?? null, note),
      isOverride: isStartedNotCollected(o.status),
    })),
    data: { driverId: null, assignedAt: null, pickedUpAt: null, deliveredAt: null },
    actorId,
    actorEmail,
  });
  await syncOrderChatDriversTx(tx, accepted, actorId);
  await archiveStartedTx(tx, accepted, note ?? 'Order taken off its driver', at);

  return { unassigned: accepted.map(movedOrder), refused };
}

/** Paper signed on the visit that no longer counts must not let the next driver past the stop. */
function archiveStartedTx(
  tx: Prisma.TransactionClient,
  orders: readonly LockedOrder[],
  reason: string,
  at: Date,
): Promise<void> {
  const started = orders.filter((o) => isStartedNotCollected(o.status)).map((o) => o.id);
  return archiveProofsTx(tx, started, LEGS, reason, at);
}

/** Bulk assign: `assignOrdersTx` as a transaction of its own. */
export function assignOrders(
  input: BulkActor & { ids: readonly string[]; driverId: string; note?: string },
) {
  const { driverId, ...rest } = input;
  return prisma.$transaction(
    async (tx) => assignOrdersTx(tx, { ...rest, driver: await lockDriverTx(tx, driverId) }),
    BULK_TX,
  );
}

/** Bulk unassign: `unassignOrdersTx` as a transaction of its own. */
export function unassignOrders(input: BulkActor & { ids: readonly string[] }) {
  return prisma.$transaction((tx) => unassignOrdersTx(tx, input), BULK_TX);
}

export interface ReceiverPin {
  id: string;
  lat: number;
  lng: number;
  province?: string;
  postcode?: string;
}

/**
 * Give each of these orders its delivery pin, only where there is none: one a person
 * set stands, also when they set it while this waited for the order. Answers the ids
 * that took theirs. One UPDATE, so one change signal; raw, because every order gets
 * values of its own. `updatedAt` stays as it was: this is the end of the import that
 * made the order, and an imported order is still new after it.
 */
export function fillReceiverPins(pins: ReceiverPin[], actorId: string): Promise<string[]> {
  return prisma.$transaction(async (tx) => {
    await lockOrdersTx(tx, pins.map((p) => p.id));
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE consignments c SET
        "receiverLat" = p.lat,
        "receiverLng" = p.lng,
        "receiverProvince" = COALESCE(NULLIF(c."receiverProvince", ''), NULLIF(p.province, '')),
        "receiverPostcode" = COALESCE(NULLIF(c."receiverPostcode", ''), NULLIF(p.postcode, '')),
        "lastUpdatedByUserId" = ${actorId}
      FROM jsonb_to_recordset(${JSON.stringify(pins)}::jsonb)
        AS p(id text, lat float8, lng float8, province text, postcode text)
      WHERE c.id = p.id AND (c."receiverLat" IS NULL OR c."receiverLng" IS NULL)
      RETURNING c.id
    `;
    return rows.map((r) => r.id);
  }, BULK_TX);
}

const stopPinSelect = {
  id: true,
  senderLat: true,
  senderLng: true,
  receiverLat: true,
  receiverLng: true,
} satisfies Prisma.ConsignmentSelect;

/** An order as a manual step is judged: what it is now, and where its two stops are. */
export type StepOrder = LockedOrder &
  Prisma.ConsignmentGetPayload<{ select: typeof stopPinSelect }>;

export interface StepFacts {
  /** By order id. An id that does not exist is not in it. */
  orders: Map<string, StepOrder>;
  /** Where each of their drivers is now, by driver id. */
  fixes: Map<string, DriverFix>;
  /** What each has been through, by order id. Empty unless asked for (`withEvents`). */
  events: Map<string, TapEvent[]>;
  /** The moment of the step, taken after the lock. */
  at: Date;
}

/** What these orders have been through, for judging a step that was taken a while ago. */
async function eventsOfTx(tx: Prisma.TransactionClient, ids: string[]) {
  const events = await tx.trackingEvent.findMany({
    where: { consignmentId: { in: ids } },
    select: {
      consignmentId: true,
      fromStatus: true,
      toStatus: true,
      driverId: true,
      isOverride: true,
      recordedAt: true,
    },
  });
  const byOrder = new Map<string, TapEvent[]>(ids.map((id) => [id, []]));
  for (const { consignmentId, ...event } of events) byOrder.get(consignmentId)!.push(event);
  return byOrder;
}

/**
 * One manual step for many orders. `judge` decides on facts read under the lock and
 * says which orders move and what to answer; it must return its refusals, because
 * anything it throws undoes the whole step.
 *
 * `missed` are steps that did happen, on orders dispatch had moved past them before the
 * phone could say so: they go on the timeline, and move nothing.
 */
export function changeStatusMany<T>(
  input: BulkActor & {
    ids: readonly string[];
    next: ConsignmentStatus;
    withEvents?: boolean;
    judge: (facts: StepFacts) => { rows: StatusRow[]; missed?: StatusRow[]; answer: T };
  },
): Promise<T> {
  const { next, judge, actorId, actorEmail } = input;

  return prisma.$transaction(async (tx) => {
    const locked = await lockOrdersTx(tx, input.ids);
    const at = new Date();

    const pins = await tx.consignment.findMany({
      where: { id: { in: locked.map((o) => o.id) } },
      select: stopPinSelect,
    });
    const pinsOf = new Map(pins.map((p) => [p.id, p]));
    const positions = await tx.driverPosition.findMany({
      where: { driverId: { in: [...new Set(locked.flatMap((o) => o.driverId ?? []))] } },
      select: { driverId: true, ...fixSelect },
    });

    const events = input.withEvents ? await eventsOfTx(tx, locked.map((o) => o.id)) : new Map();

    const { rows, missed = [], answer } = judge({
      orders: new Map(
        locked.flatMap((o) => {
          const stops = pinsOf.get(o.id);
          return stops ? [[o.id, { ...o, ...stops }] as const] : [];
        }),
      ),
      fixes: new Map(positions.map(({ driverId, ...fix }) => [driverId, fix])),
      events,
      at,
    });
    await changeStatusManyTx(tx, { next, rows, actorId, actorEmail });
    await insertStepsTx(tx, { next, rows: missed, actorId, actorEmail });
    return answer;
  }, BULK_TX);
}

/** Everything `updateConsignment` can change, readable: names rather than ids. */
const editSnapshotSelect = {
  // Never change here; needed to tell which barcodes the edit takes away.
  orderNo: true,
  formerScanCodes: true,
  clientReference: true,
  priority: true,
  taskType: true,
  senderName: true,
  senderPhone: true,
  senderEmail: true,
  senderLine1: true,
  senderCity: true,
  senderProvince: true,
  senderPostcode: true,
  senderInstructions: true,
  senderLat: true,
  senderLng: true,
  receiverName: true,
  receiverPhone: true,
  receiverEmail: true,
  receiverLine1: true,
  receiverCity: true,
  receiverProvince: true,
  receiverPostcode: true,
  receiverNotes: true,
  receiverLat: true,
  receiverLng: true,
  pickupAfter: true,
  pickupBefore: true,
  deliverAfter: true,
  deliverBefore: true,
  generalNote: true,
  driver: { select: { id: true, name: true } },
  client: { select: { name: true, code: true } },
  serviceLevel: { select: { name: true } },
  freightItem: { select: { name: true } },
  services: {
    orderBy: { additionalService: { sortOrder: 'asc' } },
    select: { additionalService: { select: { id: true, name: true } } },
  },
  items: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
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
} satisfies Prisma.ConsignmentSelect;

export type EditSnapshot = Prisma.ConsignmentGetPayload<{ select: typeof editSnapshotSelect }>;

export interface UpdateConsignmentTxResult {
  /** The status and driver the edit was actually applied under. */
  status: ConsignmentStatus;
  driverId: string | null;
  /** True when the edit changed something on a started order and was logged. */
  logged: boolean;
}

/**
 * Edit the record, and optionally reconcile its items by id and replace its
 * accessorials.
 *
 * The order row is locked first and its status read again under that lock, because
 * a driver may start the run while the operator is still typing: `guard` sees the
 * status the edit is really applied under and may throw to refuse it.
 *
 * Once the run has started, the edit and its Ops Log note are one transaction:
 * `noteFor` compares the order before and after the write, and null means nothing
 * changed, so nothing is logged.
 *
 * The barcodes it takes away are kept with the order (`retiredScanCodes`) as soon as it
 * has a driver: without signal he may have begun, and scanned it, unknown to the server.
 */
export async function updateConsignmentTx(input: {
  id: string;
  data: Prisma.ConsignmentUpdateInput;
  items?: Array<{ id?: string; columns: Prisma.ItemCreateWithoutConsignmentInput }>;
  /** Null leaves them alone; an empty array removes every one. */
  serviceIds: string[] | null;
  guard: (status: ConsignmentStatus) => void;
  noteFor: (
    status: ConsignmentStatus,
    before: EditSnapshot,
    after: EditSnapshot,
  ) => Omit<Prisma.ConsignmentNoteUncheckedCreateInput, 'consignmentId'> | null;
}): Promise<UpdateConsignmentTxResult> {
  const { id } = input;

  return prisma.$transaction(
    async (tx) => {
      const [locked] = await tx.$queryRaw<
        { status: ConsignmentStatus; driverId: string | null }[]
      >`SELECT status::text AS status, "driverId" FROM consignments WHERE id = ${id} FOR UPDATE`;
      if (!locked) throw AppError.notFound('Consignment not found');
      input.guard(locked.status);

      // The invoice is addressed to its customer, so an order on one cannot move to
      // another. Checked under the lock, which also holds off a new invoice line.
      if (input.data.client) {
        const line = await tx.invoiceLine.findUnique({
          where: { consignmentId: id },
          select: invoiceNumberSelect.select,
        });
        if (line) {
          throw new AppError(
            409,
            'ON_INVOICE',
            `This order is on invoice ${line.invoice.number}, so its customer cannot change`,
          );
        }
      }

      const snapshot = () =>
        tx.consignment.findUniqueOrThrow({ where: { id }, select: editSnapshotSelect });
      const started = !isBeforeStart(locked.status);
      const before = started || locked.driverId ? await snapshot() : null;

      await tx.consignment.update({ where: { id }, data: input.data });

      if (input.items) {
        // Keyed diff rather than delete-all-and-recreate: item ids stay stable, so
        // anything referencing an item still resolves.
        const keepIds = input.items
          .map((i) => i.id)
          .filter((v): v is string => typeof v === 'string');

        await tx.item.deleteMany({
          where: {
            consignmentId: id,
            ...(keepIds.length ? { id: { notIn: keepIds } } : {}),
          },
        });

        for (const item of input.items) {
          if (item.id) {
            // Scoped by consignmentId so an id from another order cannot be hijacked.
            const { count } = await tx.item.updateMany({
              where: { id: item.id, consignmentId: id },
              data: item.columns,
            });
            if (count !== 1) {
              throw AppError.badRequest(`Item ${item.id} does not belong to this consignment`);
            }
          } else {
            await tx.item.create({ data: { consignmentId: id, ...item.columns } });
          }
        }
      }

      // Delete-then-insert rather than a diff: the form hands back the whole
      // tick-list, so working out which boxes changed would be effort spent to
      // arrive at the same rows.
      if (input.serviceIds) {
        await tx.consignmentService.deleteMany({ where: { consignmentId: id } });
        await tx.consignmentService.createMany({
          data: input.serviceIds.map((additionalServiceId) => ({
            consignmentId: id,
            additionalServiceId,
          })),
          skipDuplicates: true,
        });
      }

      const { status, driverId } = locked;
      if (!before) return { status, driverId, logged: false };

      const after = await snapshot();
      const retired = retiredScanCodes(before, after);
      if (retired.length > 0) {
        await tx.consignment.update({
          where: { id },
          data: { formerScanCodes: { push: retired } },
          select: { id: true },
        });
      }

      const note = started ? input.noteFor(status, before, after) : null;
      if (note) await tx.consignmentNote.create({ data: { consignmentId: id, ...note } });

      return { status, driverId, logged: note !== null };
    },
    { timeout: 15_000 },
  );
}

/** Both numbers of each order — so a bulk failure can name what it skipped. */
export function findOrderNumbers(ids: string[]) {
  return prisma.consignment.findMany({
    where: { id: { in: ids } },
    select: { id: true, orderNo: true, clientReference: true },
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
