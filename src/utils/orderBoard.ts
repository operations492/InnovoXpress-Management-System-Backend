import { ConsignmentStatus, type Prisma } from '@prisma/client';
import { OPEN_STATUSES } from '../constants/statusFlow.js';
import { addDays, businessDate, startOfBusinessDay } from './businessTime.js';

/**
 * What the dashboard's words mean: overdue, due today, delivered today…
 *
 * ⚠️ The single source of truth. The dashboard counts with these limits and
 * `GET /api/consignments?board=…` lists with them, so a number always equals the
 * list it opens. `tests/dashboard.test.ts` compares the two for every board.
 */
export const ORDER_BOARDS = [
  'active',
  'overdue',
  'due-today',
  'not-due',
  'delivered-today',
  'unassigned',
  'unassigned-due',
  'failed',
] as const;

export type OrderBoard = (typeof ORDER_BOARDS)[number];

export interface BoardDay {
  /** The business day, YYYY-MM-DD. */
  day: string;
  /** Its first moment, and the first moment of the next one: compare with `>=` and `<`. */
  start: Date;
  end: Date;
}

/** A business day's limits. Each end is worked out on its own, so a 23 or 25 hour day is right too. */
export function boardDay(day: string = businessDate(new Date())): BoardDay {
  return { day, start: startOfBusinessDay(day), end: startOfBusinessDay(addDays(day, 1)) };
}

/** `today` is a parameter so one request, or a test, reads one day throughout. */
export function boardWhere(board: OrderBoard, today: BoardDay = boardDay()): Prisma.ConsignmentWhereInput {
  const open = { status: { in: [...OPEN_STATUSES] } };

  switch (board) {
    case 'active':
      return open;
    case 'overdue':
      return { ...open, deliverBefore: { lt: today.start } };
    case 'due-today':
      return { ...open, deliverBefore: { gte: today.start, lt: today.end } };
    case 'not-due':
      return { ...open, deliverBefore: { gte: today.end } };
    case 'delivered-today':
      // Both: an order moved from Delivered to Failed keeps its delivered time.
      return { status: ConsignmentStatus.DELIVERED, deliveredAt: { gte: today.start, lt: today.end } };
    case 'unassigned':
      return { status: ConsignmentStatus.UNASSIGNED };
    case 'unassigned-due':
      return { status: ConsignmentStatus.UNASSIGNED, deliverBefore: { lt: today.end } };
    case 'failed':
      return { status: ConsignmentStatus.FAILED };
  }
}
