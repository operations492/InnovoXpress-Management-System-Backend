import { randomUUID } from 'node:crypto';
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
  type ArrivalFix,
} from '../../utils/geo.js';
import { isTapDone, lastEventAt, missedArrival, tapOf, tapTime } from '../../utils/lateTap.js';
import { buildPageMeta, paginate } from '../../utils/pagination.js';
import { PRIORITY_LABELS, STATUS_LABELS, TASK_TYPE_LABELS } from '../../constants/enums.js';
import { canTransition, isBeforeStart, isClosedOff, isOpen } from '../../constants/statusFlow.js';
import type { AssignDriverInput } from '../../schemas/assignment.schema.js';
import type { BulkAssignInput } from '../../schemas/bulkAssign.schema.js';
import type {
  BulkUnassignInput,
  ChangeStatusInput,
  CreateConsignmentInput,
  ItemInput,
  PinsBulkInput,
  StatusBulkInput,
  UpdateConsignmentInput,
} from '../../schemas/consignment.schema.js';
import { createConsignmentSchema } from '../../schemas/consignment.schema.js';
import type { ListConsignmentsQuery } from '../../schemas/query.schema.js';
import { businessToday } from '../../utils/businessTime.js';
import {
  assignNote,
  assignRefusal,
  bulkRefusal,
  businessStamp,
  unassignNote,
  unassignRefusal,
  type BulkRefusal,
} from './consignments.assign.rules.js';
import * as repo from './consignments.repository.js';
import { chatUnreadOf } from '../chat/chat.order.service.js';
import { refreshBillableDistance, refreshBillableDistances } from './consignments.distance.js';
import { ordersNotOnPhones } from './consignments.override.service.js';
import {
  noteRemoved,
  notifyAssigned,
  notifyAssignedBulk,
  notifyJobsChanged,
  notifyRemovedJobs,
  type RemovedJobs,
} from './consignments.notify.js';
// The one link into `routes`: an order that leaves a driver must leave their planned
// route too, and one whose address is corrected must be driven to there. Neither ever
// throws, so they cannot fail an (un)assignment or an edit.
import { dropStopsForOrders, moveStopPin } from '../routes/routes.service.js';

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
 * The service level an order names, or why it cannot have it. Retired levels are
 * refused for new work the same way an inactive client is.
 */
function usableServiceLevel<T extends { name: string; active: boolean }>(level: T | undefined): T {
  if (!level) throw AppError.badRequest('Unknown service level');
  if (!level.active) throw AppError.badRequest(`Service level "${level.name}" is no longer offered`);
  return level;
}

async function resolveServiceLevel(id: string) {
  const [level] = await repo.findServiceLevelsByIds([id]);
  return usableServiceLevel(level);
}

/**
 * Check every ticked charge before any of them is stored.
 *
 * Two refusals, for different reasons. An inactive charge is a retired one
 * nobody should be attaching to new work. An AFTER_HOURS charge is decided by
 * the system from the requested times, so letting an operator tick it by hand
 * would let the two disagree about the same job.
 *
 * Charges already on the order (`onOrder`) pass unchecked: one that was retired
 * since must not block correcting the rest of the order.
 */
async function resolveServices(ids: string[], onOrder: string[]) {
  const unique = [...new Set(ids)];
  const added = unique.filter((id) => !onOrder.includes(id));
  if (added.length === 0) return unique;

  checkServices(added, await repo.findActiveServicesByIds(added));
  return unique;
}

type ServiceRow = Awaited<ReturnType<typeof repo.findActiveServicesByIds>>[number];

/** The refusals of `resolveServices`; `found` holds the rows of these ids that exist. */
function checkServices(ids: string[], found: ServiceRow[]): void {
  if (found.length !== ids.length) {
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
}

/**
 * Who an order belongs to: always a real, existing, active customer. There is
 * no walk-in and no fallback account — a customer who is not on file yet is
 * added first (POST /api/clients/quick) and then picked, so the company keeps
 * a record of everyone it deals with.
 */
function usableClient<T extends { name: string; active: boolean }>(client: T | undefined): T {
  if (!client) {
    throw AppError.badRequest('Unknown customer — pick one from the list, or add a new one');
  }
  if (!client.active) {
    throw AppError.badRequest(`Customer "${client.name}" is inactive — pick an active customer`);
  }
  return client;
}

async function resolveClient(id: string) {
  const [client] = await repo.findClientsByIds([id]);
  return usableClient(client);
}

/**
 * Unlike the service level, an inactive freight item is accepted.
 *
 * Retiring a freight type must not block logging an order that genuinely
 * contains one; the rate card decides what it costs, and a retired type simply
 * stops being offered in new dropdowns.
 */
function knownFreightItem<T>(item: T | undefined): T {
  if (!item) throw AppError.badRequest('Unknown freight item');
  return item;
}

async function resolveFreightItem(id: string) {
  const [item] = await repo.findFreightItemsByIds([id]);
  return knownFreightItem(item);
}

/**
 * An empty box is not a value. Trim it away before anything looks at it,
 * otherwise the first blank order stores "" and the second one collides on the
 * composite unique index with an unreadable "Duplicate value for clientId,
 * clientReference".
 */
function suppliedReference(input: CreateConsignmentInput): string | undefined {
  return input.clientReference?.trim() || undefined;
}

/** An External ID is unique within its customer only. */
const referenceKey = (clientId: string, reference: string | null | undefined) =>
  `${clientId} ${reference}`;

/** Everything new orders are checked against, read once however many orders there are. */
async function readOrderFacts(inputs: CreateConsignmentInput[]) {
  const byId = async <T extends { id: string }>(
    ids: (string | undefined)[],
    find: (ids: string[]) => Promise<T[]>,
  ) => {
    const wanted = [...new Set(ids.flatMap((id) => id ?? []))];
    const rows = wanted.length > 0 ? await find(wanted) : [];
    return new Map(rows.map((row) => [row.id, row]));
  };

  const [clients, serviceLevels, freightItems, services, holders] = await Promise.all([
    byId(inputs.map((i) => i.clientId), repo.findClientsByIds),
    byId(inputs.map((i) => i.serviceLevelId), repo.findServiceLevelsByIds),
    byId(inputs.map((i) => i.freightItemId), repo.findFreightItemsByIds),
    byId(inputs.flatMap((i) => i.additionalServiceIds ?? []), repo.findActiveServicesByIds),
    repo.findReferenceHolders(
      inputs.flatMap((i) => {
        const clientReference = suppliedReference(i);
        return clientReference ? { clientId: i.clientId, clientReference } : [];
      }),
    ),
  ]);

  /** Who uses an External ID already; null for a row further up the same sheet. */
  const references = new Map<string, (typeof holders)[number] | null>(
    holders.map((order) => [referenceKey(order.clientId, order.clientReference), order]),
  );
  return { clients, serviceLevels, freightItems, services, references };
}

/** The rules of a new order, typed or imported: throws the first one it breaks. */
function checkNewOrder(
  input: CreateConsignmentInput,
  facts: Awaited<ReturnType<typeof readOrderFacts>>,
) {
  // Every order belongs to a real customer; the schema has already demanded one.
  const client = usableClient(facts.clients.get(input.clientId));

  if (input.serviceLevelId) usableServiceLevel(facts.serviceLevels.get(input.serviceLevelId));
  if (input.freightItemId) knownFreightItem(facts.freightItems.get(input.freightItemId));
  const serviceIds = [...new Set(input.additionalServiceIds ?? [])];
  checkServices(serviceIds, serviceIds.flatMap((id) => facts.services.get(id) ?? []));

  // Pre-check for a readable message; the composite unique index is the real guard.
  const supplied = suppliedReference(input);
  if (supplied && facts.references.has(referenceKey(client.id, supplied))) {
    throw AppError.conflict(
      `Reference "${supplied}" is already used by another ${client.name} order`,
    );
  }
  return { client, serviceIds, supplied };
}

/** The columns a new order starts with. */
function newOrderColumns(
  input: CreateConsignmentInput,
  given: { orderNo: string; supplied: string | undefined; importKey?: string },
  actor: Actor,
) {
  return {
    orderNo: given.orderNo,
    // Left blank, the order number becomes the reference: it is already
    // unique within the client and readable, so the column is never empty
    // and no second identifier format has to be invented.
    clientReference: given.supplied ?? given.orderNo,
    clientId: input.clientId,
    serviceLevelId: input.serviceLevelId ?? null,
    freightItemId: input.freightItemId ?? null,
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
    importKey: given.importKey ?? null,
    createdByUserId: actor.id,
    lastUpdatedByUserId: actor.id,
  };
}

/** The first line of every order's timeline. */
function openingEvent(actor: Actor) {
  return {
    fromStatus: null,
    toStatus: ConsignmentStatus.UNASSIGNED,
    actorUserId: actor.id,
    actorEmail: actor.email,
    note: 'Consignment logged',
  };
}

/** Logging an order writes both times at once; the margin is for clocks only. */
const LOGGING_MS = 1_000;

/**
 * Logged, and nobody has done anything to it since: the console's New tab. Every edit,
 * assign, unassign and status change moves `updatedAt`; the distance and the pins the
 * system fills in by itself do not.
 */
export function isNewOrder(o: { status: ConsignmentStatus; createdAt: Date; updatedAt: Date }): boolean {
  return (
    o.status === ConsignmentStatus.UNASSIGNED && o.updatedAt.getTime() - o.createdAt.getTime() <= LOGGING_MS
  );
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
    pickedUpAt: row.pickedUpAt,
    hasReleaseLetter: row.documents.some((d) => d.kind === 'RELEASE_LETTER'),
    // What the grid warns with before a correction, and how it spots a delivery
    // that has no proof.
    proofLegs: row.proofs.map((p) => p.leg),
    invoiceNumber: row.invoiceLine?.invoice.number ?? null,
    route: repo.orderRouteOf(row.routeStops),
    createdAt: row.createdAt,
    isNew: isNewOrder(row),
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
    // For operators; the controller takes it out of a driver's answer.
    invoiceNumber: c.invoiceLine?.invoice.number ?? null,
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
      // Set by hand from the console; such steps are never shown to a driver.
      isOverride: e.isOverride,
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
  opts: { measureDistance?: boolean; importKey?: string } = {},
) {
  const { client, serviceIds, supplied } = checkNewOrder(input, await readOrderFacts([input]));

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
    ...newOrderColumns(input, { orderNo, supplied, importKey: opts.importKey }, actor),
    items: { create: input.items.map(itemColumns) },
    // Names only. What each one costs is the rate card's business, read when
    // the job is invoiced rather than frozen at the moment it was logged.
    services: { create: serviceIds.map((id) => ({ additionalServiceId: id })) },
    trackingEvents: { create: openingEvent(actor) },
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

/** A row of the sheet that parsed, on its way to becoming an order. */
interface ImportRow {
  index: number;
  key: string;
  input: CreateConsignmentInput;
}
type CheckedRow = ImportRow & ReturnType<typeof checkNewOrder>;

/** Reports a row that did not become an order. */
type RefuseRow = (index: number, err: unknown) => void;

/**
 * Log many new orders at once (a spreadsheet import), saved together as one block.
 *
 * **Partial success, like `assignDriverBulk`.** Each row answers to the same schema
 * and the same `checkNewOrder` as a single create, so an imported order is
 * indistinguishable from a typed one. A bad row is reported by its 0-based index and
 * set aside; the rest are saved in a fixed number of statements, however many there
 * are. If that fails, the rows go through `createConsignment` one by one.
 *
 * **Sending the same rows again is safe.** Every order keeps the key of its row, and
 * a key that already made an order is answered with that order.
 *
 * The billable distance is measured afterwards, without awaiting, one order at a
 * time, so 200 rows never fire 200 Google calls at once.
 */
export async function importConsignments(
  rows: unknown[],
  actor: Actor,
  sentKeys?: string[],
): Promise<ImportConsignmentsResult> {
  // Without keys from the console the rows still get some: it is how the fallback
  // tells what was saved from what was not.
  const keys = sentKeys ?? rows.map(() => randomUUID());
  const created: ImportConsignmentsResult['created'] = [];
  const failed: ImportConsignmentsResult['failed'] = [];
  const refuse: RefuseRow = (index, err) => {
    if (err instanceof AppError) {
      failed.push({ index, code: err.code, message: err.message });
    } else {
      console.error('[import] row', index, 'not created', err);
      failed.push({ index, code: 'INTERNAL', message: 'Could not create this order' });
    }
  };

  // The key counts before anything the row says: by now its External ID is taken, by
  // itself, and the row may have been edited since.
  const savedBefore = await repo.findByImportKeys(sentKeys ?? []);
  const parsed: ImportRow[] = [];
  for (const [index, row] of rows.entries()) {
    const key = keys[index];
    const order = savedBefore.get(key);
    if (order) {
      created.push({ index, ...order });
      continue;
    }
    const result = createConsignmentSchema.safeParse(row);
    if (result.success) {
      parsed.push({ index, key, input: result.data });
      continue;
    }
    // The same code the error handler gives a Zod failure on a single create.
    const message = result.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    refuse(index, AppError.badRequest(message));
  }

  const facts = await readOrderFacts(parsed.map((r) => r.input));
  const checked: CheckedRow[] = [];
  for (const row of parsed) {
    const reference = referenceKey(row.input.clientId, suppliedReference(row.input));
    const holder = facts.references.get(reference);
    if (holder?.importKey === row.key) {
      // Another copy of this request saved the row after the keys were read.
      created.push({ index: row.index, id: holder.id, orderNo: holder.orderNo });
      continue;
    }
    try {
      const order = checkNewOrder(row.input, facts);
      checked.push({ ...row, ...order });
      // From here on the rows below find this External ID used, as if it were saved.
      if (order.supplied) facts.references.set(reference, null);
    } catch (err) {
      refuse(row.index, err);
    }
  }

  created.push(...(await saveBlock(checked, actor, refuse)));

  // An order without its pin has nothing to measure yet (see `fillReceiverPins`).
  const noPin = new Set(
    parsed.filter((r) => r.input.receiver.lat === undefined).map((r) => r.index),
  );
  const measurable = created.filter((c) => !noPin.has(c.index)).map((c) => c.id);
  if (measurable.length > 0) void refreshBillableDistances(measurable);

  // Rows are settled at several points; the answer follows the sheet.
  created.sort((a, b) => a.index - b.index);
  failed.sort((a, b) => a.index - b.index);
  return {
    created,
    failed,
    counts: { requested: rows.length, created: created.length, failed: failed.length },
  };
}

/** Numbers first, outside the transaction as in `createConsignment`, then all rows together. */
async function saveBlock(
  rows: CheckedRow[],
  actor: Actor,
  refuse: RefuseRow,
): Promise<ImportConsignmentsResult['created']> {
  if (rows.length === 0) return [];
  try {
    // One run of numbers per customer, handed out in the order of the sheet.
    const numbers = new Map<string, string[]>();
    for (const { client } of rows) {
      if (numbers.has(client.id)) continue;
      const count = rows.filter((r) => r.client.id === client.id).length;
      numbers.set(client.id, await repo.allocateOrderNos(client.id, client.code, count));
    }
    const orders = rows.map((r) => ({
      ...r,
      orderNo: numbers.get(r.client.id)?.shift() as string,
    }));

    const idOf = await repo.createConsignments(
      orders.map((o) => ({
        columns: newOrderColumns(
          o.input,
          { orderNo: o.orderNo, supplied: o.supplied, importKey: o.key },
          actor,
        ),
        items: o.input.items.map(itemColumns),
        serviceIds: o.serviceIds,
      })),
      openingEvent(actor),
    );
    return orders.map(({ index, orderNo }) => ({
      index,
      id: idOf.get(orderNo) as string,
      orderNo,
    }));
  } catch (err) {
    console.warn('[import] block not saved, trying its rows one by one', err);
    return saveOneByOne(rows, actor, refuse);
  }
}

/**
 * For a block that failed: Postgres refuses something in it, or it WAS saved and only
 * the answer was lost, or another copy of the same request came first. The keys tell.
 */
async function saveOneByOne(
  rows: CheckedRow[],
  actor: Actor,
  refuse: RefuseRow,
): Promise<ImportConsignmentsResult['created']> {
  const created: ImportConsignmentsResult['created'] = [];
  const savedBefore = await repo.findByImportKeys(rows.map((r) => r.key));

  for (const { index, key, input } of rows) {
    let order = savedBefore.get(key);
    try {
      order ??= await createConsignment(input, actor, { measureDistance: false, importKey: key });
    } catch (err) {
      // The other copy may be going through the same rows right now. Not being able to
      // ask must not end the import: the rows above would be reported as not created.
      order = (await repo.findByImportKeys([key]).catch(() => null))?.get(key);
      if (!order) refuse(index, err);
    }
    if (order) created.push({ index, id: order.id, orderNo: order.orderNo });
  }
  return created;
}

/**
 * Delivery pins found after the orders were created. Never replaces a pin: those
 * orders are `skipped`, and so are ids that do not exist. Anything that keeps a pin
 * from being saved is thrown, because the console forgets the pins after an answer.
 */
export async function fillReceiverPins(input: PinsBulkInput, actor: Actor) {
  const pins = new Map(
    input.pins.map(({ id, pin, province, postcode }) => [id, { id, ...pin, province, postcode }]),
  );
  const filled = new Set(await repo.fillReceiverPins([...pins.values()], actor.id));

  const ids = [...pins.keys()];
  const updated = ids.filter((id) => filled.has(id));
  if (updated.length > 0) void refreshBillableDistances(updated);
  return { updated, skipped: ids.filter((id) => !filled.has(id)) };
}

export async function getConsignment(id: string) {
  const found = await repo.findFullById(id);
  if (!found) throw AppError.notFound('Consignment not found');
  return toDetail(found);
}

/**
 * `GET /:id`: the order, and how much of its chat the person asking has not read.
 * `driverId` is the driver asking, null for dispatch.
 */
export async function viewConsignment(id: string, driverId: string | null) {
  const [order, chatOf] = await Promise.all([getConsignment(id), chatUnreadOf([id], driverId)]);
  return { ...order, ...chatOf(id) };
}

export async function listConsignments(query: ListConsignmentsQuery) {
  const where = repo.buildWhere(query);
  const { skip, take } = paginate(query.page, query.pageSize);
  // The number settles ties, or a page could repeat a row and miss another: the orders
  // of one imported block all share one created time.
  const orderBy: Prisma.ConsignmentOrderByWithRelationInput[] = [
    { [query.sort]: query.order },
    { orderNo: query.order },
  ];

  const [rows, total] = await Promise.all([
    repo.listSummaries(where, orderBy, skip, take),
    repo.countWhere(where),
  ]);

  // One batched query each for the whole page, folded per order below.
  const ids = rows.map((r) => r.id);
  const [notes, chatOf] = await Promise.all([repo.findOpsLogRows(ids), chatUnreadOf(ids, null)]);
  const opsLogOf = foldOpsLog(notes);

  return {
    data: rows.map((row) => ({
      ...toSummary(row),
      opsLog: opsLogOf.get(row.id) ?? emptyOpsLog(),
      ...chatOf(row.id),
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

  const isArrival = target === ConsignmentStatus.AT_PICKUP || target === ConsignmentStatus.AT_DELIVERY;
  const fix = isArrival && existing.driverId ? await repo.findDriverFix(existing.driverId) : null;

  await repo.changeStatusTx({
    id: consignmentId,
    expected: existing.status,
    expectedDriverId: existing.driverId,
    next: target,
    actorId: actor.id,
    actorEmail: actor.email,
    driverId: existing.driverId,
    note: stepNote(existing, input, actor, fix, new Date()),
    conflictMessage: 'The order changed while you were updating it, please retry',
  });

  return getConsignment(consignmentId);
}

/** An order as a manual step is judged. */
type StepSubject = Pick<
  repo.StepOrder,
  'status' | 'senderLat' | 'senderLng' | 'receiverLat' | 'receiverLng'
>;

/**
 * The rules of a manual step, for one order or many: throws when it may not be taken,
 * else answers what the timeline says about it.
 */
function stepNote(
  order: StepSubject,
  input: ChangeStatusInput,
  actor: Actor,
  fix: ArrivalFix | null,
  now: Date,
): string | null {
  const target = input.status as ConsignmentStatus;
  if (!canTransition(order.status, target, 'MANUAL')) {
    throw AppError.conflict(
      `Cannot move from ${STATUS_LABELS[order.status]} to ${STATUS_LABELS[target]}`,
    );
  }

  const autoNote = arrivalNote(order, target, actor, fix, now);
  const userNote = input.note?.trim() || null;
  return autoNote && userNote ? `${autoNote} · ${userNote}` : (autoNote ?? userNote);
}

/** Who is asking for a bulk status change: drivers may only move their own orders. */
export interface BulkCaller {
  actor: Actor;
  role: string;
  driverId: string | null;
}

/** One order of a bulk step, as the answer names it. */
interface SteppedOrder {
  id: string;
  orderNo: string;
  clientReference: string | null;
}

const stepped = ({ id, orderNo, clientReference }: repo.StepOrder): SteppedOrder => ({
  id,
  orderNo,
  clientReference,
});

/**
 * Move many orders along the same manual step — a driver's route run ("Start
 * route", "Arrived at pickup", "Start deliveries") or a dispatcher acting for one.
 *
 * Each order answers to the SAME rules as `PATCH /:id/status` (`stepNote`), judged
 * under the lock, and those that pass move together in one transaction: a phone on a
 * large route gives up long before a loop would be done. Partial success, in the
 * order asked — the same contract as `unassignDriverBulk`.
 *
 * The route has no role gate, so ownership is checked here, per order, the way
 * `allowOperatorOrAssignedDriver` checks it for the single call: a driver gets
 * the same FORBIDDEN answer, with no order number, for "not yours", "does not
 * exist" and "failed or cancelled", so the bulk call cannot be used to probe
 * which ids are real.
 *
 * A driver's phone may send the step long after the tap (`tapOf`). Then an order that is
 * at or past it already, or that dispatch has taken back since, is `alreadyDone` instead
 * of refused: nothing moves, and the phone goes on with what waits behind it, a proof
 * above all. Everything else is judged, and written, as of the tap.
 */
export async function changeStatusBulk(input: StatusBulkInput, caller: BulkCaller) {
  const ids = [...new Set(input.consignmentIds)];
  const target = input.status as ConsignmentStatus;
  const { actor, driverId } = caller;
  const isDriver = caller.role === 'driver';
  const notYours = AppError.forbidden('This consignment is not assigned to you');
  const tap = tapOf(input, caller.role);

  const { updated, alreadyDone, failed } = await repo.changeStatusMany({
    ids,
    next: target,
    actorId: actor.id,
    actorEmail: actor.email,
    withEvents: tap !== null,
    judge: ({ orders, fixes, events: eventsOf, at }) => {
      const rows: repo.StatusRow[] = [];
      const missed: repo.StatusRow[] = [];
      const updated: SteppedOrder[] = [];
      const alreadyDone: SteppedOrder[] = [];
      const failed: BulkRefusal[] = [];

      for (const id of ids) {
        const order = orders.get(id);
        const events = eventsOf.get(id) ?? [];
        // A driver account without a roster entry owns nothing, not the orders nobody has.
        const theirs = order && driverId && order.driverId === driverId;
        if (isDriver && !(theirs && !isClosedOff(order.status))) {
          const hadIt = theirs || (driverId && events.some((e) => e.driverId === driverId));
          if (tap && order && hadIt) alreadyDone.push(stepped(order));
          else failed.push(bulkRefusal(id, undefined, notYours));
          continue;
        }

        try {
          if (!order) throw AppError.notFound('Consignment not found');
          const fix = tap?.fix ?? fixes.get(order.driverId ?? '') ?? null;

          if (tap && isTapDone(order.status, target, events, tap.occurredAt)) {
            alreadyDone.push(stepped(order));
            const arrivedAt = missedArrival(order, target, events, tap.occurredAt);
            const note = arrivedAt && missedArrivalNote(order, target, actor, fix, tap.occurredAt);
            if (note) {
              const from = BEFORE_ARRIVAL[target]!;
              missed.push({ id, from, driverId: order.driverId, at: arrivedAt, note });
            }
            continue;
          }

          const note = stepNote(order, input, actor, fix, tap?.occurredAt ?? at);
          const when = tap
            ? tapTime({ occurredAt: tap.occurredAt, now: at, after: lastEventAt(events) })
            : at;
          rows.push({ id, from: order.status, driverId: order.driverId, at: when, note });
          updated.push(stepped(order));
        } catch (err) {
          // Anything else is a fault, and must undo the whole step.
          if (!(err instanceof AppError)) throw err;
          failed.push(bulkRefusal(id, order, err));
        }
      }
      return { rows, missed, answer: { updated, alreadyDone, failed } };
    },
  });

  return {
    status: input.status,
    updated,
    ...(tap ? { alreadyDone } : {}),
    failed,
    counts: { requested: ids.length, updated: updated.length, failed: failed.length },
  };
}

/** The step that leads to an arrival. */
const BEFORE_ARRIVAL: Partial<Record<ConsignmentStatus, ConsignmentStatus>> = {
  AT_PICKUP: 'EN_ROUTE_TO_PICKUP',
  AT_DELIVERY: 'EN_ROUTE_TO_DELIVERY',
};

/**
 * What the timeline says about an arrival dispatch had overtaken. Null when the 100 m
 * rule refuses it: then it was no arrival, and the order is past the stop all the same.
 */
function missedArrivalNote(...step: Parameters<typeof arrivalNote>): string | null {
  try {
    return arrivalNote(...step);
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return null;
  }
}

/**
 * Arrival geofence for AT_PICKUP / AT_DELIVERY.
 *
 * A DRIVER must have a fresh fix (POSITION_LIVE_SECONDS) within ARRIVAL_RADIUS_M of
 * the stop's pin, or the change is refused with 422. Fresh at `now`, which for a tap
 * sent late is the tap's own time. Operators and admins are never
 * fenced — dispatch is the backup for a stuck driver — but the driver's distance at
 * that moment is written to the audit note. Returns the auto note, or null when the
 * target is not an arrival.
 */
function arrivalNote(
  order: StepSubject,
  target: ConsignmentStatus,
  actor: Actor,
  fix: ArrivalFix | null,
  now: Date,
): string | null {
  if (target !== ConsignmentStatus.AT_PICKUP && target !== ConsignmentStatus.AT_DELIVERY) {
    return null;
  }

  const isPickup = target === ConsignmentStatus.AT_PICKUP;
  const stopWord = isPickup ? 'pickup' : 'delivery address';
  const stop = isPickup
    ? { lat: order.senderLat, lng: order.senderLng }
    : { lat: order.receiverLat, lng: order.receiverLng };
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
 * Assign many orders to one driver.
 *
 * **Partial success is the contract, not a compromise.** Fifty orders selected on a
 * map are fifty independent decisions: one that has already been collected, or one
 * someone else grabbed a second ago, must not hold back the forty-nine that were
 * fine. The response names every order that did not make it and why, because "3 of 50
 * failed" is useless on its own.
 *
 * Each order answers to the SAME rules as a single assignment (`assignRefusal`),
 * judged under the lock, and those that pass are written in one transaction.
 */
export async function assignDriverBulk(input: BulkAssignInput, actor: Actor) {
  const { assigned, refused } = await repo.assignOrders({
    ids: input.consignmentIds,
    driverId: input.driverId,
    note: input.note,
    actorId: actor.id,
    actorEmail: actor.email,
  });

  await afterLeavingDrivers(assigned);

  /*
   * One notification for the whole batch, and only if something actually landed.
   *
   * A dispatcher assigning twelve orders is a single decision from the driver's
   * point of view, and twelve buzzes in a row is how a driver learns to swipe
   * the app's notifications away without reading them.
   */
  if (assigned.length > 0) void notifyAssignedBulk(input.driverId, assigned.length);

  return {
    driverId: input.driverId,
    assigned: assigned.map((order) => order.id),
    failed: refused,
    counts: {
      requested: assigned.length + refused.length,
      assigned: assigned.length,
      failed: refused.length,
    },
  };
}

/**
 * What follows orders leaving the drivers who had them: they come off the planned
 * routes, and each of those drivers is told once, however many went and only about the
 * ones his phone listed. Never throws; the orders have already moved.
 */
async function afterLeavingDrivers(moved: repo.MovedOrder[]): Promise<void> {
  const drivers = moved.flatMap((order) => order.previousDriverId ?? []);
  if (drivers.length === 0) return;

  const unseen = await ordersNotOnPhones(drivers);
  const removed = new Map<string, RemovedJobs>();
  for (const order of moved) {
    if (order.previousDriverId && !unseen.has(order.id)) {
      noteRemoved(removed, order.previousDriverId, order);
    }
  }

  // Before the pushes, so a phone that refetches on hearing one sees the new route.
  await dropStopsForOrders(moved.flatMap((order) => (order.previousDriverId ? order.id : [])));
  notifyRemovedJobs(removed);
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
 * a job stops being an editable field here. Changing it then is a correction, with
 * a reason: `overrideStatus`.
 */
export async function assignDriver(consignmentId: string, input: AssignDriverInput, actor: Actor) {
  const existing = await repo.findForUpdate(consignmentId);
  if (!existing) throw AppError.notFound('Consignment not found');

  const [driver, standing, previous] = await Promise.all([
    repo.findDriverById(input.driverId),
    repo.findStandingCancellation(consignmentId),
    existing.driverId ? repo.findDriverById(existing.driverId) : null,
  ]);
  const refusal = assignRefusal(existing, driver, standing);
  // A missing driver is always refused; the second half is for the compiler.
  if (refusal || !driver) throw refusal ?? AppError.badRequest('Unknown driver');

  await repo.changeStatusTx({
    id: consignmentId,
    expected: existing.status,
    expectedDriverId: existing.driverId,
    next: ConsignmentStatus.ASSIGNED,
    actorId: actor.id,
    actorEmail: actor.email,
    driverId: driver.id,
    extraData: {
      driverId: driver.id,
      ...(existing.status === ConsignmentStatus.UNASSIGNED ? { assignedAt: new Date() } : {}),
    },
    note: assignNote(previous, driver, input.note),
    conflictMessage: 'The order changed while you were assigning it, please retry',
  });

  // A swap is two events, not one. The driver losing the job needs telling at least
  // as much as the one gaining it.
  await afterLeavingDrivers([{ ...existing, previousDriverId: existing.driverId }]);
  void notifyAssigned(driver.id, existing);

  return getConsignment(consignmentId);
}

/** Detach the driver and return the order to the dispatcher's queue. */
export async function unassignDriver(consignmentId: string, actor: Actor) {
  const existing = await repo.findForUpdate(consignmentId);
  if (!existing) throw AppError.notFound('Consignment not found');

  const refusal = unassignRefusal(existing);
  if (refusal) throw refusal;

  const driver = existing.driverId ? await repo.findDriverById(existing.driverId) : null;

  await repo.changeStatusTx({
    id: consignmentId,
    expected: ConsignmentStatus.ASSIGNED,
    expectedDriverId: existing.driverId,
    next: ConsignmentStatus.UNASSIGNED,
    actorId: actor.id,
    actorEmail: actor.email,
    driverId: existing.driverId,
    extraData: { driverId: null, assignedAt: null },
    note: unassignNote(driver),
    conflictMessage: 'The order changed while you were unassigning it, please retry',
  });

  await afterLeavingDrivers([{ ...existing, previousDriverId: existing.driverId }]);

  return getConsignment(consignmentId);
}

/**
 * Unassign many orders — the mirror of `assignDriverBulk`, with the same
 * partial-success contract, the same single transaction, and one push per driver
 * who lost work rather than one per order.
 */
export async function unassignDriverBulk(input: BulkUnassignInput, actor: Actor) {
  const { unassigned, refused } = await repo.unassignOrders({
    ids: input.consignmentIds,
    actorId: actor.id,
    actorEmail: actor.email,
  });

  await afterLeavingDrivers(unassigned);

  return {
    unassigned: unassigned.map((order) => order.id),
    failed: refused,
    counts: {
      requested: unassigned.length + refused.length,
      unassigned: unassigned.length,
      failed: refused.length,
    },
  };
}

/** Longest value printed in an edit's note, so one long text cannot push the rest out of it. */
const NOTE_VALUE_MAX = 200;
/** `consignment_notes_body_check`. */
const NOTE_BODY_MAX = 2000;

/** A field as an Ops Log line shows it: on one line, and never blank. */
function noteValue(v: string | null | undefined): string {
  return v?.replace(/\s+/g, ' ').trim() || '—';
}

function pinText(lat: number | null, lng: number | null): string | null {
  return lat === null || lng === null ? null : `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
}

/** Everything the order form can change except the items, under the form's own names. */
function editedFields(s: repo.EditSnapshot): Array<[label: string, value: string | null]> {
  return [
    ['Customer', `${s.client.name} (${s.client.code})`],
    ['External ID', s.clientReference],
    ['Service level', s.serviceLevel?.name ?? null],
    ['Freight item', s.freightItem?.name ?? null],
    ['Additional services', s.services.map((x) => x.additionalService.name).join(', ')],
    ['Type', TASK_TYPE_LABELS[s.taskType]],
    ['Priority', PRIORITY_LABELS[s.priority]],
    ['Pickup from', businessStamp(s.pickupAfter)],
    ['Pickup until', businessStamp(s.pickupBefore)],
    ['Delivery from', businessStamp(s.deliverAfter)],
    ['Delivery until', businessStamp(s.deliverBefore)],
    ['Sender name', s.senderName],
    ['Sender phone', s.senderPhone],
    ['Sender email', s.senderEmail],
    ['Pickup address', s.senderLine1],
    ['Pickup city', s.senderCity],
    ['Pickup province', s.senderProvince],
    ['Pickup postal code', s.senderPostcode],
    ['Pickup pin', pinText(s.senderLat, s.senderLng)],
    ['Pickup notes', s.senderInstructions],
    ['Receiver name', s.receiverName],
    ['Receiver phone', s.receiverPhone],
    ['Receiver email', s.receiverEmail],
    ['Delivery address', s.receiverLine1],
    ['Delivery city', s.receiverCity],
    ['Delivery province', s.receiverProvince],
    ['Delivery postal code', s.receiverPostcode],
    ['Delivery pin', pinText(s.receiverLat, s.receiverLng)],
    ['Delivery notes', s.receiverNotes],
    ['Booking note', s.generalNote],
  ];
}

/** `2 × USB-C cable, ref LKA001450626, 0.26 lb, 10 × 7 × 5 in` */
function itemText(i: repo.EditSnapshot['items'][number]): string {
  const dims = [i.lengthIn, i.widthIn, i.heightIn];
  return [
    `${i.qty} × ${i.description}`,
    i.barcode ? `ref ${i.barcode}` : null,
    i.weightLb === null ? null : `${Number(i.weightLb)} lb`,
    dims.every((d) => d === null)
      ? null
      : `${dims.map((d) => (d === null ? '?' : Number(d))).join(' × ')} in`,
  ]
    .filter((part) => part !== null)
    .join(', ');
}

/**
 * One `Label: old → new` line per field an edit really changed.
 *
 * Both sides are read from the database, not taken from the request: the form
 * always sends every field, and what is stored can differ from what was sent.
 */
function changedLines(before: repo.EditSnapshot, after: repo.EditSnapshot): string[] {
  const clip = (v: string) => (v.length > NOTE_VALUE_MAX ? `${v.slice(0, NOTE_VALUE_MAX - 1)}…` : v);
  const lines: string[] = [];
  const compare = (label: string, from: string | null | undefined, to: string | null | undefined) => {
    const a = noteValue(from);
    const b = noteValue(to);
    if (a !== b) lines.push(`${label}: ${clip(a)} → ${clip(b)}`);
  };

  const now = editedFields(after);
  editedFields(before).forEach(([label, value], i) => compare(label, value, now[i][1]));

  const itemsNow = new Map(after.items.map((i) => [i.id, i]));
  for (const item of before.items) {
    const kept = itemsNow.get(item.id);
    compare('Item', itemText(item), kept && itemText(kept));
    itemsNow.delete(item.id);
  }
  for (const added of itemsNow.values()) compare('Item', null, itemText(added));

  return lines;
}

/**
 * Edit an order, at any status.
 *
 * Until the run starts it is a draft and an edit is just an edit. After that it is
 * a correction to work under way, or to history, so the operator says why: the
 * reason and what changed go into the Ops Log in the same transaction, and the
 * driver is told if the job is still theirs to do.
 */
export async function updateConsignment(
  id: string,
  input: UpdateConsignmentInput,
  actor: Actor,
) {
  const existing = await repo.findForUpdate(id);
  if (!existing) throw AppError.notFound('Consignment not found');

  const requireReason = (status: ConsignmentStatus) => {
    if (!isBeforeStart(status) && !input.editReason) {
      throw new AppError(400, 'EDIT_REASON_REQUIRED', 'Say why this order is being changed');
    }
  };
  requireReason(existing.status);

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
  // The form always sends the level. The order's own is not checked again: one that
  // was retired since must not block correcting the rest of the order.
  if (input.serviceLevelId === null) {
    data.serviceLevel = { disconnect: true };
  } else if (
    input.serviceLevelId !== undefined &&
    input.serviceLevelId !== existing.serviceLevelId
  ) {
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
      : await resolveServices(input.additionalServiceIds, await repo.findServiceIds(id));

  // A moved pin voids the stored distance in the same write, so a stale figure
  // can never be billed; it is measured again just after. (A block sent
  // without lat/lng clears that pin, which counts as a move.)
  const pinMoved = (
    sent: { lat?: number; lng?: number } | undefined,
    lat: number | null,
    lng: number | null,
  ) => sent !== undefined && ((sent.lat ?? null) !== lat || (sent.lng ?? null) !== lng);
  const receiverMoved = pinMoved(input.receiver, existing.receiverLat, existing.receiverLng);
  const pinsMoved = receiverMoved || pinMoved(input.sender, existing.senderLat, existing.senderLng);
  if (pinsMoved) data.billableDistanceM = null;

  const author = input.editReason ? await repo.findNoteAuthor(actor.id) : null;
  const before = (await isStopOnPhone(existing)) ? await repo.findFullById(id) : null;

  const edit = await repo.updateConsignmentTx({
    id,
    data,
    items: input.items?.map((i) => ({ id: i.id, columns: itemColumns(i) })),
    // Replaces the whole set, including with nothing: the form sends the
    // tick-list as it stands, so an empty array legitimately means "none left".
    serviceIds,
    guard: requireReason,
    noteFor: (status, before, after) => {
      const lines = changedLines(before, after);
      if (lines.length === 0) return null;
      return {
        kind: 'NOTE',
        body: [`Edited while ${STATUS_LABELS[status]}: ${input.editReason}`, ...lines]
          .join('\n')
          .slice(0, NOTE_BODY_MAX),
        statusAtWrite: status,
        driverIdAtWrite: before.driver?.id ?? null,
        driverNameAtWrite: before.driver?.name ?? null,
        authorUserId: actor.id,
        authorName: author?.name.trim() || actor.email,
        authorRole: author?.role ?? actor.role ?? 'operator',
      };
    },
  });

  if (pinsMoved) void refreshBillableDistance(id);
  if (receiverMoved) await moveStopPin(id);

  const after = await repo.findFullById(id);
  if (!after) throw AppError.notFound('Consignment not found');

  // Nothing to tell anyone when the save changed nothing, once the run is over, or
  // before it starts, unless the order is already a stop on the driver's phone.
  const changed = edit.logged || (before !== null && changedLines(before, after).length > 0);
  if (changed && edit.driverId && isOpen(edit.status)) {
    void notifyJobsChanged(edit.driverId, { gained: [], updated: [after] });
  }

  return toDetail(after);
}

/** Whether an order not started yet is on its driver's phone as a stop of a route he was sent. */
async function isStopOnPhone(order: {
  id: string;
  status: ConsignmentStatus;
  driverId: string | null;
}): Promise<boolean> {
  if (order.status !== ConsignmentStatus.ASSIGNED || !order.driverId) return false;
  const onSentRoute = await repo.countWhere({
    id: order.id,
    routeStops: { some: { route: { status: 'ACTIVE', sentAt: { not: null } } } },
  });
  return onSentRoute > 0 && !(await ordersNotOnPhones([order.driverId])).has(order.id);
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
