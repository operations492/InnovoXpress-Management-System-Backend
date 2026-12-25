/*
 * "Pickup completed" and "Delivery completed" — read from the proofs, never
 * stored: an alert is a condition that stays open, and a completion is not one.
 * Pure: the day's current proofs in, the messages out.
 */

/** Proofs the same driver takes within this long of the first one are one message. */
const GROUP_WINDOW_MS = 3 * 60_000;

export interface ProofRow {
  id: string;
  leg: 'PICKUP' | 'DELIVERY';
  /** Set when one signature covered many orders (batch pickup). */
  batchId: string | null;
  capturedAt: Date;
  driver: { id: string; name: string } | null;
  order: { id: string; orderNo: string; clientName: string };
}

export interface AlertUpdateDto {
  /** Names the group for the screen. It can change when a late proof joins, so "is it new?" goes by `proofId`. */
  id: string;
  kind: 'PICKUP_COMPLETED' | 'DELIVERY_COMPLETED';
  /** The newest proof in the group. */
  at: string;
  driver: { id: string; name: string } | null;
  orders: { id: string; orderNo: string; clientName: string; proofId: string }[];
}

/** An order chat with driver messages dispatch has not read. */
export interface OrderMessageDto {
  consignmentId: string;
  orderNo: string;
  clientReference: string | null;
  driverName: string;
  unread: number;
  lastMessageAt: string;
}

/** Rows oldest first; groups come back newest first. */
export function groupProofs(rows: ProofRow[]): AlertUpdateDto[] {
  const all: AlertUpdateDto[] = [];
  const current = new Map<string, { until: number; group: AlertUpdateDto }>();

  for (const r of rows) {
    const t = r.capturedAt.getTime();
    const key = r.batchId ?? `${r.driver?.id ?? ''}:${r.leg}`;
    let open = current.get(key);
    if (!open || t > open.until) {
      open = {
        until: r.batchId ? Infinity : t + GROUP_WINDOW_MS,
        group: {
          id: r.batchId ?? r.id,
          kind: r.leg === 'PICKUP' ? 'PICKUP_COMPLETED' : 'DELIVERY_COMPLETED',
          at: '',
          driver: r.driver,
          orders: [],
        },
      };
      current.set(key, open);
      all.push(open.group);
    }
    open.group.at = r.capturedAt.toISOString();
    open.group.orders.push({ ...r.order, proofId: r.id });
  }

  return all.sort((a, b) => b.at.localeCompare(a.at));
}
