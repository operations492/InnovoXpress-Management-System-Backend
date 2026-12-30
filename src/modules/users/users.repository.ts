import { Prisma, type UserRole } from '@prisma/client';
import { prisma } from '../../config/prisma.js';

/** All Prisma access for user administration. */

const listSelect = {
  id: true,
  email: true,
  name: true,
  role: true,
  active: true,
  driverId: true,
  createdAt: true,
  driver: { select: { id: true, name: true, code: true, active: true, onShift: true } },
} satisfies Prisma.UserSelect;

export type UserRow = Prisma.UserGetPayload<{ select: typeof listSelect }>;

export function listUsers(params: { role?: UserRole; q?: string; includeInactive: boolean }) {
  const where: Prisma.UserWhereInput = {};
  if (params.role) where.role = params.role;
  if (!params.includeInactive) where.active = true;
  if (params.q) {
    where.OR = [
      { name: { contains: params.q, mode: 'insensitive' } },
      { email: { contains: params.q, mode: 'insensitive' } },
    ];
  }

  return prisma.user.findMany({
    where,
    select: listSelect,
    orderBy: [{ role: 'desc' }, { name: 'asc' }],
  });
}

export function findById(id: string) {
  return prisma.user.findUnique({ where: { id }, select: listSelect });
}

export function findByEmail(email: string) {
  return prisma.user.findUnique({ where: { email }, select: listSelect });
}

/** Which of these (lowercase) emails have an account. An older one may be stored with capitals. */
export async function findUsedEmails(emails: string[]): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ email: string }[]>`
    SELECT lower(email) AS email FROM users WHERE lower(email) = ANY(${emails}::text[])
  `;
  return rows.map((r) => r.email);
}

export interface NewProfile {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  driverId: string | null;
  /** The login still has DEFAULT_DRIVER_PASSWORD. The password itself is never stored here. */
  defaultPassword: boolean;
}

export function createProfile(data: NewProfile) {
  return prisma.user.create({ data, select: listSelect });
}

export function createProfiles(data: NewProfile[]) {
  return prisma.user.createMany({ data });
}

/** Fine to repeat: a profile that was saved before under this id is left as it is. */
export function ensureProfile(data: NewProfile) {
  return prisma.user.upsert({
    where: { id: data.id },
    create: data,
    update: {},
    select: { id: true },
  });
}

export function updateProfile(
  id: string,
  data: {
    email?: string;
    name?: string;
    role?: UserRole;
    active?: boolean;
    defaultPassword?: boolean;
  },
) {
  return prisma.user.update({ where: { id }, data, select: listSelect });
}

/** A roster driver with their login. `role`, because a driver promoted to staff keeps the link. */
export function findDriverLogin(driverId: string) {
  return prisma.driver.findUnique({
    where: { id: driverId },
    select: {
      id: true,
      name: true,
      user: { select: { id: true, email: true, role: true } },
    },
  });
}

export function deleteProfile(id: string) {
  return prisma.user.delete({ where: { id } });
}

/** How many admins could still log in — the last one must never be removable. */
export function countActiveAdmins() {
  return prisma.user.count({ where: { role: 'admin', active: true } });
}

/* ------------------------------------------------------------------ */
/* drivers                                                             */
/* ------------------------------------------------------------------ */

/**
 * The drivers an import wants to change, and those who hold a code it wants to give
 * out. Give the codes in lowercase: capitals make no difference in an External ID.
 */
export function findDriversByIdOrCode(ids: string[], codes: string[]) {
  return prisma.$queryRaw<{ id: string; code: string | null }[]>`
    SELECT id, code FROM drivers
    WHERE id = ANY(${ids}::text[]) OR lower(code) = ANY(${codes}::text[])
  `;
}

export function createDriver(data: {
  name: string;
  code?: string;
  mobile?: string;
  /** The roster's contact email: the sign-in address the driver was created with. */
  email?: string;
  mapColorIndex?: number;
  inHouse?: boolean;
}) {
  return prisma.driver.create({ data, select: { id: true, name: true, code: true } });
}

/** A driver of an import. The id is made beforehand, so that the rows can be told apart after. */
export interface NewDriver {
  id: string;
  name: string;
  code: string | null;
  mobile: string | null;
  email: string;
  mapColorIndex: number;
  inHouse: boolean;
}

export function createDrivers(data: NewDriver[]) {
  return prisma.driver.createMany({ data });
}

/** Fine to repeat: a driver who was saved before under this id is left as they are. */
export function ensureDriver(data: NewDriver) {
  return prisma.driver.upsert({
    where: { id: data.id },
    create: data,
    update: {},
    select: { id: true },
  });
}

/** What an import changes on a driver. What is left out stays as it is. */
export interface DriverChange {
  id: string;
  name?: string;
  code?: string;
  mobile?: string;
  inHouse?: boolean;
}

/** All in one statement. `updatedAt` by hand: raw SQL bypasses Prisma's `@updatedAt`. */
export function updateDrivers(changes: DriverChange[]) {
  return prisma.$executeRaw`
    UPDATE drivers d
    SET name = COALESCE(c.name, d.name),
        code = COALESCE(c.code, d.code),
        mobile = COALESCE(c.mobile, d.mobile),
        "inHouse" = COALESCE(c."inHouse", d."inHouse"),
        "updatedAt" = now() AT TIME ZONE 'utc'
    FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb)
      AS c(id text, name text, code text, mobile text, "inHouse" boolean)
    WHERE d.id = c.id
  `;
}

export function updateDriver({ id, ...data }: DriverChange) {
  return prisma.driver.update({ where: { id }, data, select: { id: true } });
}

/**
 * Only for taking back a driver whose login could not be made. Nobody can delete a
 * driver: one who has left is deactivated.
 */
export function deleteDriver(id: string) {
  return prisma.driver.delete({ where: { id } });
}

/** The same for the drivers of an import. */
export function deleteDrivers(ids: string[]) {
  return prisma.driver.deleteMany({ where: { id: { in: ids } } });
}

/** Roster drivers with no login yet — what the create form offers to link. */
export function findUnlinkedDrivers() {
  return prisma.driver.findMany({
    where: { active: true, user: null },
    select: { id: true, name: true, code: true, mobile: true },
    orderBy: { name: 'asc' },
  });
}

export async function setDriverActive(id: string, active: boolean) {
  if (active) return prisma.driver.update({ where: { id }, data: { active: true } });

  // Someone who has left is not on shift either — but the close time is stamped
  // only if a shift was genuinely open. A blind write would overwrite the real
  // end of their last shift with the moment an admin got round to the paperwork,
  // which could be weeks later.
  const [, driver] = await prisma.$transaction([
    prisma.driver.updateMany({
      where: { id, onShift: true },
      data: { onShift: false, shiftEndedAt: new Date() },
    }),
    prisma.driver.update({ where: { id }, data: { active: false, onShift: false } }),
  ]);
  return driver;
}

export type ShiftRow = {
  id: string;
  name: string;
  onShift: boolean;
  shiftStartedAt: Date | null;
  shiftEndedAt: Date | null;
};

/**
 * Clock a driver on or off.
 *
 * Raw SQL rather than `prisma.driver.update` because both timestamps depend on
 * the row's *current* `onShift`, which Prisma cannot express in a data payload —
 * and reading it first would leave a gap where two taps from a flaky phone
 * interleave.
 *
 * The rules, in one statement:
 *   - clocking on   → start = now, end = null (the shift is open)
 *   - clocking off  → end = now, start untouched (the pair is the shift's window)
 *   - tapping the button you are already on → nothing moves, so a retry after a
 *     lost response is harmless and cannot stretch or truncate the shift
 *
 * `updatedAt` is set by hand: raw SQL bypasses Prisma's `@updatedAt`.
 */
export async function setShift(driverId: string, onShift: boolean): Promise<ShiftRow | null> {
  const rows = await prisma.$queryRaw<ShiftRow[]>`
    UPDATE drivers
    SET "onShift" = ${onShift},
        "shiftStartedAt" = CASE
          WHEN ${onShift} AND NOT "onShift" THEN now() AT TIME ZONE 'utc'
          ELSE "shiftStartedAt"
        END,
        "shiftEndedAt" = CASE
          WHEN ${onShift} THEN NULL
          WHEN "onShift" THEN now() AT TIME ZONE 'utc'
          ELSE "shiftEndedAt"
        END,
        "updatedAt" = now() AT TIME ZONE 'utc'
    WHERE id = ${driverId}
    RETURNING id, name, "onShift", "shiftStartedAt", "shiftEndedAt"
  `;
  return rows[0] ?? null;
}
