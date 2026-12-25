import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { OPEN_STATUSES } from '../../constants/statusFlow.js';

/** Everything either document prints, in one round trip. */
export const printInclude = {
  client: { select: { name: true, code: true } },
  driver: { select: { name: true } },
  serviceLevel: { select: { name: true } },
  items: { orderBy: { createdAt: 'asc' } },
  // The ticked additional services, for the POD report's Summary. Sorted by the
  // renderer, so no orderBy here.
  services: { include: { additionalService: { select: { name: true } } } },
  /*
   * The POD report needs both: the proof carries the signature, the signatory and
   * the coordinate, while `Arrival Time` and the wait at each stop exist only as
   * the audit trail of when the driver reported arriving.
   *
   * Current proofs only: one an operator's correction replaced is kept, but it is
   * not evidence for this delivery. Ordered by leg so the report's stop blocks
   * read pickup then delivery; the times cannot do that, because an earlier
   * delivery proof brought back can be older than the current pickup proof.
   */
  proofs: {
    where: { supersededAt: null },
    orderBy: { leg: 'asc' },
    include: { capturedByDriver: { select: { name: true } } },
  },
  trackingEvents: { orderBy: { recordedAt: 'asc' } },
} satisfies Prisma.ConsignmentInclude;

export type PrintableConsignment = Prisma.ConsignmentGetPayload<{
  include: typeof printInclude;
}>;

export function findForPrint(id: string) {
  return prisma.consignment.findUnique({ where: { id }, include: printInclude });
}

/** The orders of a planned route, in visiting order. */
export async function findRouteOrderIds(routeId: string): Promise<string[]> {
  const stops = await prisma.routeStop.findMany({
    where: { routeId },
    orderBy: { seq: 'asc' },
    select: { consignmentId: true },
  });
  return stops.map((s) => s.consignmentId);
}

/**
 * The open orders, of any customer, that hold one of these External IDs. Compared as a
 * scanner compares them (`normaliseScan`), so "po 12" and "PO12" are the same number.
 */
export function findOpenByExternalId(
  numbers: string[],
): Promise<{ id: string; number: string }[]> {
  if (numbers.length === 0) return Promise.resolve([]);
  // Two backslashes: in a tagged template a single one reaches Postgres as the letter s.
  return prisma.$queryRaw<{ id: string; number: string }[]>`
    SELECT id, upper(regexp_replace("clientReference", '\\s', '', 'g')) AS number
    FROM consignments
    WHERE status::text IN (${Prisma.join(OPEN_STATUSES)})
      AND upper(regexp_replace("clientReference", '\\s', '', 'g')) = ANY(${numbers}::text[])
  `;
}

/** Who a tracking event's `actorUserId` is. Null once that account is deleted. */
export async function findUserName(id: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { id }, select: { name: true } });
  return user?.name ?? null;
}
