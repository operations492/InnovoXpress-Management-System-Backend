import { mainNumber, type OrderNumbers } from '../../utils/orderNumber.js';
import { sendPush, type PushMessage } from '../../utils/push.js';
import { findDriverPushToken } from './consignments.repository.js';

/*
 * What a driver's phone is told when dispatch changes their work.
 *
 * Fire-and-forget, and never awaited by the caller: the change is already
 * committed by the time any of this runs, so making a dispatcher wait on Expo's
 * servers would only slow down the button. Nothing here throws, for the same
 * reason — a phone that is off must not turn a successful change into a 500.
 */

/** One order, as a push names it: by the number the driver finds on the parcel. */
export interface JobRef extends OrderNumbers {
  id: string;
}

/** An order that is new to a driver. */
export interface NewJobRef extends JobRef {
  /** The parcel was collected already, so only the delivery is left. */
  collected?: boolean;
}

/** Orders a batch took off one driver's run, kept for a single push. */
export interface RemovedJobs {
  /** The numbers the driver knows them by. */
  numbers: string[];
  ids: string[];
}

export function noteRemoved(
  removed: Map<string, RemovedJobs>,
  driverId: string,
  job: JobRef,
): void {
  const jobs = removed.get(driverId);
  if (jobs) {
    jobs.numbers.push(mainNumber(job));
    jobs.ids.push(job.id);
  } else {
    removed.set(driverId, { numbers: [mainNumber(job)], ids: [job.id] });
  }
}

async function tell(driverId: string, message: Omit<PushMessage, 'to'>): Promise<void> {
  try {
    const token = await findDriverPushToken(driverId);
    if (!token) return;
    await sendPush([{ to: token, ...message }]);
  } catch (err) {
    console.warn('[push] Could not tell a driver about their jobs:', err);
  }
}

/** Tell a driver's phone that work has landed. */
export function notifyAssigned(driverId: string, job: NewJobRef): Promise<void> {
  return tell(driverId, {
    title: 'New job assigned',
    body: `${mainNumber(job)} is on your run. Open the app to see the ${job.collected ? 'delivery' : 'pickup'}.`,
    // Small on purpose — Expo and APNs both cap the message at 4KB, and the
    // app refetches the real record the moment it opens.
    data: { kind: 'task-assigned', taskId: job.id },
  });
}

/** The batch counterpart of `notifyAssigned` — one message, whatever the count. */
export function notifyAssignedBulk(driverId: string, count: number): Promise<void> {
  return tell(driverId, {
    title: count === 1 ? 'New job assigned' : `${count} new jobs assigned`,
    body: 'Open the app to see your run.',
    // No id: the tap opens the list, because there is no single job to open.
    data: { kind: 'tasks-assigned' },
  });
}

/**
 * Serialised `taskIds` above this many bytes are left out of a push. Expo and APNs
 * cap the whole message at 4KB, and one action can take hundreds of orders off one
 * driver; without the ids the app simply refetches its list.
 */
const PUSH_TASK_IDS_BUDGET = 2_500;

/**
 * Tell a driver that jobs have come OFF their run: one message, whatever the count, for
 * the same reason as `notifyAssignedBulk`.
 *
 * It earns its place: without it a driver keeps driving to a pickup that dispatch
 * moved to someone else an hour ago. They cannot even discover it themselves — the
 * order stops being theirs the instant it is reassigned, so opening it answers 403 and
 * the list simply shows one job fewer, with nothing to say which.
 *
 * `taskIds`, never `taskId`: there is no longer a record this driver may open, so
 * the tap lands on their work list rather than on a screen that would 403. The ids
 * only tell the app which rows to drop.
 */
function notifyRemoved(driverId: string, { numbers, ids }: RemovedJobs): Promise<void> {
  const n = numbers.length;
  // `PushMessage.data` is typed string-to-string, but Expo delivers the JSON object
  // exactly as sent, arrays included.
  const data = {
    kind: 'task-removed',
    ...(JSON.stringify(ids).length <= PUSH_TASK_IDS_BUDGET ? { taskIds: ids } : {}),
  } as unknown as Record<string, string>;

  return tell(driverId, {
    title: n === 1 ? 'Job removed from your run' : `${n} jobs removed from your run`,
    body:
      n === 1
        ? `${numbers[0]} is no longer yours. Check your jobs before you set off.`
        : 'Open the app to see your updated run.',
    data,
  });
}

/** One push per driver who lost work in a batch. */
export function notifyRemovedJobs(removed: Map<string, RemovedJobs>): void {
  for (const [driverId, jobs] of removed) {
    void notifyRemoved(driverId, jobs);
  }
}

/**
 * Tell a driver that dispatch changed jobs they hold, gave them new ones, or both:
 * always one message, because it was one action. The kinds are the two installed
 * apps already know, so a tap opens the order when there is exactly one.
 */
export async function notifyJobsChanged(
  driverId: string,
  jobs: { gained: NewJobRef[]; updated: JobRef[] },
): Promise<void> {
  const { gained, updated } = jobs;
  const [firstGained] = gained;
  const [firstUpdated] = updated;

  if (firstGained && firstUpdated) {
    return tell(driverId, {
      title: `${gained.length} new ${gained.length === 1 ? 'job' : 'jobs'}, ${updated.length} updated by dispatch`,
      body: 'Open the app to see your run.',
      data: { kind: 'tasks-assigned' },
    });
  }

  if (firstGained) {
    return gained.length === 1
      ? notifyAssigned(driverId, firstGained)
      : notifyAssignedBulk(driverId, gained.length);
  }

  if (firstUpdated) {
    return updated.length === 1
      ? tell(driverId, {
          title: 'Job updated by dispatch',
          body: mainNumber(firstUpdated),
          data: { kind: 'task-assigned', taskId: firstUpdated.id },
        })
      : tell(driverId, {
          title: `${updated.length} jobs updated by dispatch`,
          body: 'Open the app to see your run.',
          data: { kind: 'tasks-assigned' },
        });
  }
}
