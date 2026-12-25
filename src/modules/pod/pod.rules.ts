import { ConsignmentStatus, PodLeg } from '@prisma/client';
import { STATUS_LABELS } from '../../constants/enums.js';
import { canTransition, isClosedOff, stepOf } from '../../constants/statusFlow.js';
import { AppError } from '../../utils/httpError.js';
import { handoverTime, overruledSince, type Tap, type TapEvent } from '../../utils/lateTap.js';
import { mainNumber } from '../../utils/orderNumber.js';
import { matchScan, scanKeysOf, type ScannableOrder } from '../../utils/scanMatch.js';
import { visitEndedByDispatchAt } from '../../utils/stopWait.js';
import type { StopPaperwork } from '../orderDocs/orderDocs.service.js';

/*
 * What a proof that arrives means for its order, and why one is refused.
 *
 * Pure, so one proof and a batch of a thousand cannot disagree: they load the facts
 * and ask here, before the upload and again when they write.
 */

/**
 * Each leg closes one half of the job, and each has exactly one status it may be
 * captured from. Capturing proof at the wrong moment is a 409, not a silent
 * overwrite.
 */
export const LEG_RULES = {
  [PodLeg.PICKUP]: {
    from: ConsignmentStatus.AT_PICKUP,
    to: ConsignmentStatus.PICKED_UP,
    stamp: 'pickedUpAt' as const,
    label: 'Pickup',
  },
  [PodLeg.DELIVERY]: {
    from: ConsignmentStatus.AT_DELIVERY,
    to: ConsignmentStatus.DELIVERED,
    stamp: 'deliveredAt' as const,
    label: 'Delivery',
  },
};

/** Who is asking, beyond the account: a driver's late proof is not an operator's. */
export interface PodCaller {
  role: string;
  driverId: string | null;
}

/** The driver sending it, or null for an operator. */
export function senderOf(caller: PodCaller | undefined): string | null {
  return caller?.role === 'driver' ? caller.driverId : null;
}

/** An order and one of its stops, as they are now. */
export interface StopFacts {
  order: ScannableOrder & {
    id: string;
    status: ConsignmentStatus;
    driverId: string | null;
    createdAt: Date;
    pickedUpAt: Date | null;
    deliveredAt: Date | null;
  };
  /** Everything that happened to the order, in any order. */
  events: TapEvent[];
  /** The stop has a current proof. */
  proved: boolean;
  /** How this very send is stored already: it counted once, or was only ever history. */
  stored: 'COUNTED' | 'HISTORY' | null;
}

export type ProofFacts = StopFacts & StopPaperwork;

/**
 * What to do with a proof that arrives.
 *
 * REPLAY   this very send is stored already; say again what it became (`stored`)
 * CAPTURE  the ordinary flow, with all its checks (`captureRefusal`)
 * ATTACH   dispatch moved the order past this stop; give it the proof it lacks
 * HISTORY  keep it, but it no longer counts for the stop
 */
export interface Decision {
  action: 'REPLAY' | 'CAPTURE' | 'ATTACH' | 'HISTORY';
  facts: ProofFacts;
  /** The driver sending it, or null for an operator. */
  driverId: string | null;
  /** That driver has the order now, rather than having had it. */
  holdsOrder: boolean;
  /** Whether the answer may carry links to the order's proofs. */
  mayRead: boolean;
}

/**
 * Decide what a proof means for the order as it is NOW, or why its sender has
 * nothing to do with it.
 *
 * A phone without signal keeps a proof and sends it later, and by then dispatch may
 * have moved the order, closed it off or given it to someone else. The installed app
 * deletes its copy on a 2xx, 400, 403, 404, 413 or 422, and stops its whole queue on
 * a 409. So whatever a driver really captured is answered with a 2xx and kept
 * somewhere; only what never happened is refused, as it always was.
 *
 * For an operator only the repeat is special: they are at a desk and can read a
 * refusal.
 *
 * `tap` is there when the phone says when the proof was taken. A proof from before
 * dispatch took the order back is then known for what it is.
 */
export function decide(
  facts: ProofFacts | undefined,
  leg: PodLeg,
  caller: PodCaller | undefined,
  tap: Tap | null,
): Decision | AppError {
  const rule = LEG_RULES[leg];
  const isDriver = caller?.role === 'driver';
  const driverId = senderOf(caller);
  const holdsOrder = driverId !== null && facts?.order.driverId === driverId;

  // The same answer for an order that is not theirs and one that does not exist. Having
  // had it is the question `allowOperatorOrDriverWhoHadIt` asks too: a batch names its
  // orders in the body, so it cannot get the answer from that middleware.
  const hadIt = driverId !== null && facts?.events.some((e) => e.driverId === driverId);
  if (isDriver && !holdsOrder && !hadIt) {
    return AppError.forbidden('This consignment is not assigned to you');
  }
  if (!facts) return AppError.notFound('Consignment not found');

  const { order, proved } = facts;
  const closedOff = isClosedOff(order.status);
  const decision = (action: Decision['action']): Decision => ({
    action,
    facts,
    driverId,
    holdsOrder,
    mayRead: !isDriver || (holdsOrder && !closedOff),
  });

  // A retry of a request whose response was lost should not look like a
  // conflict — that is the normal case on a phone with poor signal.
  if (facts.stored) return decision('REPLAY');

  if (!driverId) return decision('CAPTURE');
  if (!holdsOrder || closedOff) return decision('HISTORY');

  const step = stepOf(order.status);
  if (step >= stepOf(rule.to) && !proved) return decision('ATTACH');
  // Not at `rule.from` itself: there the driver has arrived again, and what they
  // send is the new proof the stop is waiting for. With a proof in its place already,
  // this one is the driver's own all the same: dispatch filled the stop, not they.
  if (
    (proved || step < stepOf(rule.from)) &&
    visitEndedByDispatchAt(facts.events, leg, driverId)
  ) {
    return decision('HISTORY');
  }
  // At `rule.from` as well: with its time known, an old proof cannot pass for the new one.
  if (tap && overruledSince(facts.events, tap.occurredAt, proved)) return decision('HISTORY');
  return decision('CAPTURE');
}

/**
 * The barcode the app read must belong to this order — a parcel from another order is
 * exactly what the scan exists to catch. The answer names the number on the parcel.
 */
export function scanRefusal({ order }: StopFacts, scanCode: string): AppError | null {
  if (matchScan(scanCode, scanKeysOf(order))) return null;
  return new AppError(
    409,
    'SCAN_MISMATCH',
    `That barcode does not belong to ${mainNumber(order)}`,
  );
}

/**
 * Why an ordinary proof cannot be captured now, or null. The codes are the ones a
 * batch reports per order.
 */
export function captureRefusal(
  facts: ProofFacts,
  leg: PodLeg,
  scanCode?: string,
): AppError | null {
  const rule = LEG_RULES[leg];
  const { order, proved, unsigned } = facts;

  if (proved) {
    return new AppError(
      409,
      'ALREADY_PICKED_UP',
      `The ${rule.label.toLowerCase()} proof has already been captured`,
    );
  }

  if (order.status !== rule.from) {
    return new AppError(
      409,
      'WRONG_STATUS',
      `${rule.label} proof can only be captured when the order is ` +
        `${STATUS_LABELS[rule.from]} — it is currently ${STATUS_LABELS[order.status]}`,
    );
  }

  if (!order.driverId) {
    return AppError.conflict('The order has no driver, so nobody can capture proof for it');
  }

  if (!canTransition(order.status, rule.to, 'POD')) {
    return AppError.conflict('That status change is not allowed');
  }

  // Optional: an app that sends no code is not checked.
  const wrongParcel = scanCode ? scanRefusal(facts, scanCode) : null;
  if (wrongParcel) return wrongParcel;

  /*
   * Paperwork gate. A document the operator marked "sign at this stop" must have
   * its signature before the leg may be closed - that flag is a rule, not a hint.
   *
   * A signature this driver took at the same visit counts even if dispatch archived
   * it by moving the order and back: it returns with the proof.
   *
   * There is deliberately NO waive path: clearing the requirement is an operator
   * action on the document itself, which leaves a record of who decided the stop
   * could go unsigned. The cost is real and was accepted - a driver whose
   * signature pad is dead cannot close the stop until dispatch clears the flag.
   */
  if (unsigned.length) {
    return new AppError(
      409,
      'DOCUMENTS_UNSIGNED',
      `The ${unsigned.join(' and ')} must be signed at this stop before proof can be captured`,
    );
  }

  return null;
}

/**
 * When the parcel changed hands. An older app sends no time and its late proof may be
 * hours late, so for one of those it is the earliest moment by which the stop was surely
 * over.
 */
export function handoverAt(
  { action, facts }: Decision,
  leg: PodLeg,
  driverId: string,
  now: Date,
  tap: Tap | null,
): Date {
  if (tap) {
    const { occurredAt } = tap;
    return handoverTime({ occurredAt, now, leg, driverId, ...facts, late: action === 'HISTORY' });
  }
  if (action === 'CAPTURE') return now;
  const endedAt = visitEndedByDispatchAt(facts.events, leg, driverId);
  // The order's own time may be from the driver who has it now.
  if (action === 'HISTORY') return endedAt ?? now;
  const times = [now, facts.order[LEG_RULES[leg].stamp], endedAt].filter((t) => t !== null);
  return new Date(Math.min(...times.map((t) => t.getTime())));
}

/** Why a proof is in the history, for whoever reads it there. */
export function lateReason(driverName: string | undefined): string {
  return `Sent later by ${driverName ?? 'the driver'}, after dispatch had changed the order`;
}
