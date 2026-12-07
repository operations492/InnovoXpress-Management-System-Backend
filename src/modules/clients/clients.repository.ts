import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { WALK_IN_CODE } from './clientCode.js';

/** What every endpoint returns; the usage count is what the admin screen decides on. */
export const clientSelect = {
  id: true,
  name: true,
  code: true,
  active: true,
  contactName: true,
  phone: true,
  email: true,
  ccEmails: true,
  line1: true,
  city: true,
  province: true,
  postcode: true,
  lat: true,
  lng: true,
  instructions: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { consignments: true } },
} satisfies Prisma.ClientSelect;

export type ClientRow = Prisma.ClientGetPayload<{ select: typeof clientSelect }>;

export function list(includeInactive: boolean): Promise<ClientRow[]> {
  return prisma.client.findMany({
    where: includeInactive ? {} : { active: true },
    select: clientSelect,
    orderBy: { name: 'asc' },
  });
}

export function findById(id: string): Promise<ClientRow | null> {
  return prisma.client.findUnique({ where: { id }, select: clientSelect });
}

export function findByName(name: string) {
  return prisma.client.findFirst({
    where: { name: { equals: name, mode: 'insensitive' } },
    select: { id: true, name: true },
  });
}

export function findByCode(code: string) {
  return prisma.client.findFirst({
    where: { code: { equals: code, mode: 'insensitive' } },
    select: { id: true, code: true },
  });
}

export function create(data: Prisma.ClientCreateInput): Promise<ClientRow> {
  return prisma.client.create({ data, select: clientSelect });
}

/* ------------------------------------------------------------------ */
/* Customer picker search + operator quick-create                      */
/* ------------------------------------------------------------------ */

/** One customer as the picker shows it. */
export interface ClientHitRow {
  id: string;
  name: string;
  code: string;
  contactName: string | null;
  phone: string | null;
  email: string | null;
}

const hitSelect = {
  id: true,
  name: true,
  code: true,
  contactName: true,
  phone: true,
  email: true,
} satisfies Prisma.ClientSelect;

const SEARCH_LIMIT = 20;

// The phone queries below are Prisma tagged templates. Prisma reads the template's *cooked* strings, so '\D' would reach
// Postgres as a plain 'D' and strip the letter D instead of non-digits — always use the class '[^0-9]'.

/** Active customers (never the walk-in) whose phone, digits only, contains `digits`. Name order. */
export function searchByPhoneDigits(digits: string): Promise<ClientHitRow[]> {
  return prisma.$queryRaw<ClientHitRow[]>`
    SELECT id, name, code, "contactName", phone, email
    FROM clients
    WHERE active = true
      AND code <> ${WALK_IN_CODE}
      AND regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') LIKE '%' || ${digits} || '%'
    ORDER BY name ASC
    LIMIT 20`;
}

/** Active customers (never the walk-in) by name, contact, code prefix or email. Name order. */
export function searchByText(q: string): Promise<ClientHitRow[]> {
  return prisma.client.findMany({
    where: {
      active: true,
      code: { not: WALK_IN_CODE },
      OR: [
        { name: { contains: q, mode: 'insensitive' } },
        { contactName: { contains: q, mode: 'insensitive' } },
        { code: { startsWith: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ],
    },
    select: hitSelect,
    orderBy: { name: 'asc' },
    take: SEARCH_LIMIT,
  });
}

/**
 * Any customer, active or not (never the walk-in), whose phone ends in the same
 * last ten digits — a country code or formatting must not hide a duplicate.
 * An active match wins, so the 409 does not send the operator to an admin needlessly.
 */
export async function findByPhoneTail(
  tail: string,
): Promise<{ id: string; name: string; active: boolean } | null> {
  const rows = await prisma.$queryRaw<{ id: string; name: string; active: boolean }[]>`
    SELECT id, name, active
    FROM clients
    WHERE code <> ${WALK_IN_CODE}
      AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${tail}
    ORDER BY active DESC, name ASC
    LIMIT 1`;
  return rows[0] ?? null;
}

/** Every code, active client or not, that starts with `prefix` — upper-cased. One query feeds every candidate. */
export async function findCodesStartingWith(prefix: string): Promise<string[]> {
  const rows = await prisma.client.findMany({
    where: { code: { startsWith: prefix, mode: 'insensitive' } },
    select: { code: true },
  });
  return rows.map((r) => r.code.toUpperCase());
}

/**
 * True when `error` is a unique violation on the client code — the race where
 * another create took the picked code between the read and the insert. Kept
 * here so the service never touches Prisma's error types. With the pg driver
 * adapter the field (or index name, e.g. clients_code_key) sits on
 * `meta.driverAdapterError.cause.constraint`; `meta.target` and the
 * "Unique constraint failed on the …" line are read too, for other drivers.
 * Only those are read — never the whole message, whose code frame and file
 * paths could say "code" for an unrelated reason.
 */
export function isCodeConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const meta = (error.meta ?? {}) as {
    target?: unknown;
    driverAdapterError?: { cause?: { constraint?: { fields?: unknown; index?: unknown } } };
  };
  const constraint = meta.driverAdapterError?.cause?.constraint;
  const failedOn = /Unique constraint failed on the ([^\n]*)/.exec(error.message)?.[1];
  const parts = [meta.target, constraint?.fields, constraint?.index, failedOn]
    .flat()
    .filter((p): p is string => typeof p === 'string');
  // Whole word, so a name like `originalCode` never counts.
  return parts.some((p) => /(^|[^a-z])code([^a-z]|$)/i.test(p));
}

export function update(id: string, data: Prisma.ClientUpdateInput): Promise<ClientRow> {
  return prisma.client.update({ where: { id }, data, select: clientSelect });
}

/**
 * Only ever reached for a client with no orders — the service checks first.
 * The order counters go with it: they are number allocators and mean nothing
 * once the client they counted for is gone, but the FK would still block the
 * delete if they were left behind.
 */
export function remove(id: string) {
  return prisma.$transaction(async (tx) => {
    await tx.orderCounter.deleteMany({ where: { clientId: id } });
    await tx.client.delete({ where: { id } });
  });
}
