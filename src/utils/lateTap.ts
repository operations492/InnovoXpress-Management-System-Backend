import type { ConsignmentStatus, PodLeg } from '@prisma/client';
import { isClosedOff, stepOf } from '../constants/statusFlow.js';
import type { ArrivalFix } from './geo.js';
import {
  arrivalBefore,
  visitEndedByDispatchAt,
  type StatusEvent,
  type VisitEvent,
} from './stopWait.js';

/*
 * A step or a proof that a driver's phone sends later, because it had no signal when
 * they tapped. The phone says when and where that was (`occurredAt`, `fix`); these are
 * the rules for believing it. Pure: the caller loads what the order has been through.
 */

/** What an order has been through, as a tap is judged on it. */
export interface TapEvent extends VisitEvent {
  fromStatus: string | null;
}

/** When the driver tapped, and where the phone was. */
export interface Tap {
  occurredAt: Date;
  fix: ArrivalFix | null;
}

/**
 * What a request says about its tap. Null means it is about now, as everything was
 * before: older apps send no time. Only a driver's phone works without signal, so only
 * a driver's word is taken.
 */
export function tapOf(
  sent: {
    occurredAt?: Date;
    fix?: { lat: number; lng: number; accuracyM?: number; recordedAt: Date };
  },
  role: string,
): Tap | null {
  if (role !== 'driver' || !sent.occurredAt) return null;
  const { occurredAt, fix } = sent;
  return { occurredAt, fix: fix ? { ...fix, accuracyM: fix.accuracyM ?? null } : null };
}

/**
 * The time to record for something a phone did at `occurredAt`.
 *
 * The phone's clock is believed except where it cannot be right: never in the future,
 * never before `after` (what the order had already been through), and never later than
 * `until` (when dispatch says the stop was over).
 */
export function tapTime(input: {
  occurredAt: Date;
  now: Date;
  after?: Date | null;
  until?: Date | null;
}): Date {
  const { occurredAt, now, after, until } = input;
  const latest = Math.min(now.getTime(), until?.getTime() ?? Infinity);
  // One millisecond on: steps are read back in time order, so no two may share a moment.
  const earliest = after ? after.getTime() + 1 : -Infinity;
  return new Date(Math.min(Math.max(occurredAt.getTime(), earliest), latest));
}

export function lastEventAt(events: readonly StatusEvent[]): Date | null {
  return events.reduce<Date | null>(
    (last, e) => (!last || e.recordedAt > last ? e.recordedAt : last),
    null,
  );
}

/**
 * Whether dispatch moved the order BACK, or closed it off, after this tap. The tap then
 * belongs to an attempt that no longer counts. A correction that only helped the order
 * forward takes nothing back.
 */
export function takenBackSince(events: readonly TapEvent[], occurredAt: Date): boolean {
  return events.some((e) => {
    if (!e.isOverride || e.recordedAt <= occurredAt) return false;
    const from = stepOf(e.fromStatus as ConsignmentStatus);
    // -1 is FAILED or CANCELLED. Reopening one starts a new attempt as well.
    return from === -1 || stepOf(e.toStatus as ConsignmentStatus) < from;
  });
}

/**
 * Whether what was signed at `occurredAt` is history by now. For a stop that already
 * has its proof (`filled`), any change by dispatch since then means that they filled it.
 *
 * It says more than `visitEndedByDispatchAt`, which needs the driver's arrival on
 * record: without signal that is just what is missing.
 */
export function overruledSince(
  events: readonly TapEvent[],
  occurredAt: Date,
  filled: boolean,
): boolean {
  return filled
    ? events.some((e) => e.isOverride && e.recordedAt > occurredAt)
    : takenBackSince(events, occurredAt);
}

/** Nothing left to do for this step: the order is there or past it, or the tap no longer counts. */
export function isTapDone(
  status: ConsignmentStatus,
  target: ConsignmentStatus,
  events: readonly TapEvent[],
  occurredAt: Date,
): boolean {
  return (
    isClosedOff(status) ||
    stepOf(target) <= stepOf(status) ||
    takenBackSince(events, occurredAt)
  );
}

/** When each stop of an order was over; null while it is not. */
interface StopTimes {
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
}

const overAt = (order: StopTimes, leg: PodLeg) =>
  leg === 'PICKUP' ? order.pickedUpAt : order.deliveredAt;

/**
 * The arrival to add to the history when dispatch had moved the order past the stop
 * before the driver's "Arrived" got here; null when there is nothing to add. Without it
 * the waiting there, billed from the arrival to the proof, would be lost.
 */
export function missedArrival(
  order: StopTimes,
  target: ConsignmentStatus,
  events: readonly TapEvent[],
  occurredAt: Date,
): Date | null {
  const leg: PodLeg | null =
    target === 'AT_PICKUP' ? 'PICKUP' : target === 'AT_DELIVERY' ? 'DELIVERY' : null;
  const doneAt = leg && overAt(order, leg);
  if (!leg || !doneAt) return null;
  if (arrivalBefore(events, leg, doneAt) || takenBackSince(events, occurredAt)) return null;

  // After any earlier step dispatch set meanwhile, or that step would cancel it again.
  const earlier = events.filter((e) => {
    const step = stepOf(e.toStatus as ConsignmentStatus);
    return step !== -1 && step < stepOf(target) && e.recordedAt < doneAt;
  });
  const at = tapTime({ occurredAt, now: doneAt, after: lastEventAt(earlier) });
  return at < doneAt ? at : null;
}

/**
 * When a parcel or a paper was signed for at a stop: when the driver tapped, but not
 * before the Arrived it belongs to, nor after dispatch says the stop was over.
 *
 * One that is kept as history (`late`) belongs to that driver's own visit. The order may
 * have been driven again since, by someone else, and those times are not theirs.
 */
export function handoverTime(input: {
  occurredAt: Date;
  now: Date;
  leg: PodLeg;
  driverId: string;
  order: StopTimes & { createdAt: Date };
  events: readonly VisitEvent[];
  late: boolean;
}): Date {
  const { occurredAt, now, leg, driverId, order, events, late } = input;
  const until = late ? visitEndedByDispatchAt(events, leg, driverId) : overAt(order, leg);
  const steps = late ? events.filter((e) => e.driverId === driverId && !e.isOverride) : events;
  const after = arrivalBefore(steps, leg, until ?? now) ?? order.createdAt;
  return tapTime({ occurredAt, now, after, until });
}
