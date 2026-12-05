import { billableDistanceM } from '../routing/routing.google.js';
import { plottable } from '../../utils/geo.js';
import * as repo from './consignments.repository.js';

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
    await repo.storeBillableDistance(id, { senderLat, senderLng, receiverLat, receiverLng }, Math.round(m));
  } catch (err) {
    console.warn('[distance] not stored for', id, err instanceof Error ? err.message : err);
  }
}
