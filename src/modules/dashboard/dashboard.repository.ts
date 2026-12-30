import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { OPEN_STATUSES } from '../../constants/statusFlow.js';
import type { LayoutWidget } from '../../schemas/dashboard.schema.js';
import type { BoardDay } from '../../utils/orderBoard.js';

/** All Prisma access for the dashboard: its numbers, and each person's card layout. */

interface OrderRef {
  id: string;
  orderNo: string;
  clientReference: string | null;
  receiverName: string;
  city: string;
}

interface Totals {
  qty: number;
  weightLb: number;
  cubic: number;
}

/** What the cards show, bar the day and the live positions. Every time is ISO text with a zone. */
export interface DashboardNumbers {
  byStatus: Record<string, number>;
  fresh: number;
  customers: { id: string; name: string; overdue: number; today: number; later: number; delivered: number }[];
  /** Active drivers on shift, and those off shift who still hold open orders. */
  drivers: { id: string; open: number; onShift: boolean }[];
  history: { day: string; created: number; completed: number }[];
  failed: (OrderRef & { line1: string; at: string })[];
  lastDeliveries: (OrderRef & { driverId: string; driver: string; at: string })[];
  unassigned: {
    customers: ({ id: string; name: string; orders: number } & Totals)[];
    rows: (OrderRef &
      Totals & {
        clientId: string;
        deliverBefore: string;
        senderName: string;
        senderCity: string;
        instructions: string | null;
        services: string | null;
      })[];
  };
}

/** Rows of "Due today, unassigned": enough to work from, while its totals cover every order. */
const ROWS_PER_CUSTOMER = 25;
const ROWS_IN_ALL = 400;
const FAILED_ROWS = 10;

/** A moment as the columns store it: UTC wall time, whatever the session's TimeZone is. */
const utc = (at: Date) => Prisma.sql`(${at.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * Every number on the dashboard, in one statement: one trip to the database, and
 * all cards show the same moment.
 *
 * Open orders are counted in one pass (`open_counts`): per status, per customer and
 * per driver at once. Names, cities and notes are looked up for the rows that are
 * shown. The limits of the day are `boardWhere`'s (utils/orderBoard), so a number
 * equals the list it opens.
 *
 * The columns hold UTC without saying so; `AT TIME ZONE 'UTC'` on the way out adds
 * the zone, or a browser would read the time as its own.
 */
export async function readNumbers(today: BoardDay, history: BoardDay[]): Promise<DashboardNumbers> {
  const start = utc(today.start);
  const end = utc(today.end);

  const [row] = await prisma.$queryRaw<{ numbers: DashboardNumbers }[]>`
    WITH open_counts AS MATERIALIZED (
      SELECT status, "clientId", "driverId",
             GROUPING(status) = 0 AS "perStatus",
             GROUPING("clientId") = 0 AS "perCustomer",
             GROUPING("driverId") = 0 AS "perDriver",
             count(*)::int AS n,
             (count(*) FILTER (WHERE "deliverBefore" < ${start}))::int AS overdue,
             (count(*) FILTER (WHERE "deliverBefore" >= ${start} AND "deliverBefore" < ${end}))::int AS today,
             (count(*) FILTER (WHERE "deliverBefore" >= ${end}))::int AS later,
             -- The rule of isNewOrder (consignments.service.ts), once the status is UNASSIGNED.
             (count(*) FILTER (WHERE "updatedAt" - "createdAt" <= interval '1 second'))::int AS untouched
      FROM consignments
      WHERE status = ANY(${OPEN_STATUSES}::"ConsignmentStatus"[])
      GROUP BY GROUPING SETS ((status), ("clientId"), ("driverId"))
    ),
    -- Both conditions: an order moved from Delivered to Failed keeps its delivered time.
    delivered_by_customer AS (
      SELECT "clientId", count(*)::int AS delivered
      FROM consignments
      WHERE status = 'DELIVERED' AND "deliveredAt" >= ${start} AND "deliveredAt" < ${end}
      GROUP BY "clientId"
    ),
    customers AS (
      SELECT cl.id, cl.name,
             coalesce(o.overdue, 0) AS overdue, coalesce(o.today, 0) AS today,
             coalesce(o.later, 0) AS later, coalesce(d.delivered, 0) AS delivered
      FROM (SELECT * FROM open_counts WHERE "perCustomer") o
      FULL JOIN delivered_by_customer d ON d."clientId" = o."clientId"
      JOIN clients cl ON cl.id = coalesce(o."clientId", d."clientId")
    ),
    -- Weight is per line, never times qty; cubic is rounded per line, as on the order itself.
    due AS MATERIALIZED (
      SELECT o.id, o."orderNo", o."clientId", o."deliverBefore", t.qty, t.weight, t.cubic,
             row_number() OVER (PARTITION BY o."clientId" ORDER BY o."deliverBefore", o."orderNo") AS place
      FROM consignments o
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(i.qty), 0) AS qty,
               coalesce(sum(i."weightLb"), 0) AS weight,
               coalesce(sum(round(i."lengthIn" * i."widthIn" * i."heightIn" / 61023.744, 4)), 0) AS cubic
        FROM items i
        WHERE i."consignmentId" = o.id
      ) t
      WHERE o.status = 'UNASSIGNED' AND o."deliverBefore" < ${end}
    ),
    due_by_customer AS (
      SELECT "clientId", count(*)::int AS orders, sum(qty) AS qty, sum(weight) AS weight, sum(cubic) AS cubic
      FROM due
      GROUP BY "clientId"
    ),
    due_shown AS (
      SELECT * FROM due
      WHERE place <= ${ROWS_PER_CUSTOMER}::int
      ORDER BY "deliverBefore", "orderNo"
      LIMIT ${ROWS_IN_ALL}::int
    ),
    -- A plain join on purpose. With many Failed orders Postgres walks the failures newest
    -- first and stops at the tenth; with few it starts from those orders. Fixing either way
    -- is slow in the other case. An order can fail more than once: its last time counts.
    failed AS (
      SELECT o.id, o."orderNo", o."clientReference", o."receiverName", o."receiverLine1", o."receiverCity",
             e."recordedAt", e.id AS "eventId"
      FROM tracking_events e
      JOIN consignments o ON o.id = e."consignmentId"
      WHERE e."toStatus" = 'FAILED' AND o.status = 'FAILED'
        AND NOT EXISTS (
          SELECT 1 FROM tracking_events n
          WHERE n."consignmentId" = e."consignmentId" AND n."toStatus" = 'FAILED'
            AND (n."recordedAt", n.id) > (e."recordedAt", e.id)
        )
      ORDER BY e."recordedAt" DESC, e.id DESC
      LIMIT ${FAILED_ROWS}::int
    )
    SELECT json_build_object(
      'byStatus', coalesce((
        SELECT json_object_agg(s.status, s.n ORDER BY s.status) FROM open_counts s WHERE s."perStatus"
      ), '{}'::json),
      'fresh', coalesce((
        SELECT s.untouched FROM open_counts s WHERE s."perStatus" AND s.status = 'UNASSIGNED'
      ), 0),
      'customers', coalesce((
        SELECT json_agg(json_build_object(
          'id', c.id, 'name', c.name,
          'overdue', c.overdue, 'today', c.today, 'later', c.later, 'delivered', c.delivered
        ) ORDER BY c.overdue + c.today DESC, c.later DESC, c.name)
        FROM customers c
      ), '[]'::json),
      'drivers', coalesce((
        SELECT json_agg(json_build_object('id', d.id, 'open', coalesce(o.n, 0), 'onShift', d."onShift") ORDER BY d.id)
        FROM drivers d
        LEFT JOIN open_counts o ON o."perDriver" AND o."driverId" = d.id
        WHERE d.active AND (d."onShift" OR o.n > 0)
      ), '[]'::json),
      'history', (
        SELECT json_agg(json_build_object(
          'day', h.day,
          'created', (
            SELECT count(*)::int FROM consignments
            WHERE "createdAt" >= (h.first AT TIME ZONE 'UTC') AND "createdAt" < (h.next AT TIME ZONE 'UTC')
          ),
          'completed', (
            SELECT count(*)::int FROM consignments
            WHERE status = 'DELIVERED'
              AND "deliveredAt" >= (h.first AT TIME ZONE 'UTC') AND "deliveredAt" < (h.next AT TIME ZONE 'UTC')
          )
        ) ORDER BY h.day)
        FROM unnest(
          ${history.map((d) => d.day)}::text[],
          ${history.map((d) => d.start.toISOString())}::timestamptz[],
          ${history.map((d) => d.end.toISOString())}::timestamptz[]
        ) AS h (day, first, next)
      ),
      'failed', coalesce((
        SELECT json_agg(json_build_object(
          'id', f.id, 'orderNo', f."orderNo", 'clientReference', f."clientReference",
          'receiverName', f."receiverName", 'line1', f."receiverLine1", 'city', f."receiverCity",
          'at', f."recordedAt" AT TIME ZONE 'UTC'
        ) ORDER BY f."recordedAt" DESC, f."eventId" DESC)
        FROM failed f
      ), '[]'::json),
      'lastDeliveries', coalesce((
        SELECT json_agg(json_build_object(
          'driverId', d.id, 'driver', d.name,
          'id', l.id, 'orderNo', l."orderNo", 'clientReference', l."clientReference",
          'receiverName', l."receiverName", 'city', l."receiverCity",
          'at', l."deliveredAt" AT TIME ZONE 'UTC'
        ) ORDER BY l."deliveredAt" DESC, d.name, d.id)
        FROM drivers d
        CROSS JOIN LATERAL (
          SELECT c.id, c."orderNo", c."clientReference", c."receiverName", c."receiverCity", c."deliveredAt"
          FROM consignments c
          -- IS NOT NULL because DESC puts an order without a time first.
          WHERE c."driverId" = d.id AND c.status = 'DELIVERED' AND c."deliveredAt" IS NOT NULL
          ORDER BY c."deliveredAt" DESC
          LIMIT 1
        ) l
        WHERE d.active
      ), '[]'::json),
      'unassigned', json_build_object(
        'customers', coalesce((
          SELECT json_agg(json_build_object(
            'id', cl.id, 'name', cl.name, 'orders', u.orders,
            'qty', u.qty, 'weightLb', u.weight::float8, 'cubic', u.cubic::float8
          ) ORDER BY u.orders DESC, cl.name)
          FROM due_by_customer u
          JOIN clients cl ON cl.id = u."clientId"
        ), '[]'::json),
        'rows', coalesce((
          SELECT json_agg(json_build_object(
            'id', c.id, 'orderNo', c."orderNo", 'clientReference', c."clientReference", 'clientId', c."clientId",
            'deliverBefore', c."deliverBefore" AT TIME ZONE 'UTC',
            'senderName', c."senderName", 'senderCity', c."senderCity",
            'receiverName', c."receiverName", 'city', c."receiverCity",
            'qty', s.qty, 'weightLb', s.weight::float8, 'cubic', s.cubic::float8,
            'instructions', left(c."receiverNotes", 200),
            'services', (
              SELECT string_agg(a.name, ', ' ORDER BY a."sortOrder", a.name)
              FROM consignment_services cs
              JOIN additional_services a ON a.id = cs."additionalServiceId"
              WHERE cs."consignmentId" = c.id
            )
          ) ORDER BY s."deliverBefore", s."orderNo")
          FROM due_shown s
          JOIN consignments c ON c.id = s.id
        ), '[]'::json)
      )
    ) AS "numbers"
  `;
  return row!.numbers;
}

/* ---------------------------------------------------------------- layout */

export async function findLayout(userId: string): Promise<LayoutWidget[] | null> {
  const row = await prisma.dashboardLayout.findUnique({ where: { userId }, select: { widgets: true } });
  return row ? (row.widgets as unknown as LayoutWidget[]) : null;
}

export function saveLayout(userId: string, widgets: LayoutWidget[]) {
  return prisma.dashboardLayout.upsert({
    where: { userId },
    create: { userId, widgets },
    update: { widgets },
    select: { userId: true },
  });
}

/** `deleteMany`: resetting a layout that was never saved is not an error. */
export function deleteLayout(userId: string) {
  return prisma.dashboardLayout.deleteMany({ where: { userId } });
}
