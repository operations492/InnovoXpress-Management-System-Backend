import type { Prisma } from '@prisma/client';
import { ConsignmentStatus } from '@prisma/client';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';
import {
  ARRIVAL_RADIUS_M,
  arrivalVerdict,
  formatDistance,
  haversineMetres,
  plottable,
} from '../../utils/geo.js';
import { buildPageMeta, paginate } from '../../utils/pagination.js';
import { STATUS_LABELS } from '../../constants/enums.js';
import { canTransition, isEditable } from '../../constants/statusFlow.js';
import type { AssignDriverInput } from '../../schemas/assignment.schema.js';
import type { BulkAssignInput } from '../../schemas/bulkAssign.schema.js';
import type {
  BulkUnassignInput,
  ChangeStatusInput,
  CreateConsignmentInput,
  ItemInput,
  StatusBulkInput,
  UpdateConsignmentInput,
} from '../../schemas/consignment.schema.js';
import { createConsignmentSchema } from '../../schemas/consignment.schema.js';
import type { ListConsignmentsQuery } from '../../schemas/query.schema.js';
import { sendPush } from '../../utils/push.js';
import { businessDate, businessToday, zonedParts } from '../../utils/businessTime.js';
import * as repo from './consignments.repository.js';
import { refreshBillableDistance, refreshBillableDistances } from './consignments.distance.js';
// The one link into `routes`: an order that leaves a driver must leave their
// planned route too. It never throws, so it cannot fail an (un)assignment.
import { dropStopsForOrders } from '../routes/routes.service.js';

export interface Actor {
  id: string;
  email: string;
  /** Our role (`driver` / `operator` / `admin`); only the arrival geofence reads it. */
  role?: string;
}

// ---------------------------------------------------------------------------
// mapping helpers
// ---------------------------------------------------------------------------

function num(d: Prisma.Decimal | null): number | null {
  return d === null ? null : Number(d);
}

function senderColumns(s: CreateConsignmentInput['sender']) {
  return {
    senderName: s.name,
    senderPhone: s.phone ?? null,
    senderEmail: s.email ?? null,
    senderLine1: s.line1,
    senderProvince: s.province ?? null,
    senderCity: s.city,
    senderPostcode: s.postcode ?? null,
    senderInstructions: s.instructions ?? null,
    senderLat: s.lat ?? null,
    senderLng: s.lng ?? null,
  };
}

function receiverColumns(r: CreateConsignmentInput['receiver']) {
  return {
    receiverName: r.name,
    receiverPhone: r.phone ?? null,
    receiverEmail: r.email ?? null,
    receiverLine1: r.line1,
    receiverProvince: r.province ?? null,
    receiverCity: r.city,
    receiverPostcode: r.postcode ?? null,
    receiverNotes: r.notes ?? null,
    receiverLat: r.lat ?? null,
    receiverLng: r.lng ?? null,
  };
}

function itemColumns(i: ItemInput) {
  return {
    barcode: i.barcode ?? null,
    description: i.description,
    qty: i.qty,
    weightLb: i.weightLb ?? null,
    lengthIn: i.lengthIn ?? null,
    widthIn: i.widthIn ?? null,
    heightIn: i.heightIn ?? null,
  };
}

const CUBIC_INCHES_PER_CUBIC_METRE = 61_023.744;

type ItemDims = {
  lengthIn: Prisma.Decimal | null;
  widthIn: Prisma.Decimal | null;
  heightIn: Prisma.Decimal | null;
};

/**
 * Cubic volume of one line in cubic metres, or null when any dimension is
 * missing. Derived on every read rather than stored, so it can never disagree
 * with the dimensions it comes from. Four decimals, matching the clients' sheets.
 */
function cubicOf(i: ItemDims): number | null {
  if (i.lengthIn === null || i.widthIn === null || i.heightIn === null) return null;
  const cubicInches = Number(i.lengthIn) * Number(i.widthIn) * Number(i.heightIn);
  return Number((cubicInches / CUBIC_INCHES_PER_CUBIC_METRE).toFixed(4));
}

/**
 * `weightLb` is the weight of the whole line, not a per-unit weight, so the
 * order total is a plain sum and is NOT multiplied by qty. Cubic likewise.
 */
function totalsOf(items: Array<{ qty: number; weightLb: Prisma.Decimal | null } & ItemDims>) {
  return {
    itemCount: items.length,
    totalQty: items.reduce((sum, i) => sum + i.qty, 0),
    totalWeightLb: Number(
      items.reduce((sum, i) => sum + (i.weightLb === null ? 0 : Number(i.weightLb)), 0).toFixed(3),
    ),
    totalCubic: Number(items.reduce((sum, i) => sum + (cubicOf(i) ?? 0), 0).toFixed(4)),
  };
}

/**
 * Resolve a service-level id to a connectable row, or explain why not. Retired
 * levels are refused for new work the same way an inactive client is.
 */
async function resolveServiceLevel(id: string) {
  const level = await repo.findServiceLevelById(id);
  if (!level) throw AppError.badRequest('Unknown service level');
  if (!level.active) throw AppError.badRequest(`Service level "${level.name}" is no longer offered`);
  return level;
}

/**
 * Unlike the service level, an inactive freight item is accepted.
 *
 * Retiring a freight type must not block logging an order that genuinely
 * contains one; the rate card decides what it costs, and a retired type simply
 * stops being offered in new dropdowns.
 */
/**
 * Check every ticked charge before any of them is stored.
 *
 * Two refusals, for different reasons. An inactive charge is a retired one
 * nobody should be attaching to new work. An AFTER_HOURS charge is decided by
 * the system from the requested times, so letting an operator tick it by hand
 * would let the two disagree about the same job.
 */
async function resolveServices(ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];

  const found = await repo.findActiveServicesByIds(unique);
  if (found.length !== unique.length) {
    throw AppError.badRequest('One of those additional services does not exist');
  }

  const retired = found.find((s) => !s.active);
  if (retired) {
    throw AppError.badRequest(`"${retired.name}" is no longer offered`);
  }

  const automatic = found.find((s) => s.trigger !== 'MANUAL');
  if (automatic) {
    throw AppError.badRequest(`"${automatic.name}" is added by the system and cannot be ticked`);
  }

  return unique;
}

/**
 * Who an order belongs to: always a real, existing, active customer. There is
 * no walk-in and no fallback account — a customer who is not on file yet is
 * added first (POST /api/clients/quick) and then picked, so the company keeps
 * a record of everyone it deals with.
 */
async function resolveClient(clientId: string) {
  const client = await repo.findClientById(clientId);
  if (!client) {
    throw AppError.badRequest('Unknown customer — pick one from the list, or add a new one');
  }
  if (!client.active) {
    throw AppError.badRequest(`Customer "${client.name}" is inactive — pick an active customer`);
  }
  return client;
}

async function resolveFreightItem(id: string) {
  const item = await repo.findFreightItemById(id);
  if (!item) throw AppError.badRequest('Unknown freight item');
  return item;
}

function toSummary(row: repo.SummaryRow) {
  return {
    id: row.id,
    orderNo: row.orderNo,
    clientReference: row.clientReference,
    client: row.client,
    driver: row.driver,
    serviceLevel: row.serviceLevel,
    freightItem: row.freightItem,
    // A count, not the names: the grid shows a chip, and pulling every name
    // for every row would cost a join per page to render "2".
    additionalServiceCount: row._count.services,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status],
    priority: row.priority,
    taskType: row.taskType,
    senderName: row.senderName,
    senderLine1: row.senderLine1,
    senderCity: row.senderCity,
    senderProvince: row.senderProvince,
    senderLat: row.senderLat,
    senderLng: row.senderLng,
    receiverName: row.receiverName,
    receiverLine1: row.receiverLine1,
    receiverCity: row.receiverCity,
    receiverProvince: row.receiverProvince,
    receiverLat: row.receiverLat,
    receiverLng: row.receiverLng,
    pickupAfter: row.pickupAfter,
    pickupBefore: row.pickupBefore,
    deliverAfter: row.deliverAfter,
    deliverBefore: row.deliverBefore,
    generalNote: row.generalNote,
    hasReleaseLetter: row.documents.some((d) => d.kind === 'RELEASE_LETTER'),
    createdAt: row.createdAt,
    ...totalsOf(row.items),
  };
}

function toDetail(c: repo.FullConsignment) {
  return {
    id: c.id,
    orderNo: c.orderNo,
    clientReference: c.clientReference,
    client: c.client,
    driver: c.driver,
    serviceLevel: c.serviceLevel,
    freightItem: c.freightItem,
    additionalServices: c.services.map((s) => s.additionalService),
    status: c.status,
    statusLabel: STATUS_LABELS[c.status],
    priority: c.priority,
    taskType: c.taskType,
    sender: {
      name: c.senderName,
      phone: c.senderPhone,
      email: c.senderEmail,
      line1: c.senderLine1,
      province: c.senderProvince,
      city: c.senderCity,
      postcode: c.senderPostcode,
      instructions: c.senderInstructions,
      lat: c.senderLat,
      lng: c.senderLng,
    },
    receiver: {
      name: c.receiverName,
      phone: c.receiverPhone,
      email: c.receiverEmail,
      line1: c.receiverLine1,
      province: c.receiverProvince,
      city: c.receiverCity,
      postcode: c.receiverPostcode,
      notes: c.receiverNotes,
      lat: c.receiverLat,
      lng: c.receiverLng,
    },
    // Measured once when the order is logged (or a pin moves), driving route avoiding tolls; null until then.
    billableDistanceKm: c.billableDistanceM === null ? null : Math.round(c.billableDistanceM / 10) / 100,
    pickupAfter: c.pickupAfter,
    pickupBefore: c.pickupBefore,
    deliverAfter: c.deliverAfter,
    deliverBefore: c.deliverBefore,
    assignedAt: c.assignedAt,
    pickedUpAt: c.pickedUpAt,
    deliveredAt: c.deliveredAt,
    generalNote: c.generalNote,
    hasReleaseLetter: c.documents.some((d) => d.kind === 'RELEASE_LETTER'),
    items: c.items.map((i) => ({
      id: i.id,
      barcode: i.barcode,
      description: i.description,
      qty: i.qty,
      weightLb: num(i.weightLb),
      lengthIn: num(i.lengthIn),
      widthIn: num(i.widthIn),
      heightIn: num(i.heightIn),
      cubic: cubicOf(i),
    })),
    totals: totalsOf(c.items),
    proofs: c.proofs.map((p) => ({
      leg: p.leg,
      capturedAt: p.capturedAt,
      photoBytes: p.photoBytes,
      signatureBytes: p.signatureBytes,
    })),
    timeline: c.trackingEvents.map((e) => ({
      id: e.id,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      fromStatusLabel: e.fromStatus ? STATUS_LABELS[e.fromStatus] : null,
      toStatusLabel: STATUS_LABELS[e.toStatus],
      driver: e.driver,
      actorEmail: e.actorEmail,
      note: e.note,
      recordedAt: e.recordedAt,
    })),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// operations
// ---------------------------------------------------------------------------

export async function createConsignment(
  input: CreateConsignmentInput,
  actor: Actor,
  opts: { measureDistance?: boolean } = {},
) {
  // Every order belongs to a real customer; the schema has already demanded one.
  const client = await resolveClient(input.clientId);

  const serviceLevel = input.serviceLevelId ? await resolveServiceLevel(input.serviceLevelId) : null;
  const freightItem = input.freightItemId ? await resolveFreightItem(input.freightItemId) : null;
  const serviceIds = await resolveServices(input.additionalServiceIds ?? []);

  // An empty box is not a value. Trim it away before anything looks at it,
  // otherwise the first blank order stores "" and the second one collides on the
  // composite unique index with an unreadable "Duplicate value for clientId,
  // clientReference".
  const supplied = input.clientReference?.trim() || undefined;

  // Pre-check for a readable message; the composite unique index is the real guard.
  if (supplied) {
    const taken = await repo.clientReferenceTaken(client.id, supplied);
    if (taken) {
      throw AppError.conflict(
        `Reference "${supplied}" is already used by another ${client.name} order`,
      );
    }
  }

  // Allocated before the insert, and deliberately NOT inside it. The counter row
  // is a serialization point for every create of this client on this day, so the
  // lock must be held for one statement rather than for a whole multi-statement
  // transaction — otherwise concurrent creates queue behind each other and, on a
  // cross-region connection, blow the transaction timeout.
  //
  // The trade-off is that a failed insert burns a number, leaving a gap in the
  // sequence. That is fine here: order numbers are identifiers, not a gapless
  // financial series.
  const orderNo = await repo.allocateOrderNo(client.id, client.code);

  const created = await repo.createConsignment({
      orderNo,
      // Left blank, the order number becomes the reference: it is already
      // unique within the client and readable, so the column is never empty
      // and no second identifier format has to be invented.
      clientReference: supplied ?? orderNo,
      client: { connect: { id: client.id } },
      ...(serviceLevel ? { serviceLevel: { connect: { id: serviceLevel.id } } } : {}),
      ...(freightItem ? { freightItem: { connect: { id: freightItem.id } } } : {}),
      status: ConsignmentStatus.UNASSIGNED,
      priority: input.priority,
      taskType: input.taskType,
      ...senderColumns(input.sender),
      ...receiverColumns(input.receiver),
      pickupAfter: input.pickupAfter,
      pickupBefore: input.pickupBefore,
      deliverAfter: input.deliverAfter,
      deliverBefore: input.deliverBefore,
      generalNote: input.generalNote ?? null,
      createdByUserId: actor.id,
      lastUpdatedByUserId: actor.id,
      items: { create: input.items.map(itemColumns) },
      // Names only. What each one costs is the rate card's business, read when
      // the job is invoiced rather than frozen at the moment it was logged.
      services: { create: serviceIds.map((id) => ({ additionalServiceId: id })) },
      trackingEvents: {
        create: {
          fromStatus: null,
          toStatus: ConsignmentStatus.UNASSIGNED,
          actorUserId: actor.id,
          actorEmail: actor.email,
          note: 'Consignment logged',
        },
      },
  });

  // Measure the billable distance once, now, without holding up the save. A bulk
  // import turns this off and measures its whole batch afterwards, one at a time.
  if (opts.measureDistance !== false) void refreshBillableDistance(created.id);

  return getConsignment(created.id);
}

export interface ImportConsignmentsResult {
  created: Array<{ index: number; id: string; orderNo: string }>;
  failed: Array<{ index: number; code: string; message: string }>;
  counts: { requested: number; created: number; failed: number };
}

/**
 * Log many new orders at once (a spreadsheet import).
 *
 * **Partial success, like `assignDriverBulk`.** Each row is validated against
 * the same `createConsignmentSchema` the single create uses and goes through the
 * same `createConsignment`, so an imported order is indistinguishable from a
 * typed one. A bad row is reported by its 0-based index and the rest still land;
 * this never throws part-way, because an operator who saw a 500 would retry the
 * whole sheet and duplicate every row that had already been created.
 *
 * Sequential on purpose: order numbers are allocated per client per day on one
 * counter row, so parallel creates would only queue behind it, and the batch is
 * already bounded by the 1 MB JSON body and `MAX_IMPORT_ROWS`. The billable
 * distance is measured afterwards, without awaiting, one order at a time, so
 * 200 rows never fire 200 Google calls at once.
 */
export async function importConsignments(
  rows: unknown[],
  actor: Actor,
): Promise<ImportConsignmentsResult> {
  const created: ImportConsignmentsResult['created'] = [];
  const failed: ImportConsignmentsResult['failed'] = [];

  for (const [index, row] of rows.entries()) {
    const parsed = createConsignmentSchema.safeParse(row);
    if (!parsed.success) {
      failed.push({
        index,
        // The same code the error handler gives a Zod failure on a single create.
        code: 'BAD_REQUEST',
        message: parsed.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      });
      continue;
    }

    try {
      const c = await createConsignment(parsed.data, actor, { measureDistance: false });
      created.push({ index, id: c.id, orderNo: c.orderNo });
    } catch (err) {
      if (err instanceof AppError) {
        failed.push({ index, code: err.code, message: err.message });
      } else {
        console.error('[import] row', index, 'not created', err);
        failed.push({ index, code: 'INTERNAL', message: 'Could not create this order' });
      }
    }
  }

  if (created.length > 0) void refreshBillableDistances(created.map((c) => c.id));

  return {
    created,
    failed,
    counts: { requested: rows.length, created: created.length, failed: failed.length },
  };
}

export async function getConsignment(id: string) {
  const found = await repo.findFullById(id);
  if (!found) throw AppError.notFound('Consignment not found');
  return toDetail(found);
}

export async function listConsignments(query: ListConsignmentsQuery) {
  const where = repo.buildWhere(query);
  const { skip, take } = paginate(query.page, query.pageSize);
  const orderBy = { [query.sort]: query.order } as Prisma.ConsignmentOrderByWithRelationInput;

  const [rows, total] = await Promise.all([
    repo.listSummaries(where, orderBy, skip, take),
    repo.countWhere(where),
  ]);

  // One batched query for the whole page, folded per order below.
  const opsLogOf = foldOpsLog(await repo.findOpsLogRows(rows.map((r) => r.id)));

  return {
    data: rows.map((row) => ({
      ...toSummary(row),
      opsLog: opsLogOf.get(row.id) ?? emptyOpsLog(),
    })),
    meta: buildPageMeta(total, query.page, query.pageSize),
  };
}

/** The grid's per-order Ops Log digest. Retracted notes are never counted. */
export interface OpsLogRowSummary {
  count: number;
  openActions: number;
  cancellation: { at: string; byName: string } | null;
  lastAt: string | null;
  lastByName: string | null;
}

function emptyOpsLog(): OpsLogRowSummary {
  return { count: 0, openActions: 0, cancellation: null, lastAt: null, lastByName: null };
}

/**
 * Fold the page's live notes (newest first, retracted already excluded) into one
 * digest per order: the first row seen for an order is its latest entry, and the
 * first standing cancellation seen is the one on file.
 */
function foldOpsLog(notes: repo.OpsLogRow[]): Map<string, OpsLogRowSummary> {
  const byOrder = new Map<string, OpsLogRowSummary>();
  for (const n of notes) {
    let s = byOrder.get(n.consignmentId);
    if (!s) {
      s = {
        ...emptyOpsLog(),
        lastAt: n.createdAt.toISOString(),
        lastByName: n.authorName,
      };
      byOrder.set(n.consignmentId, s);
    }
    s.count += 1;
    if (n.needsAction && n.resolvedAt === null) s.openActions += 1;
    if (!s.cancellation && n.kind === 'CANCELLATION' && n.withdrawnAt === null) {
      s.cancellation = { at: n.createdAt.toISOString(), byName: n.authorName };
    }
  }
  return byOrder;
}

/** "2026-12-15 15:02" — a moment as the office reads it (BUSINESS_TIME_ZONE). */
function businessStamp(at: Date): string {
  const p = zonedParts(at);
  const hh = String(p.hour).padStart(2, '0');
  const mm = String(p.minute).padStart(2, '0');
  return `${businessDate(at)} ${hh}:${mm}`;
}

/**
 * Move the order along one manual step.
 *
 * Only the four "travelling / arrived" transitions come through here. The schema
 * refuses any other target, and `canTransition(..., 'MANUAL')` refuses it again
 * in case the schema is ever widened — PICKED_UP and DELIVERED must stay
 * reachable only by capturing proof.
 */
export async function changeStatus(
  consignmentId: string,
  input: ChangeStatusInput,
  actor: Actor,
) {
  const existing = await repo.findForUpdate(consignmentId);
  if (!existing) throw AppError.notFound('Consignment not found');

  const target = input.status as ConsignmentStatus;

  if (!canTransition(existing.status, target, 'MANUAL')) {
    throw AppError.conflict(
      `Cannot move from ${STATUS_LABELS[existing.status]} to ${STATUS_LABELS[target]}`,
    );
  }

  const autoNote = await arrivalCheck(existing, target, actor);
  const userNote = input.note?.trim() || null;
  const note = autoNote && userNote ? `${autoNote} · ${userNote}` : (autoNote ?? userNote);

  await repo.changeStatusTx({
    id: consignmentId,
    expected: existing.status,
    next: target,
    actorId: actor.id,
    actorEmail: actor.email,
    driverId: existing.driverId,
    note,
    conflictMessage: 'The order changed while you were updating it, please retry',
  });

  return getConsignment(consignmentId);
}

/** Who is asking for a bulk status change: drivers may only move their own orders. */
export interface BulkCaller {
  actor: Actor;
  role: string;
  driverId: string | null;
}

/**
 * Move many orders along the same manual step — a driver's route run ("Start
 * route", "Arrived at pickup", "Start deliveries") or a dispatcher acting for one.
 *
 * Each order goes through the SAME `changeStatus` as `PATCH /:id/status`, so the
 * transition rules, the compare-and-swap and the tracking event are identical;
 * this only loops. Partial success, sequential, failures collected — the same
 * contract as `unassignDriverBulk`.
 *
 * The route has no role gate, so ownership is checked here, per order, the way
 * `allowOperatorOrAssignedDriver` checks it for the single call: a driver gets
 * the same FORBIDDEN answer, with no order number, for "not yours" and "does not
 * exist", so the bulk call cannot be used to probe which ids are real.
 */
export async function changeStatusBulk(input: StatusBulkInput, caller: BulkCaller) {
  const ids = [...new Set(input.consignmentIds)];
  const isDriver = caller.role === 'driver';

  const known = await repo.findOrderNumbers(ids);
  const orderNoOf = new Map(known.map((c) => [c.id, c.orderNo]));

  const updated: { id: string; orderNo: string | null }[] = [];
  const failed: BulkFailure[] = [];

  for (const id of ids) {
    if (isDriver) {
      const row = caller.driverId ? await repo.findForUpdate(id) : null;
      if (!row || row.driverId !== caller.driverId) {
        failed.push({
          id,
          orderNo: null,
          code: 'FORBIDDEN',
          message: 'This consignment is not assigned to you',
        });
        continue;
      }
    }

    try {
      await changeStatus(id, { status: input.status, note: input.note }, caller.actor);
      updated.push({ id, orderNo: orderNoOf.get(id) ?? null });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      failed.push({
        id,
        orderNo: orderNoOf.get(id) ?? null,
        code: err.code,
        message: err.message,
      });
    }
  }

  return {
    status: input.status,
    updated,
    failed,
    counts: { requested: ids.length, updated: updated.length, failed: failed.length },
  };
}

/**
 * Arrival geofence for AT_PICKUP / AT_DELIVERY.
 *
 * A DRIVER must have a fresh fix (POSITION_LIVE_SECONDS) within ARRIVAL_RADIUS_M of
 * the stop's pin, or the change is refused with 422. Operators and admins are never
 * fenced — dispatch is the backup for a stuck driver — but the driver's distance at
 * that moment is written to the audit note. Returns the auto note, or null when the
 * target is not an arrival.
 */
async function arrivalCheck(
  existing: {
    driverId: string | null;
    senderLat: number | null;
    senderLng: number | null;
    receiverLat: number | null;
    receiverLng: number | null;
  },
  target: ConsignmentStatus,
  actor: Actor,
): Promise<string | null> {
  if (target !== ConsignmentStatus.AT_PICKUP && target !== ConsignmentStatus.AT_DELIVERY) {
    return null;
  }

  const isPickup = target === ConsignmentStatus.AT_PICKUP;
  const stopWord = isPickup ? 'pickup' : 'delivery address';
  const stop = isPickup
    ? { lat: existing.senderLat, lng: existing.senderLng }
    : { lat: existing.receiverLat, lng: existing.receiverLng };
  const fix = existing.driverId ? await repo.findDriverFix(existing.driverId) : null;
  const now = new Date();
  const radiusM = ARRIVAL_RADIUS_M;

  if (actor.role !== 'driver') {
    let note = 'Marked by dispatch';
    if (fix && plottable(stop.lat, stop.lng) && plottable(fix.lat, fix.lng)) {
      const distanceM = haversineMetres(
        { lat: stop.lat as number, lng: stop.lng as number },
        { lat: fix.lat, lng: fix.lng },
      );
      const ageMin = Math.max(0, Math.round((now.getTime() - fix.recordedAt.getTime()) / 60_000));
      note += ` — driver was ${formatDistance(distanceM)} away (fix ${ageMin} min old)`;
    }
    return note;
  }

  const verdict = arrivalVerdict({
    stop,
    fix,
    now,
    radiusM,
    maxAgeS: env.POSITION_LIVE_SECONDS,
  });

  if (verdict.ok) {
    const acc =
      verdict.accuracyM !== null ? ` (±${Math.round(verdict.accuracyM)} m GPS)` : '';
    return `Arrived ${formatDistance(verdict.distanceM)} from ${stopWord}${acc}`;
  }

  switch (verdict.reason) {
    case 'TOO_FAR':
      throw new AppError(
        422,
        'ARRIVAL_TOO_FAR',
        `You are ${formatDistance(verdict.distanceM)} from the ${stopWord}. You can mark arrival within ${formatDistance(radiusM)} — if you are there, call dispatch to mark it.`,
        { distanceM: Math.round(verdict.distanceM), allowedM: Math.round(verdict.allowedM) },
      );
    case 'NO_FIX': {
      const window = liveWindowText(env.POSITION_LIVE_SECONDS);
      throw new AppError(
        422,
        'ARRIVAL_NO_FIX',
        `Your location has not reached the server in the last ${window}. Make sure location is on, wait a moment and try again, or call dispatch.`,
      );
    }
    case 'NO_PIN':
      throw new AppError(
        422,
        'ARRIVAL_NO_PIN',
        'This stop has no map pin, so arrival cannot be checked. Call dispatch to mark your arrival.',
      );
  }
}

/** `2 minutes` for 120, `90 seconds` for 90, `1 minute` for 60. */
function liveWindowText(seconds: number): string {
  if (seconds % 60 === 0) {
    const m = seconds / 60;
    return m === 1 ? '1 minute' : `${m} minutes`;
  }
  return `${seconds} seconds`;
}

/**
 * Attach a driver.
 *
 * Two shapes, both reached through this one call because a dispatcher thinks of
 * both as "set the driver":
 *   UNASSIGNED -> ASSIGNED   a fresh assignment; status moves, assignedAt stamped
 *   ASSIGNED   -> ASSIGNED   a swap before the run starts; status does not move
 *
 * Past ASSIGNED the driver is already on the road with the goods, so the crew on
 * a job stops being an editable field and becomes history.
 */
/**
 * Assign many orders to one driver.
 *
 * **Partial success is the contract, not a compromise.** Fifty orders selected on a
 * map are fifty independent decisions: one that has already been collected, or one
 * someone else grabbed a second ago, must not roll back the forty-nine that were
 * fine. An all-or-nothing transaction here would mean an operator repeatedly
 * deselecting one offender to get anything done.
 *
 * So each order goes through the SAME commit as a single assignment
 * (`commitAssignment`) — identical rules, identical tracking events, identical
 * conflict handling — and its failure is collected rather than thrown. The response
 * then names every order that did not make it and why, because "3 of 50 failed" is
 * useless on its own.
 *
 * Sequential on purpose. Fifty parallel transactions against the same driver row
 * would serialise in the database anyway, and would make the failure report
 * non-deterministic.
 */
export async function assignDriverBulk(input: BulkAssignInput, actor: Actor) {
  const ids = [...new Set(input.consignmentIds)];

  // One lookup up front rather than one per failure: an operator picked these off a
  // map and needs order numbers back, not cuids.
  const known = await repo.findOrderNumbers(ids);
  const orderNoOf = new Map(known.map((c) => [c.id, c.orderNo]));

  const assigned: string[] = [];
  const failed: BulkFailure[] = [];
  // Swapped orders, grouped by the driver who lost them.
  const removed = new Map<string, RemovedJobs>();

  try {
    for (const id of ids) {
      try {
        // The bare commit: pushes and route clean-up go out once, below, instead of
        // once per order.
        const { order, previousDriverId } = await commitAssignment(
          id,
          { driverId: input.driverId, note: input.note },
          actor,
        );
        assigned.push(order.id);
        if (previousDriverId && previousDriverId !== input.driverId) {
          noteRemoved(removed, previousDriverId, order.orderNo, order.id);
        }
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        failed.push({
          id,
          orderNo: orderNoOf.get(id) ?? null,
          code: err.code,
          message: err.message,
        });
      }
    }
  } finally {
    // Each order above committed on its own, so even an unexpected error part-way
    // must not leave the ones already moved on their old driver's planned route.
    const swapped = [...removed.values()].flatMap((jobs) => jobs.ids);
    if (swapped.length > 0) await dropStopsForOrders(swapped);

    /*
     * One notification for the whole batch, and only if something actually landed.
     * In the finally too, so whatever committed before an unexpected error is told.
     *
     * A dispatcher assigning twelve orders is a single decision from the driver's
     * point of view, and twelve buzzes in a row is how a driver learns to swipe
     * the app's notifications away without reading them. The same goes for every
     * driver whose orders this batch took away: one message each.
     */
    if (assigned.length > 0) void notifyAssignedBulk(input.driverId, assigned.length);
    if (removed.size > 0) notifyRemovedJobs(removed);
  }

  return {
    driverId: input.driverId,
    assigned,
    failed,
    counts: { requested: ids.length, assigned: assigned.length, failed: failed.length },
  };
}

/**
 * Tell a driver's phone that work has landed.
 *
 * Fire-and-forget, and never awaited by the caller: the order is already
 * assigned and committed by the time this runs, so making a dispatcher wait on
 * Expo's servers would only slow down the assign button. `sendPush` swallows its
 * own failures for the same reason — a phone that is off must not turn a
 * successful assignment into a 500.
 */
async function notifyAssigned(driverId: string, orderNo: string, consignmentId: string) {
  const token = await repo.findDriverPushToken(driverId);
  if (!token) return;

  await sendPush([
    {
      to: token,
      title: 'New job assigned',
      body: `${orderNo} is on your run. Open the app to see the pickup.`,
      // Small on purpose — Expo and APNs both cap the message at 4KB, and the
      // app refetches the real record the moment it opens.
      data: { kind: 'task-assigned', taskId: consignmentId },
    },
  ]);
}

/**
 * Tell a driver a job has come OFF their run.
 *
 * The mirror of the one above, and it earns its place: without it a driver keeps
 * driving to a pickup that dispatch moved to someone else an hour ago. They
 * cannot even discover it themselves — the order stops being theirs the instant
 * it is reassigned, so opening it answers 403 and the list simply shows one job
 * fewer, with nothing to say which.
 *
 * `taskIds`, never `taskId`: there is no longer a record this driver may open, so
 * the tap lands on their work list rather than on a screen that would 403. The ids
 * only tell the app which rows to drop.
 */
function notifyUnassigned(driverId: string, orderNo: string, consignmentId: string) {
  return notifyUnassignedBulk(driverId, [orderNo], [consignmentId]);
}

/**
 * Serialised `taskIds` above this many bytes are left out of a push. Expo and APNs
 * cap the whole message at 4KB, and a bulk unassign may take up to 200 orders off
 * one driver; without the ids the app simply refetches its list.
 */
const PUSH_TASK_IDS_BUDGET = 2_500;

/**
 * The batch counterpart of `notifyUnassigned` — one message per driver, whatever
 * the count, for the same reason as `notifyAssignedBulk`. Fire-and-forget.
 */
async function notifyUnassignedBulk(driverId: string, orderNos: string[], ids: string[]) {
  if (ids.length === 0) return;
  const token = await repo.findDriverPushToken(driverId);
  if (!token) return;

  const n = orderNos.length;
  // `PushMessage.data` is typed string-to-string, but Expo delivers the JSON object
  // exactly as sent, arrays included.
  const data = {
    kind: 'task-removed',
    ...(JSON.stringify(ids).length <= PUSH_TASK_IDS_BUDGET ? { taskIds: ids } : {}),
  } as unknown as Record<string, string>;

  await sendPush([
    {
      to: token,
      title: n === 1 ? 'Job removed from your run' : `${n} jobs removed from your run`,
      body:
        n === 1
          ? `${orderNos[0]} is no longer yours. Check your jobs before you set off.`
          : 'Open the app to see your updated run.',
      data,
    },
  ]);
}

/** One row of a bulk response that did not go through, and why. */
interface BulkFailure {
  id: string;
  orderNo: string | null;
  code: string;
  message: string;
}

/** Orders a batch took off one driver's run, kept for a single push. */
interface RemovedJobs {
  orderNos: string[];
  ids: string[];
}

function noteRemoved(
  removed: Map<string, RemovedJobs>,
  driverId: string,
  orderNo: string,
  id: string,
) {
  const jobs = removed.get(driverId);
  if (jobs) {
    jobs.orderNos.push(orderNo);
    jobs.ids.push(id);
  } else {
    removed.set(driverId, { orderNos: [orderNo], ids: [id] });
  }
}

/** One push per driver who lost work in a batch. */
function notifyRemovedJobs(removed: Map<string, RemovedJobs>) {
  for (const [driverId, jobs] of removed) {
    void notifyUnassignedBulk(driverId, jobs.orderNos, jobs.ids);
  }
}

export async function assignDriver(
  consignmentId: string,
  input: AssignDriverInput,
  actor: Actor,
  /**
   * False when the caller sends its own summary instead.
   *
   * Notifying per order from a loop would buzz a driver ten times for one action
   * by a dispatcher. (`assignDriverBulk` goes through `commitAssignment` directly,
   * because it also needs to know whose run each order left.)
   */
  notify = true,
) {
  const { order, previousDriverId } = await commitAssignment(consignmentId, input, actor);

  if (notify) {
    void notifyAssigned(input.driverId, order.orderNo, consignmentId);
    // A swap is two events, not one. The driver losing the job needs telling at
    // least as much as the one gaining it.
    if (previousDriverId) void notifyUnassigned(previousDriverId, order.orderNo, consignmentId);
  }

  // Not a notification but state: a swapped order leaves the old driver's plan too.
  if (previousDriverId) await dropStopsForOrders([consignmentId]);

  return order;
}

/**
 * Everything an assignment changes, up to and including the commit, and nothing
 * that tells anyone about it. `previousDriverId` is set exactly when this was a
 * swap.
 */
async function commitAssignment(consignmentId: string, input: AssignDriverInput, actor: Actor) {
  const existing = await repo.findForUpdate(consignmentId);
  if (!existing) throw AppError.notFound('Consignment not found');

  const driver = await repo.findDriverById(input.driverId);
  if (!driver) throw AppError.badRequest('Unknown driver');
  if (!driver.active) throw AppError.badRequest(`Driver "${driver.name}" is inactive`);

  /*
   * A driver who has not clocked on cannot be given work — they are not carrying
   * the app, so they will never see the job and dispatch cannot see where they are.
   *
   * This is the enforcement; the console greying out off-shift drivers is only
   * presentation, and anything talking to the API directly ignores it.
   *
   * A conflict rather than a bad request: the id is perfectly valid and the same
   * call succeeds the moment they clock on, which is exactly what 409 means. It
   * also applies to a swap — moving a job onto someone who went home is the same
   * mistake as assigning it there in the first place.
   *
   * Note this deliberately does NOT touch orders already assigned to a driver who
   * later clocks off. Work in progress must not evaporate at the end of a shift.
   */
  if (!driver.onShift) {
    throw AppError.conflict(
      `Driver "${driver.name}" is off shift — they must clock on before taking new work`,
    );
  }

  const isFreshAssignment = existing.status === ConsignmentStatus.UNASSIGNED;
  const isReassignment = existing.status === ConsignmentStatus.ASSIGNED;

  if (!isFreshAssignment && !isReassignment) {
    throw AppError.conflict(
      `The driver can no longer be changed once the order is ${STATUS_LABELS[existing.status]}`,
    );
  }

  if (isReassignment && existing.driverId === driver.id) {
    throw AppError.conflict(`Already assigned to ${driver.name}`);
  }

  if (isFreshAssignment && !canTransition(existing.status, ConsignmentStatus.ASSIGNED, 'ASSIGNMENT')) {
    throw AppError.conflict('That status change is not allowed');
  }

  /*
   * A customer cancellation on file blocks giving the order to anyone — fresh
   * assign, swap and bulk assign alike, since all three commit through here. It
   * never changes the status (there is no CANCELLED); "Reinstate" in the Ops Log
   * withdraws it. Unassign is deliberately NOT blocked: taking a driver off a
   * cancelled job is exactly what dispatch should do next.
   *
   * Checked after the driver and status guards on purpose: a CANCELLATION_ON_FILE
   * answer then means the cancellation is the only thing in the way, so the
   * console's "Reinstate & assign" retry can succeed rather than reinstating an
   * order that would still be refused for another reason.
   */
  const cancellation = await repo.findStandingCancellation(consignmentId);
  if (cancellation) {
    throw new AppError(
      409,
      'CANCELLATION_ON_FILE',
      `Cancelled by customer ${businessStamp(cancellation.createdAt)} (${cancellation.authorName}). Reinstate it in the Ops Log before assigning.`,
    );
  }

  const previousDriver = existing.driverId
    ? await repo.findDriverById(existing.driverId)
    : null;

  await repo.changeStatusTx({
    id: consignmentId,
    expected: existing.status,
    next: ConsignmentStatus.ASSIGNED,
    actorId: actor.id,
    actorEmail: actor.email,
    driverId: driver.id,
    extraData: {
      driverId: driver.id,
      ...(isFreshAssignment ? { assignedAt: new Date() } : {}),
    },
    note:
      input.note ??
      (previousDriver
        ? `Reassigned from ${previousDriver.name} to ${driver.name}`
        : `Assigned to ${driver.name}`),
    conflictMessage: 'The order changed while you were assigning it, please retry',
  });

  const order = await getConsignment(consignmentId);
  return { order, previousDriverId: existing.driverId };
}

/** Detach the driver and return the order to the dispatcher's queue. */
export async function unassignDriver(
  consignmentId: string,
  actor: Actor,
  /** False when the caller sends its own summary instead, as the bulk path does. */
  notify = true,
) {
  const { order, previousDriverId, orderNo } = await commitUnassignment(consignmentId, actor);

  if (notify && previousDriverId) void notifyUnassigned(previousDriverId, orderNo, consignmentId);

  // Always, notify or not: an order back in the queue is on nobody's planned route.
  await dropStopsForOrders([consignmentId]);

  return order;
}

/**
 * Unassign many orders — the mirror of `assignDriverBulk`, with the same
 * partial-success contract, the same sequential loop, and one push per driver
 * who lost work rather than one per order.
 */
export async function unassignDriverBulk(input: BulkUnassignInput, actor: Actor) {
  const ids = [...new Set(input.consignmentIds)];

  const known = await repo.findOrderNumbers(ids);
  const orderNoOf = new Map(known.map((c) => [c.id, c.orderNo]));

  const unassigned: string[] = [];
  const failed: BulkFailure[] = [];
  const removed = new Map<string, RemovedJobs>();

  try {
    for (const id of ids) {
      try {
        const { order, previousDriverId, orderNo } = await commitUnassignment(id, actor);
        unassigned.push(order.id);
        if (previousDriverId) noteRemoved(removed, previousDriverId, orderNo, order.id);
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        failed.push({
          id,
          orderNo: orderNoOf.get(id) ?? null,
          code: err.code,
          message: err.message,
        });
      }
    }
  } finally {
    // One route clean-up for the batch, and in a finally for the same reason as
    // in `assignDriverBulk`: every order above committed on its own.
    if (unassigned.length > 0) await dropStopsForOrders(unassigned);
    // Pushes for whatever committed, even if an unexpected error cut the loop short.
    if (removed.size > 0) notifyRemovedJobs(removed);
  }

  return {
    unassigned,
    failed,
    counts: { requested: ids.length, unassigned: unassigned.length, failed: failed.length },
  };
}

/**
 * Everything an unassignment changes, up to and including the commit, and nothing
 * that tells anyone about it.
 */
async function commitUnassignment(consignmentId: string, actor: Actor) {
  const existing = await repo.findForUpdate(consignmentId);
  if (!existing) throw AppError.notFound('Consignment not found');

  if (existing.status !== ConsignmentStatus.ASSIGNED) {
    throw existing.status === ConsignmentStatus.UNASSIGNED
      ? AppError.conflict('No driver is assigned to this order')
      : AppError.conflict(
          `The driver cannot be removed once the order is ${STATUS_LABELS[existing.status]}`,
        );
  }

  const driver = existing.driverId ? await repo.findDriverById(existing.driverId) : null;

  await repo.changeStatusTx({
    id: consignmentId,
    expected: ConsignmentStatus.ASSIGNED,
    next: ConsignmentStatus.UNASSIGNED,
    actorId: actor.id,
    actorEmail: actor.email,
    driverId: existing.driverId,
    extraData: { driverId: null, assignedAt: null },
    note: driver ? `Unassigned from ${driver.name}` : 'Driver removed',
    conflictMessage: 'The order changed while you were unassigning it, please retry',
  });

  const order = await getConsignment(consignmentId);
  return { order, previousDriverId: existing.driverId, orderNo: order.orderNo };
}

export async function updateConsignment(
  id: string,
  input: UpdateConsignmentInput,
  actor: Actor,
) {
  const existing = await repo.findForUpdate(id);
  if (!existing) throw AppError.notFound('Consignment not found');

  // Once a driver is en route the record is operational history, not a draft.
  if (!isEditable(existing.status)) {
    throw AppError.conflict(
      `A consignment in status ${STATUS_LABELS[existing.status]} can no longer be edited`,
    );
  }

  // Moving the order to another client: the target must exist and be active, the
  // same checks a create makes. The order number keeps its original prefix — it
  // is an identifier already printed on labels, not a description of the client.
  //
  // An absent clientId, or the order's own, leaves the customer as it was: the
  // FK already proves it exists, and a customer deactivated after the order was
  // logged must not lock the order's other fields — moving it to someone else
  // just to save a phone fix would falsify who it belongs to. Only a change of
  // customer runs the create checks, so no order can be moved onto an inactive one.
  let clientId = existing.clientId;
  if (input.clientId !== undefined && input.clientId !== existing.clientId) {
    clientId = (await resolveClient(input.clientId)).id;
  }

  // References are unique per client, so a client change re-checks the order's
  // existing reference against the new client's orders.
  //
  // Clearing the box does not clear the column: a blank reference is exactly what
  // the order number is for, so a blank (or an explicit null) falls back to it.
  // That keeps "every order has a reference" true for rows edited after creation.
  const supplied =
    input.clientReference === undefined
      ? undefined
      : input.clientReference?.trim() || existing.orderNo;
  const clientReference = supplied ?? existing.clientReference;
  if (clientReference && (supplied || clientId !== existing.clientId)) {
    const taken = await repo.clientReferenceTaken(clientId, clientReference, id);
    if (taken) {
      throw AppError.conflict(
        `Reference "${clientReference}" is already used by another order of this client`,
      );
    }
  }

  const data: Prisma.ConsignmentUpdateInput = { lastUpdatedByUserId: actor.id };

  if (clientId !== existing.clientId) data.client = { connect: { id: clientId } };
  if (input.serviceLevelId === null) {
    data.serviceLevel = { disconnect: true };
  } else if (input.serviceLevelId !== undefined) {
    const level = await resolveServiceLevel(input.serviceLevelId);
    data.serviceLevel = { connect: { id: level.id } };
  }
  if (input.freightItemId === null) {
    data.freightItem = { disconnect: true };
  } else if (input.freightItemId !== undefined) {
    const item = await resolveFreightItem(input.freightItemId);
    data.freightItem = { connect: { id: item.id } };
  }
  if (supplied !== undefined) data.clientReference = supplied;
  if (input.taskType !== undefined) data.taskType = input.taskType;
  if (input.priority !== undefined) data.priority = input.priority;
  if (input.pickupAfter !== undefined) data.pickupAfter = input.pickupAfter;
  if (input.pickupBefore !== undefined) data.pickupBefore = input.pickupBefore;
  if (input.deliverAfter !== undefined) data.deliverAfter = input.deliverAfter;
  if (input.deliverBefore !== undefined) data.deliverBefore = input.deliverBefore;
  if (input.generalNote !== undefined) data.generalNote = input.generalNote;
  if (input.sender) Object.assign(data, senderColumns(input.sender));
  if (input.receiver) Object.assign(data, receiverColumns(input.receiver));

  // Validated before the order itself is touched, so a bad tick cannot leave
  // the consignment half-updated.
  const serviceIds =
    input.additionalServiceIds === undefined
      ? null
      : await resolveServices(input.additionalServiceIds);

  // A moved pin voids the stored distance in the same write, so a stale figure
  // can never be billed; it is measured again just after. (A block sent
  // without lat/lng clears that pin, which counts as a move.)
  const pinMoved = (
    sent: { lat?: number; lng?: number } | undefined,
    lat: number | null,
    lng: number | null,
  ) => sent !== undefined && ((sent.lat ?? null) !== lat || (sent.lng ?? null) !== lng);
  const pinsMoved =
    pinMoved(input.sender, existing.senderLat, existing.senderLng) ||
    pinMoved(input.receiver, existing.receiverLat, existing.receiverLng);
  if (pinsMoved) data.billableDistanceM = null;

  await repo.updateConsignmentTx({
    id,
    data,
    items: input.items?.map((i) => ({ id: i.id, columns: itemColumns(i) })),
  });

  // Replaces the whole set, including with nothing: the form sends the
  // tick-list as it stands, so an empty array legitimately means "none left".
  if (serviceIds !== null) await repo.replaceServices(id, serviceIds);

  if (pinsMoved) void refreshBillableDistance(id);

  return getConsignment(id);
}

/**
 * The accessorials this customer can be charged — their rate card's manual
 * ones, with what each would cost today.
 *
 * The card is resolved the way quotes and invoices resolve it: the customer's
 * own card in force today, else the Generic card in force — and then
 * `rateCard` names Generic, on purpose, because that is the card that will
 * price the job. A customer card with no zone list prices nothing, so it also
 * falls through to Generic; if Generic is unavailable too, the customer's own
 * card is returned exactly as before.
 *
 * Empty, with the reason, when neither card is in force: offering charges
 * nobody has agreed a price for is how a job gets billed at zero.
 *
 * A card prices each service per service level, so `services` holds only the
 * rows for `serviceLevelId` — one price per service. With no level chosen yet
 * no card price applies, and `services` is empty.
 */
export async function listServicesForClient(clientId: string, serviceLevelId: string | null = null) {
  const client = await repo.findClientById(clientId);
  if (!client) throw AppError.notFound('Client not found');

  // A business day, not a raw moment: card dates are calendar days and the
  // server's own zone is UTC.
  const today = businessToday();
  const own = await repo.findServicesForClient(clientId, today);
  let card = own;
  if (!own || own.zoneListId === null) {
    const generic = await repo.findGenericCardServices(today);
    if (generic && generic.zoneListId !== null) card = generic;
  }
  if (!card) {
    return {
      rateCard: null,
      problem: `${client.name} has no active rate card today, so no charges can be priced.`,
      services: [],
      serviceLevels: [],
    };
  }

  return {
    rateCard: { id: card.id, name: card.name },
    problem: null,
    services: card.services
      .filter((s) => serviceLevelId !== null && s.serviceLevelId === serviceLevelId)
      .map((s) => ({
        id: s.additionalService.id,
        name: s.additionalService.name,
        // The card's own price when there is one, else the catalogue's.
        rate: Number(s.rate ?? s.additionalService.defaultRate ?? 0),
        override: s.rate !== null,
      })),
    /*
     * Each level once, in catalogue order. A card holds one rate per level per
     * freight item per zone, so the same level appears many times in `rates`.
     * No price is attached: a level's price depends on the zone and freight,
     * which are not known until the order is filled in.
     */
    serviceLevels: [...new Map(card.rates.map((r) => [r.serviceLevel.id, r.serviceLevel])).values()]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
      .map((l) => ({ id: l.id, name: l.name })),
  };
}

/** The batch counterpart of `notifyAssigned` — one message, whatever the count. */
async function notifyAssignedBulk(driverId: string, count: number) {
  const token = await repo.findDriverPushToken(driverId);
  if (!token) return;

  await sendPush([
    {
      to: token,
      title: count === 1 ? 'New job assigned' : `${count} new jobs assigned`,
      body: 'Open the app to see your run.',
      // No id: the tap opens the list, because there is no single job to open.
      data: { kind: 'tasks-assigned' },
    },
  ]);
}
