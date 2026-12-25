import type { Prisma } from '@prisma/client';
import { businessDate } from './businessTime.js';

/**
 * YYYYMMDD on the business's calendar (BUSINESS_TIME_ZONE), not the server's:
 * on a UTC host an order logged at 8 PM in Toronto would otherwise be dated
 * tomorrow.
 */
export function dateKeyOf(d: Date): string {
  return businessDate(d).replaceAll('-', '');
}

/**
 * Allocate the next `count` order numbers for a client, in order, e.g.
 * `DRZ-20260813-0001`.
 *
 * The sequence comes from a single atomic UPSERT rather than reading the current
 * maximum and adding to it: under READ COMMITTED two concurrent creates would both
 * read the same max, both compute `-0001`, and one would die on the unique index.
 * A single INSERT .. ON CONFLICT DO UPDATE .. RETURNING takes a row lock and is
 * correct at any level of concurrency, and costs the same for one number or 200.
 *
 * Call this OUTSIDE the insert transaction. The counter row serializes every
 * create for one client on one day, so holding its lock for a whole transaction
 * makes concurrent creates queue behind each other. Run standalone, the lock is
 * released as soon as the statement commits.
 *
 * The cost is that an insert which then fails leaves a gap in the sequence.
 * Acceptable: these are identifiers, not a gapless financial series.
 */
export async function generateOrderNos(
  tx: Prisma.TransactionClient,
  params: { clientId: string; clientCode: string; count: number; now?: Date },
): Promise<string[]> {
  const { count } = params;
  const dateKey = dateKeyOf(params.now ?? new Date());

  const rows = await tx.$queryRaw<Array<{ lastSeq: number }>>`
    INSERT INTO order_counters ("clientId", "dateKey", "lastSeq")
    VALUES (${params.clientId}, ${dateKey}, ${count})
    ON CONFLICT ("clientId", "dateKey")
    DO UPDATE SET "lastSeq" = order_counters."lastSeq" + EXCLUDED."lastSeq"
    RETURNING "lastSeq"
  `;

  const last = rows[0]?.lastSeq;
  if (last == null) throw new Error('Failed to allocate an order number');

  const first = last - count + 1;
  return Array.from(
    { length: count },
    (_, i) => `${params.clientCode}-${dateKey}-${String(first + i).padStart(4, '0')}`,
  );
}

/** One number, for a single create and the seed. */
export async function generateOrderNo(
  tx: Prisma.TransactionClient,
  params: { clientId: string; clientCode: string; now?: Date },
): Promise<string> {
  const [orderNo] = await generateOrderNos(tx, { ...params, count: 1 });
  return orderNo;
}
