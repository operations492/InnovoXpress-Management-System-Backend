import { billableDistanceM, RoutingUnavailableError } from '../routing/routing.google.js';
import { plottable, type LatLng } from '../../utils/geo.js';
import * as repo from './consignments.repository.js';

export interface DistancePreview {
  distanceKm: number | null;
  distanceM: number | null;
  /** False only when the engine could not be asked; true when it answered, even with "no route". */
  available: boolean;
  message: string | null;
}

/**
 * The billable distance between two pins, for the order form to show before
 * anything is saved. Stores nothing.
 *
 * It asks the same `billableDistanceM` that `refreshBillableDistance` does,
 * with the same pins, so both land on the same cache key: previewing an order
 * and then saving it costs one Google call, not two.
 *
 * An engine that is down, keyless or over its daily budget is not an error
 * here — the order can still be saved, and its distance is measured then.
 * Anything else is a real fault and is left to the error handler.
 */
export async function previewBillableDistance(from: LatLng, to: LatLng): Promise<DistancePreview> {
  let m: number | null;
  try {
    m = await billableDistanceM(from, to);
  } catch (err) {
    if (err instanceof RoutingUnavailableError) {
      return {
        distanceKm: null,
        distanceM: null,
        available: false,
        message: 'Distance is unavailable right now — it will be measured when the order is saved.',
      };
    }
    throw err;
  }
  if (m === null) {
    return { distanceKm: null, distanceM: null, available: true, message: 'No driving route between these two pins.' };
  }
  return { distanceKm: Math.round(m / 10) / 100, distanceM: Math.round(m), available: true, message: null };
}

/**
 * Work out and store an order's billable road distance (pickup pin -> delivery
 * pin, metres), so invoicing never has to ask Google again.
 *
 * Called without awaiting, after an order is logged or its pins move: the
 * operator's save never waits on a paid lookup, and never fails because of
 * one. If the engine is down or over its daily budget this simply stores
 * nothing, and pricing looks the distance up (and stores it) at invoice time.
 * The write is guarded on the same pins it measured, so a pin moved in the
 * meantime is never given the old distance.
 */
export async function refreshBillableDistance(id: string): Promise<void> {
  try {
    const pins = await repo.findDistancePins(id);
    if (!pins || pins.billableDistanceM !== null) return;
    const { senderLat, senderLng, receiverLat, receiverLng } = pins;
    if (
      senderLat === null ||
      senderLng === null ||
      receiverLat === null ||
      receiverLng === null ||
      !plottable(senderLat, senderLng) ||
      !plottable(receiverLat, receiverLng)
    ) {
      return;
    }
    const m = await billableDistanceM(
      { lat: senderLat, lng: senderLng },
      { lat: receiverLat, lng: receiverLng },
    );
    if (m === null) return;
    const stored = await repo.storeBillableDistance(id, { senderLat, senderLng, receiverLat, receiverLng }, Math.round(m));
    // The write is guarded on the pins just read, so matching no row is otherwise silent.
    if (stored.count === 0) console.warn('[distance] not stored for', id, '- its pins no longer match the ones measured');
  } catch (err) {
    console.warn('[distance] not stored for', id, err instanceof Error ? err.message : err);
  }
}

/**
 * Measure many freshly logged orders (a bulk import), ONE AFTER ANOTHER, so an
 * import of 200 rows never fires 200 paid Google calls at once. Like
 * `refreshBillableDistance` it is called without awaiting and never throws:
 * that function already swallows and logs its own failures, and the extra
 * catch here only guards the loop itself so one id cannot stop the rest.
 */
export async function refreshBillableDistances(ids: string[]): Promise<void> {
  for (const id of ids) {
    try {
      await refreshBillableDistance(id);
    } catch (err) {
      console.warn('[distance] not stored for', id, err instanceof Error ? err.message : err);
    }
  }
}
