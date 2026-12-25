import type { ConsignmentStatus, PodLeg } from '@prisma/client';
import { stepOf } from '../constants/statusFlow.js';

export interface StatusEvent {
  toStatus: string;
  recordedAt: Date;
}

export interface VisitEvent extends StatusEvent {
  driverId: string | null;
  isOverride: boolean;
}

/** The status that says the driver is at this stop. */
export const ARRIVED: Record<PodLeg, ConsignmentStatus> = { PICKUP: 'AT_PICKUP', DELIVERY: 'AT_DELIVERY' };

/**
 * When the driver arrived for THIS proof: the last arrival at that stop, at or
 * before the proof. Null when the step was never recorded.
 *
 * An order can be moved back and driven again, so there may be several arrivals.
 * Moving it back before the stop forgets the earlier one; otherwise a restart
 * the next morning would be billed as a night of waiting. Takes the events in
 * any order.
 */
export function arrivalBefore(events: readonly StatusEvent[], leg: PodLeg, provedAt: Date): Date | null {
  const target = ARRIVED[leg];
  const targetStep = stepOf(target);
  const past = events
    .filter((e) => e.recordedAt.getTime() <= provedAt.getTime())
    .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());

  let arrived: Date | null = null;
  for (const event of past) {
    if (event.toStatus === target) arrived = event.recordedAt;
    else {
      const step = stepOf(event.toStatus as ConsignmentStatus);
      // -1 is FAILED or CANCELLED: neither says the driver left the stop.
      if (step !== -1 && step < targetStep) arrived = null;
    }
  }
  return arrived;
}

/**
 * When dispatch moved the order by hand after this driver last reached the stop;
 * null when the driver never got there, or nobody moved it since. This is what
 * tells "the driver was there and we took it back" from "the driver never got
 * there": the order's status is the same in both. Takes the events in any order.
 */
export function visitEndedByDispatchAt(
  events: readonly VisitEvent[],
  leg: PodLeg,
  driverId: string,
): Date | null {
  const inOrder = [...events].sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  const arrival = inOrder
    .filter((e) => e.toStatus === ARRIVED[leg] && e.driverId === driverId)
    .at(-1);
  if (!arrival) return null;
  const override = inOrder.find(
    (e) => e.isOverride && e !== arrival && e.recordedAt >= arrival.recordedAt,
  );
  return override?.recordedAt ?? null;
}
