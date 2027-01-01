import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { hasSqlState } from '../../utils/sqlState.js';
import { refreshTotals, shiftBackgroundSelect } from './invoices.repository.js';

/*
 * Driver shifts on an invoice. Every change locks the invoice first and then the shifts in
 * id order, and saves the line, the history and the new totals together.
 */

const TX = { maxWait: 5_000, timeout: 30_000 } as const;

/** Ended shifts of a customer that no invoice has yet. The day is the one it started on. */
export function findShiftsToBill(clientId: string, from?: Date, to?: Date) {
  return prisma.customerShift.findMany({
    where: {
      clientId,
      status: 'ENDED',
      onInvoice: false,
      ...(from || to ? { startedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
    take: 500,
    select: {
      id: true,
      startedAt: true,
      endedAt: true,
      startLat: true,
      startLng: true,
      endLat: true,
      endLng: true,
      breakSeconds: true,
      driver: { select: { id: true, name: true } },
      ...shiftBackgroundSelect,
    },
  });
}

export const findBilling = (clientId: string) =>
  prisma.client.findUnique({
    where: { id: clientId },
    select: { billByHours: true, shiftHourlyRate: true },
  });

/** The admin behind a change, as the shift's history keeps them. */
export async function findActor(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  return {
    at: new Date(),
    actorUserId: userId,
    actorName: user?.name ?? 'An admin',
    actorRole: 'admin',
  };
}

export interface LockedInvoice {
  number: string;
  status: string;
  clientId: string;
  taxPct: Prisma.Decimal;
}

async function lockInvoice(tx: Prisma.TransactionClient, id: string): Promise<LockedInvoice | null> {
  const [row] = await tx.$queryRaw<LockedInvoice[]>`
    SELECT "number", "status"::text AS "status", "clientId", "taxPct"
      FROM invoices WHERE "id" = ${id} FOR UPDATE`;
  return row ?? null;
}

export interface LockedShift {
  id: string;
  clientId: string;
  status: string;
  onInvoice: boolean;
  driverName: string;
  startedAt: Date | null;
  endedAt: Date | null;
  startLat: number | null;
  startLng: number | null;
  endLat: number | null;
  endLng: number | null;
  breakSeconds: number;
  hourlyRate: Prisma.Decimal | null;
}

export type ShiftEvent = Prisma.CustomerShiftEventCreateManyInput;
export type NewShiftLine = Omit<Prisma.InvoiceShiftLineCreateManyInput, 'invoiceId'>;

/** `build` sees the invoice and the shifts as they are under the lock, and may refuse. */
export function addShiftLines(
  invoiceId: string,
  shiftIds: readonly string[],
  build: (
    invoice: LockedInvoice | null,
    shifts: LockedShift[],
  ) => { lines: NewShiftLine[]; events: ShiftEvent[] },
): Promise<void> {
  return prisma.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, invoiceId);
    const shifts = await tx.$queryRaw<LockedShift[]>`
      SELECT s."id", s."clientId", s."status", s."onInvoice", d."name" AS "driverName",
             s."startedAt", s."endedAt", s."startLat", s."startLng", s."endLat", s."endLng",
             s."breakSeconds", c."shiftHourlyRate" AS "hourlyRate"
        FROM customer_shifts s
        JOIN drivers d ON d."id" = s."driverId"
        JOIN clients c ON c."id" = s."clientId"
       WHERE s."id" = ANY(${[...shiftIds]}::text[])
       ORDER BY s."id"
         FOR NO KEY UPDATE OF s`;
    const { lines, events } = build(invoice, shifts);
    await tx.invoiceShiftLine.createMany({ data: lines.map((l) => ({ ...l, invoiceId })) });
    await tx.customerShiftEvent.createMany({ data: events });
    await refreshTotals(invoiceId, tx);
  }, TX);
}

type Line = Prisma.InvoiceShiftLineGetPayload<object>;

/**
 * Changes one line, or removes it when `decide` answers `line: null`. Nothing is written
 * when it throws.
 */
export function changeShiftLine(
  invoiceId: string,
  lineId: string,
  decide: (
    invoice: LockedInvoice | null,
    line: Line | null,
  ) => { line: Prisma.InvoiceShiftLineUpdateInput | null; event: ShiftEvent },
): Promise<void> {
  return prisma.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, invoiceId);
    const found = await tx.invoiceShiftLine.findFirst({ where: { id: lineId, invoiceId } });
    const { line, event } = decide(invoice, found);
    if (line) await tx.invoiceShiftLine.update({ where: { id: lineId }, data: line });
    else await tx.invoiceShiftLine.delete({ where: { id: lineId } });
    await tx.customerShiftEvent.create({ data: event });
    await refreshTotals(invoiceId, tx);
  }, TX);
}

/** The shift is on an invoice already (invoice_shift_lines_shiftId_key). */
export const isBilledTwice = (err: unknown): boolean => hasSqlState(err, '23505');
