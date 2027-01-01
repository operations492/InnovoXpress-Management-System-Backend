import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { hasSqlState } from '../../utils/sqlState.js';
import type {
  NewEvent,
  Point,
  ShiftPatch,
  ShiftRow,
  ShiftState,
  Who,
} from './customerShifts.rules.js';

/*
 * Every change is ONE statement: it writes the shift and its history line together, and
 * only if the shift is still at the version the decision was made on. So a change costs
 * one round trip, holds no lock while the server thinks, and can never be half saved.
 */

const utc = (at: Date) => Prisma.sql`(${at.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

const cell = (value: unknown): Prisma.Sql =>
  value instanceof Date ? utc(value) : Prisma.sql`${value}`;

/** A shift with the names a screen needs. `s` is a customer_shifts row. */
const SHIFT = Prisma.sql`
  s.*, c."name" AS "clientName",
  d."name" AS "driverName", d."mobile" AS "driverMobile", d."active" AS "driverActive",
  d."onShift" AS "driverOnShift", u."id" AS "driverUserId"`;

const WITH_NAMES = Prisma.sql`
  JOIN clients c ON c."id" = s."clientId"
  JOIN drivers d ON d."id" = s."driverId"
  LEFT JOIN users u ON u."driverId" = s."driverId"`;

// Written out, not bound: only then can Postgres match them to the partial indexes.
const IS_OPEN = Prisma.sql`s."status" IN ('ASKED', 'WAITING', 'READY', 'RUNNING')`;
const HAS_OPEN_ISSUE = Prisma.sql`s."issueAt" IS NOT NULL AND s."issueResolvedAt" IS NULL`;
/** The day a shift belongs to. The same expression as customer_shifts_history_idx. */
const DAY = Prisma.sql`COALESCE(s."startedAt", s."plannedStartAt", s."requestedAt")`;

/** When it was over, else asked for: one asked for two weeks ahead is not old when it ends. */
const LAST_NEWS = Prisma.sql`GREATEST(s."requestedAt", s."endedAt", s."closedAt")`;

const eventColumns = Prisma.sql`
  customer_shift_events
    ("id", "shiftId", "at", "kind", "actorUserId", "actorName", "actorRole", "reason", "before", "after")`;

const json = (v: Record<string, unknown> | undefined) =>
  v ? Prisma.sql`${JSON.stringify(v)}::jsonb` : Prisma.sql`NULL::jsonb`;

const eventValues = (shiftId: Prisma.Sql, e: NewEvent, who: Who, at: Date) => Prisma.sql`
  ${randomUUID()}, ${shiftId}, ${utc(at)}, ${e.kind}, ${who.userId}, ${who.name}, ${who.role},
  ${e.reason ?? null}::text, ${json(e.before)}, ${json(e.after)}`;

export async function findShift(id: string): Promise<ShiftRow | null> {
  const [row] = await prisma.$queryRaw<ShiftRow[]>`
    SELECT ${SHIFT} FROM customer_shifts s ${WITH_NAMES} WHERE s."id" = ${id}`;
  return row ?? null;
}

/** Null when somebody changed the shift since `shift` was read: decide again. */
export async function saveMove(
  shift: Pick<ShiftRow, 'id' | 'version'>,
  patch: ShiftPatch,
  event: NewEvent,
  who: Who,
  now: Date,
): Promise<ShiftRow | null> {
  const set = Object.entries(patch).map(
    ([column, value]) => Prisma.sql`${Prisma.raw(`"${column}"`)} = ${cell(value)}`,
  );
  const [row] = await prisma.$queryRaw<ShiftRow[]>`
    WITH moved AS (
      UPDATE customer_shifts
         SET ${Prisma.join([
           ...set,
           Prisma.sql`"version" = "version" + 1`,
           Prisma.sql`"updatedAt" = ${utc(now)}`,
         ])}
       WHERE "id" = ${shift.id} AND "version" = ${shift.version}
      RETURNING *
    ), logged AS (
      INSERT INTO ${eventColumns}
      SELECT ${eventValues(Prisma.sql`m."id"`, event, who, now)} FROM moved m
    )
    SELECT ${SHIFT} FROM moved s ${WITH_NAMES}`;
  return row ?? null;
}

export type NewShift = Partial<ShiftState> &
  Pick<ShiftRow, 'clientId' | 'driverId' | 'origin' | 'status' | 'plannedStartAt' | 'note'> &
  Pick<ShiftRow, 'requestedAt' | 'requestedByUserId' | 'requestedByName'>;

export async function createShift(data: NewShift, event: NewEvent, who: Who, now: Date) {
  const entries = Object.entries({ id: randomUUID(), ...data, createdAt: now, updatedAt: now });
  const [row] = await prisma.$queryRaw<ShiftRow[]>`
    WITH made AS (
      INSERT INTO customer_shifts
        (${Prisma.join(entries.map(([column]) => Prisma.raw(`"${column}"`)))})
      VALUES (${Prisma.join(entries.map(([, value]) => cell(value)))})
      RETURNING *
    ), logged AS (
      INSERT INTO ${eventColumns}
      SELECT ${eventValues(Prisma.sql`m."id"`, event, who, now)} FROM made m
    )
    SELECT ${SHIFT} FROM made s ${WITH_NAMES}`;
  return row!;
}

export interface Opening {
  actorName: string | null;
  clientName: string | null;
  clientReady: boolean;
  driverName: string | null;
  driverActive: boolean;
  driverHasLogin: boolean;
  openShiftId: string | null;
}

/** Everything needed to decide whether a new shift may be made, in one read. */
export async function findOpening(
  clientId: string,
  driverId: string,
  userId: string,
): Promise<Opening> {
  const [row] = await prisma.$queryRaw<Opening[]>`
    SELECT
      (SELECT "name" FROM users WHERE "id" = ${userId}) AS "actorName",
      c."name" AS "clientName",
      COALESCE(c."active" AND c."billByHours", false) AS "clientReady",
      d."name" AS "driverName",
      COALESCE(d."active", false) AS "driverActive",
      COALESCE(u."active", false) AS "driverHasLogin",
      s."id" AS "openShiftId"
    FROM (SELECT 1) one
    LEFT JOIN clients c ON c."id" = ${clientId}
    LEFT JOIN drivers d ON d."id" = ${driverId}
    LEFT JOIN users u ON u."driverId" = d."id"
    LEFT JOIN customer_shifts s ON s."driverId" = d."id" AND ${IS_OPEN}`;
  return row!;
}

export async function findActorName(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  return user?.name ?? null;
}

export async function findLivePoint(driverId: string): Promise<Point | null> {
  return prisma.driverPosition.findUnique({
    where: { driverId },
    select: { lat: true, lng: true, accuracyM: true, recordedAt: true },
  });
}

/** Closes requests nobody used in time. Nearly always finds none, in the open-shift index. */
const expireDue = (now: Date, driverId?: string) => Prisma.sql`
  due AS (
    UPDATE customer_shifts s
       SET "status" = 'EXPIRED', "closedAt" = s."expiresAt",
           "version" = s."version" + 1, "updatedAt" = ${utc(now)}
     WHERE s."status" IN ('ASKED', 'WAITING', 'READY') AND s."expiresAt" < ${utc(now)}
       ${driverId ? Prisma.sql`AND s."driverId" = ${driverId}` : Prisma.empty}
    RETURNING s."id", s."expiresAt"
  ), due_logged AS (
    INSERT INTO ${eventColumns}
    SELECT gen_random_uuid()::text, "id", "expiresAt", 'EXPIRED', NULL, 'System', 'system', NULL,
           NULL::jsonb, NULL::jsonb
      FROM due
  )`;

export async function expireForDriver(driverId: string, now: Date): Promise<void> {
  await prisma.$executeRaw`WITH ${expireDue(now, driverId)} SELECT 1`;
}

export type LiveRow = ShiftRow & { openOrders: number };

/** What is open now, and anything with a problem that nobody has settled. */
export function findLive(now: Date): Promise<LiveRow[]> {
  return prisma.$queryRaw<LiveRow[]>`
    WITH ${expireDue(now)}
    SELECT ${SHIFT},
      (SELECT count(*)::int FROM consignments o
        WHERE o."driverId" = s."driverId"
          AND o."status" NOT IN ('DELIVERED', 'FAILED', 'CANCELLED')) AS "openOrders"
    FROM customer_shifts s ${WITH_NAMES}
    WHERE (${IS_OPEN} OR (${HAS_OPEN_ISSUE}))
      AND s."id" NOT IN (SELECT "id" FROM due)
    ORDER BY s."requestedAt", s."id"`;
}

export interface UpdateRow {
  id: string;
  shiftId: string;
  at: Date;
  kind: string;
  actorUserId: string | null;
  actorName: string;
  reason: string | null;
  clientName: string;
  driverName: string;
  startedAt: Date | null;
  endedAt: Date | null;
  breakSeconds: number;
}

/** What drivers did lately, for the pop-ups. */
export function findUpdates(since: Date): Promise<UpdateRow[]> {
  return prisma.$queryRaw<UpdateRow[]>`
    SELECT e."id", e."shiftId", e."at", e."kind", e."actorUserId", e."actorName", e."reason",
           c."name" AS "clientName", d."name" AS "driverName",
           s."startedAt", s."endedAt", s."breakSeconds"
      FROM customer_shift_events e
      JOIN customer_shifts s ON s."id" = e."shiftId"
      JOIN clients c ON c."id" = s."clientId"
      JOIN drivers d ON d."id" = s."driverId"
     WHERE e."at" > ${utc(since)} AND e."actorRole" = 'driver'
     ORDER BY e."at" DESC
     LIMIT 30`;
}

export async function countToBill(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM customer_shifts WHERE "status" = 'ENDED' AND NOT "onInvoice"`;
  return row!.n;
}

export interface HistoryFilter {
  state?: 'ended' | 'closed';
  billed?: boolean;
  clientId?: string;
  driverId?: string;
  from?: Date;
  to?: Date;
  q?: string;
  before?: { day: Date; id: string };
  limit: number;
}

/** Past shifts, newest first. Reads one page from the index, however long the list is. */
export function findHistory(f: HistoryFilter): Promise<Array<ShiftRow & { day: Date }>> {
  const closed = Prisma.sql`s."status" IN ('DECLINED', 'REFUSED', 'CANCELLED', 'EXPIRED')`;
  const ended = Prisma.sql`s."status" = 'ENDED'`;
  const where = [
    f.state === 'ended' ? ended : f.state === 'closed' ? closed : Prisma.sql`(${ended} OR ${closed})`,
    ...(f.billed === undefined ? [] : [Prisma.sql`s."onInvoice" = ${f.billed}`]),
    ...(f.clientId ? [Prisma.sql`s."clientId" = ${f.clientId}`] : []),
    ...(f.driverId ? [Prisma.sql`s."driverId" = ${f.driverId}`] : []),
    ...(f.from ? [Prisma.sql`${DAY} >= ${utc(f.from)}`] : []),
    ...(f.to ? [Prisma.sql`${DAY} <= ${utc(f.to)}`] : []),
    ...(f.q
      ? [Prisma.sql`(d."name" ILIKE ${like(f.q)} OR c."name" ILIKE ${like(f.q)})`]
      : []),
    ...(f.before
      ? [Prisma.sql`(${DAY}, s."id") < (${utc(f.before.day)}, ${f.before.id})`]
      : []),
  ];
  return prisma.$queryRaw`
    SELECT ${SHIFT}, ${DAY} AS "day"
      FROM customer_shifts s ${WITH_NAMES}
     WHERE ${Prisma.join(where, ' AND ')}
     ORDER BY ${DAY} DESC, s."id" DESC
     LIMIT ${f.limit}`;
}

const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function findEvents(shiftId: string) {
  return prisma.customerShiftEvent.findMany({
    where: { shiftId },
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    take: 300,
  });
}

/** The open shift of one driver, always, and the last few, for the phone. */
export function findMine(driverId: string, since: Date): Promise<ShiftRow[]> {
  return prisma.$queryRaw<ShiftRow[]>`
    SELECT ${SHIFT} FROM customer_shifts s ${WITH_NAMES}
     WHERE s."driverId" = ${driverId} AND (${IS_OPEN} OR ${LAST_NEWS} > ${utc(since)})
     ORDER BY ${IS_OPEN} DESC, ${LAST_NEWS} DESC
     LIMIT 20`;
}

/**
 * Customers a shift can be worked for. Never the rate: operators and drivers read this.
 * For a driver: none once they are deactivated, because they can still be signed in.
 */
export function findHourlyCustomers(
  forDriverId?: string,
): Promise<Array<{ id: string; name: string }>> {
  return prisma.$queryRaw`
    SELECT c."id", c."name" FROM clients c
     WHERE c."active" AND c."billByHours"
       ${
         forDriverId
           ? Prisma.sql`AND EXISTS (SELECT 1 FROM drivers d WHERE d."id" = ${forDriverId} AND d."active")`
           : Prisma.empty
       }
     ORDER BY c."name"`;
}

/** The invoice a shift is on. For admins only. */
export async function findInvoiceOf(shiftId: string) {
  const line = await prisma.invoiceShiftLine.findUnique({
    where: { shiftId },
    select: { invoice: { select: { id: true, number: true } } },
  });
  return line?.invoice ?? null;
}

/** Mirrors routes.repository's, so this module asks no other one for it. */
export async function findDriverPushToken(driverId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { driverId },
    select: { pushToken: true, active: true },
  });
  return user?.active ? user.pushToken : null;
}

/** The driver already has an open shift (customer_shifts_one_open_per_driver). */
export const isOpenShiftViolation = (err: unknown): boolean => hasSqlState(err, '23505');

/** The hours would overlap another shift of the same driver (customer_shifts_no_overlap). */
export const isOverlapViolation = (err: unknown): boolean => hasSqlState(err, '23P01');

/** Postgres gave up this write, whole, because two waited for each other. */
export const isDeadlock = (err: unknown): boolean => hasSqlState(err, '40P01');
