import { ConsignmentStatus } from '@prisma/client';

/**
 * Which mechanism is allowed to traverse an edge.
 *
 * - ASSIGNMENT — attaching/detaching a driver (Feature 2)
 * - MANUAL     — an operator/driver moving the job along (Feature 4)
 * - POD        — completed only by uploading proof of delivery (Feature 3)
 *
 * Gating edges (rather than just listing legal targets) is what makes it
 * impossible for the generic status endpoint to mark goods collected or
 * delivered without proof.
 */
export type Gate = 'ASSIGNMENT' | 'MANUAL' | 'POD';

export const TRANSITIONS: Record<
  ConsignmentStatus,
  Partial<Record<ConsignmentStatus, Gate>>
> = {
  UNASSIGNED: {
    ASSIGNED: 'ASSIGNMENT',
  },
  ASSIGNED: {
    UNASSIGNED: 'ASSIGNMENT',
    EN_ROUTE_TO_PICKUP: 'MANUAL',
  },
  EN_ROUTE_TO_PICKUP: {
    AT_PICKUP: 'MANUAL',
  },
  AT_PICKUP: {
    PICKED_UP: 'POD', // pickup leg only
  },
  PICKED_UP: {
    EN_ROUTE_TO_DELIVERY: 'MANUAL',
  },
  EN_ROUTE_TO_DELIVERY: {
    AT_DELIVERY: 'MANUAL',
  },
  AT_DELIVERY: {
    DELIVERED: 'POD', // delivery leg only
  },
  DELIVERED: {}, // terminal
  // Neither is a step on the path: an operator closes an order off, or reopens
  // it, only through override-status (consignments.override.service.ts).
  FAILED: {},
  CANCELLED: {},
};

/** True only if `from -> to` exists AND is traversable by this mechanism. */
export function canTransition(
  from: ConsignmentStatus,
  to: ConsignmentStatus,
  via: Gate,
): boolean {
  return TRANSITIONS[from]?.[to] === via;
}

/** The gate guarding `from -> to`, or undefined if the edge does not exist. */
export function gateFor(
  from: ConsignmentStatus,
  to: ConsignmentStatus,
): Gate | undefined {
  return TRANSITIONS[from]?.[to];
}

/**
 * Targets a plain status change may set. PICKED_UP / DELIVERED are absent by
 * construction (POD-gated) and so are ASSIGNED / UNASSIGNED (assignment-gated).
 */
export const MANUAL_STATUS_TARGETS = [
  ConsignmentStatus.EN_ROUTE_TO_PICKUP,
  ConsignmentStatus.AT_PICKUP,
  ConsignmentStatus.EN_ROUTE_TO_DELIVERY,
  ConsignmentStatus.AT_DELIVERY,
] as const;

/** The path itself, in order. FAILED and CANCELLED are not steps on it. */
export const STATUS_ORDER: readonly ConsignmentStatus[] = [
  ConsignmentStatus.UNASSIGNED,
  ConsignmentStatus.ASSIGNED,
  ConsignmentStatus.EN_ROUTE_TO_PICKUP,
  ConsignmentStatus.AT_PICKUP,
  ConsignmentStatus.PICKED_UP,
  ConsignmentStatus.EN_ROUTE_TO_DELIVERY,
  ConsignmentStatus.AT_DELIVERY,
  ConsignmentStatus.DELIVERED,
];

/** How far along the path a status is; -1 for FAILED and CANCELLED. */
export function stepOf(status: ConsignmentStatus): number {
  return STATUS_ORDER.indexOf(status);
}

/**
 * Work still to be done. This is what "not Delivered" used to mean, and it no
 * longer does: a failed or cancelled order is not delivered either. Every list,
 * load count, alert and map that asks "what is still open?" reads this one.
 */
export const OPEN_STATUSES: ConsignmentStatus[] = STATUS_ORDER.filter(
  (s) => s !== ConsignmentStatus.DELIVERED,
);

/** Ended without a delivery. The driver, if any, is kept for the record. */
export const CLOSED_OFF_STATUSES: ConsignmentStatus[] = [
  ConsignmentStatus.FAILED,
  ConsignmentStatus.CANCELLED,
];

/**
 * What a driver's phone may ever be sent. Installed app builds do not know
 * FAILED or CANCELLED, so those orders are closed to the driver everywhere.
 */
export const DRIVER_VISIBLE_STATUSES: ConsignmentStatus[] = [...STATUS_ORDER];

export const TERMINAL_STATUSES: ConsignmentStatus[] = [
  ConsignmentStatus.DELIVERED,
  ...CLOSED_OFF_STATUSES,
];

export function isOpen(status: string): boolean {
  return (OPEN_STATUSES as string[]).includes(status);
}

export function isClosedOff(status: string): boolean {
  return (CLOSED_OFF_STATUSES as string[]).includes(status);
}

/**
 * The run has not started, so nothing real can be contradicted by an edit. From
 * then on an order can still be edited, but the operator says why.
 */
export function isBeforeStart(status: ConsignmentStatus): boolean {
  return status === ConsignmentStatus.UNASSIGNED || status === ConsignmentStatus.ASSIGNED;
}

/**
 * A quote can change until the run starts, whatever may be edited on the order:
 * the customer was quoted a price before the work began.
 */
export function isQuoteOpen(status: ConsignmentStatus): boolean {
  return isBeforeStart(status);
}
