import { ConsignmentStatus } from '@prisma/client';
import { STATUS_LABELS } from '../../constants/enums.js';
import { businessDate, zonedParts } from '../../utils/businessTime.js';
import { AppError } from '../../utils/httpError.js';

/*
 * Who may be given which order, and who may lose one.
 *
 * Pure, so single assign, bulk assign, route planning and route cancelling cannot
 * disagree: they load the facts and ask here.
 */

export interface AssignableDriver {
  id: string;
  name: string;
  active: boolean;
  onShift: boolean;
}

/** The customer's cancellation in the Ops Log that has not been withdrawn. */
export interface StandingCancellation {
  createdAt: Date;
  authorName: string;
}

export interface StartedOption {
  /**
   * Orders under way to the pickup, or at it, may lose their driver too. Only a
   * route does that; a plain (un)assign leaves work that has begun alone.
   */
  startedToo?: boolean;
}

/** One order of a batch that did not go through, and why. */
export interface BulkRefusal {
  id: string;
  /** Both numbers are null when it does not exist, or the caller may not learn that it does. */
  orderNo: string | null;
  clientReference: string | null;
  code: string;
  message: string;
}

export function bulkRefusal(
  id: string,
  order: { orderNo: string; clientReference: string | null } | undefined,
  why: AppError,
): BulkRefusal {
  return {
    id,
    orderNo: order?.orderNo ?? null,
    clientReference: order?.clientReference ?? null,
    code: why.code,
    message: why.message,
  };
}

/**
 * Put every order asked for through `refusalOf`. Both lists keep the order the ids
 * were asked in, which is how every bulk answer reads; `found` may be in any.
 */
export function sortOrders<T extends { id: string; orderNo: string; clientReference: string | null }>(
  askedIds: readonly string[],
  found: readonly T[],
  refusalOf: (order: T) => AppError | null,
): { accepted: T[]; refused: BulkRefusal[] } {
  const orders = new Map(found.map((o) => [o.id, o]));
  const accepted: T[] = [];
  const refused: BulkRefusal[] = [];

  for (const id of new Set(askedIds)) {
    const order = orders.get(id);
    const why = order ? refusalOf(order) : AppError.notFound('Consignment not found');
    if (why) refused.push(bulkRefusal(id, order, why));
    else if (order) accepted.push(order);
  }
  return { accepted, refused };
}

/** Begun, but nothing collected yet: the driver can still lose the order without losing a parcel. */
export function isStartedNotCollected(status: ConsignmentStatus): boolean {
  return status === ConsignmentStatus.EN_ROUTE_TO_PICKUP || status === ConsignmentStatus.AT_PICKUP;
}

/** `2026-08-13 14:05` in the business time zone, for messages and notes. */
export function businessStamp(at: Date): string {
  const p = zonedParts(at);
  const hh = String(p.hour).padStart(2, '0');
  const mm = String(p.minute).padStart(2, '0');
  return `${businessDate(at)} ${hh}:${mm}`;
}

/**
 * Why this driver cannot be given any work, or null.
 *
 * A driver who has not clocked on is not carrying the app, so they will never see
 * the job and dispatch cannot see where they are. The console greying them out is
 * only presentation; this is the enforcement. A conflict rather than a bad request,
 * because the same call succeeds the moment they clock on.
 *
 * Orders they already hold are not touched when they clock off: work in progress
 * must not evaporate at the end of a shift.
 */
export function driverRefusal(driver: Omit<AssignableDriver, 'id'> | null): AppError | null {
  if (!driver) return AppError.badRequest('Unknown driver');
  if (!driver.active) return AppError.badRequest(`Driver "${driver.name}" is inactive`);
  if (!driver.onShift) {
    return AppError.conflict(
      `Driver "${driver.name}" is off shift — they must clock on before taking new work`,
    );
  }
  return null;
}

/** Why this driver cannot be given this order, or null. */
export function assignRefusal(
  order: { status: ConsignmentStatus; driverId: string | null },
  driver: AssignableDriver | null,
  standing: StandingCancellation | null,
  opts: StartedOption = {},
): AppError | null {
  const { status } = order;

  // Whoever the driver is, a closed-off order is reopened first, not assigned. Not
  // checked after the driver as the standing cancellation below is: the console
  // reopens a cancelled order and gives it its driver in one step, so a driver who
  // cannot take it leaves the order cancelled.
  if (status === ConsignmentStatus.CANCELLED) return cancellationOnFile(standing);
  if (status === ConsignmentStatus.FAILED) {
    return AppError.conflict('This order is marked Failed. Restart it to assign a driver.');
  }

  const unavailable = driverRefusal(driver);
  if (!driver || unavailable) return unavailable;

  const free =
    status === ConsignmentStatus.UNASSIGNED ||
    status === ConsignmentStatus.ASSIGNED ||
    (opts.startedToo === true && isStartedNotCollected(status));
  if (!free) {
    return AppError.conflict(
      `The driver can no longer be changed once the order is ${STATUS_LABELS[status]}`,
    );
  }

  if (status === ConsignmentStatus.ASSIGNED && order.driverId === driver.id) {
    return AppError.conflict(`Already assigned to ${driver.name}`);
  }

  // The order is normally CANCELLED too and was refused above; this catches the
  // ones cancelled before that was a status (backfillCancelled.sql). Last on
  // purpose: such an order is reinstated first and assigned second, in two calls,
  // so this answer has to mean that the cancellation is the only thing in the way.
  return standing ? cancellationOnFile(standing) : null;
}

/**
 * Why this order cannot go back to the queue, or null. Failed and cancelled orders
 * are refused too: they keep their driver, as the record of who had the job.
 */
export function unassignRefusal(
  order: { status: ConsignmentStatus },
  opts: StartedOption = {},
): AppError | null {
  const { status } = order;
  if (status === ConsignmentStatus.ASSIGNED) return null;
  if (opts.startedToo && isStartedNotCollected(status)) return null;
  return status === ConsignmentStatus.UNASSIGNED
    ? AppError.conflict('No driver is assigned to this order')
    : AppError.conflict(
        `The driver cannot be removed once the order is ${STATUS_LABELS[status]}`,
      );
}

/**
 * The refusal the console answers with its "Reinstate & assign" window. `note` is
 * the customer's cancellation in the Ops Log; there is none when an operator set
 * the status by hand.
 */
export function cancellationOnFile(note: StandingCancellation | null): AppError {
  return new AppError(
    409,
    'CANCELLATION_ON_FILE',
    note
      ? `Cancelled by customer ${businessStamp(note.createdAt)} (${note.authorName}). Reinstate it in the Ops Log before assigning.`
      : 'This order is cancelled. Reinstate it to assign a driver.',
  );
}

/** What the timeline says about an assignment. `given` is the operator's own note. */
export function assignNote(
  from: { id: string; name: string } | null,
  to: { id: string; name: string },
  given?: string,
): string {
  if (given !== undefined) return given;
  if (!from) return `Assigned to ${to.name}`;
  // The same driver again: a started order that a route sends back to the beginning.
  if (from.id === to.id) return `Restarted with ${to.name}`;
  return `Reassigned from ${from.name} to ${to.name}`;
}

export function unassignNote(from: { name: string } | null, given?: string): string {
  return given ?? (from ? `Unassigned from ${from.name}` : 'Driver removed');
}
