import { ConsignmentStatus } from '@prisma/client';
import { isClosedOff, stepOf } from '../../constants/statusFlow.js';
import type { OverrideStatusInput } from '../../schemas/overrideStatus.schema.js';
import { AppError } from '../../utils/httpError.js';
import { dropStopsForOrders, hiddenFromDriver } from '../routes/routes.service.js';
import { bulkRefusal, type BulkRefusal } from './consignments.assign.rules.js';
import {
  noteRemoved,
  notifyJobsChanged,
  notifyRemovedJobs,
  type JobRef,
  type NewJobRef,
  type RemovedJobs,
} from './consignments.notify.js';
import { findActorName, overrideStatusTx, type OverrideTxResult } from './consignments.override.repository.js';
import { findOrderNumbers } from './consignments.repository.js';

/*
 * The console's Change status: an operator corrects one order or many.
 *
 * Imported by consignments.service and consignmentNotes.service, so it must not
 * import either of them back.
 */

interface Actor {
  id: string;
  email: string;
}

export interface OverrideResultDto {
  status: ConsignmentStatus;
  updated: string[];
  /** Already at that status, with that driver. */
  skipped: string[];
  failed: BulkRefusal[];
  counts: { requested: number; updated: number; skipped: number; failed: number };
}

/**
 * Set the same status on every order given. Each order is its own transaction and
 * partial success is the normal outcome, as in bulk assign; an unexpected error is
 * recorded against its order and the rest still go through.
 */
export async function overrideStatus(
  input: OverrideStatusInput,
  actor: Actor,
): Promise<OverrideResultDto> {
  // Sorted, so two operators correcting the same orders take them in the same order.
  const ids = [...new Set(input.consignmentIds)].sort();

  const [known, actorName] = await Promise.all([findOrderNumbers(ids), findActorName(actor.id)]);
  const orders = new Map(known.map((c) => [c.id, c]));

  const results: OverrideTxResult[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];
  const failed: BulkRefusal[] = [];

  for (const id of ids) {
    try {
      const result = await overrideStatusTx({
        id,
        target: input.status,
        ...(input.driverForAll
          ? { driverId: input.driverId }
          : { fallbackDriverId: input.driverId }),
        reason: input.reason,
        actorId: actor.id,
        actorEmail: actor.email,
        actorName: actorName ?? actor.email,
        useEarlierProofs: input.useEarlierProofs,
      });
      results.push(result);
      (result.changed ? updated : skipped).push(id);
    } catch (err) {
      if (!(err instanceof AppError)) console.error('[override] order', id, 'not changed', err);
      const why =
        err instanceof AppError ? err : new AppError(500, 'INTERNAL', 'Could not change this order');
      failed.push(bulkRefusal(id, orders.get(id), why));
    }
  }

  await applyOverrideEffects(results);

  return {
    status: input.status,
    updated,
    skipped,
    failed,
    counts: {
      requested: ids.length,
      updated: updated.length,
      skipped: skipped.length,
      failed: failed.length,
    },
  };
}

/**
 * Orders these drivers hold that their phones do not list yet: on a route not Sent, or
 * added to one since. A driver is never told that such a job went, because he never saw
 * it. Only orders not started are ever kept from a phone, so the caller tells work under
 * way whatever this says.
 *
 * Ask before the orders leave their routes; afterwards nothing says they were on one.
 * Never throws: a driver told about a job he did not have loses less than one who is
 * not told that his job went.
 */
export async function ordersNotOnPhones(driverIds: Iterable<string>): Promise<Set<string>> {
  try {
    const hidden = await Promise.all(
      [...new Set(driverIds)].map((driverId) => hiddenFromDriver(driverId, true)),
    );
    return new Set(hidden.flat());
  } catch (err) {
    console.warn('[push] Could not tell which jobs the phones list:', err);
    return new Set();
  }
}

/**
 * Everything that follows committed status changes: planned routes first, then one
 * push per driver however many of their orders moved. Never throws; the orders
 * have already changed.
 */
export async function applyOverrideEffects(results: OverrideTxResult[]): Promise<void> {
  const moved = results.filter((r) => r.changed);
  if (moved.length === 0) return;

  const unseen = await ordersNotOnPhones(
    moved.flatMap(({ before }) => (before.status === 'ASSIGNED' ? (before.driverId ?? []) : [])),
  );
  const removed = new Map<string, RemovedJobs>();
  const changedJobs = new Map<string, { gained: NewJobRef[]; updated: JobRef[] }>();

  for (const { before, after } of moved) {
    // Closed-off orders are not on any phone, so a driver only "had" or "has" an
    // order that is open or delivered. Reopening one is therefore a new job, and
    // the driver who was told it came off is not told twice.
    const had = isClosedOff(before.status) ? null : before.driverId;
    const has = isClosedOff(after.status) ? null : after.driverId;

    const seen = before.status !== 'ASSIGNED' || !unseen.has(before.id);
    if (had && had !== has && seen) noteRemoved(removed, had, before);
    // On a route he was not sent, and done now: it never was on his phone.
    const neverHis = had === has && !seen && after.status === ConsignmentStatus.DELIVERED;
    if (has && !neverHis) {
      const jobs = changedJobs.get(has) ?? { gained: [], updated: [] };
      changedJobs.set(has, jobs);
      // A delivered order is never announced as new work: there is nothing to do.
      const isNew = had !== has && after.status !== ConsignmentStatus.DELIVERED;
      if (isNew) {
        jobs.gained.push({ ...before, collected: stepOf(after.status) >= stepOf('PICKED_UP') });
      } else jobs.updated.push(before);
    }
  }

  // All of them, because one set to Delivered can be the last a route was waiting for.
  // Before the pushes, so a phone that refetches on hearing one sees the new route.
  await dropStopsForOrders(moved.map((r) => r.before.id));

  notifyRemovedJobs(removed);
  for (const [driverId, jobs] of changedJobs) void notifyJobsChanged(driverId, jobs);
}
