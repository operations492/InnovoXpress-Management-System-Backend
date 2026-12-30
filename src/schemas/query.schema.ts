import { z } from 'zod';
import { ConsignmentStatus, TaskType } from '@prisma/client';
import { MAP_TABS } from '../constants/mapTabs.js';
import { ORDER_BOARDS } from '../utils/orderBoard.js';

export const listConsignmentsQuerySchema = z
  .object({
    status: z.enum(ConsignmentStatus).optional(),
    /** Client scoping — the primary lens for this system. */
    clientId: z.string().min(1).optional(),
    driverId: z.string().min(1).optional(),
    unassigned: z.enum(['true', 'false']).optional(),
    taskType: z.enum(TaskType).optional(),

    /** Dispatch map sidebar grouping — an enum over MAP_TABS so the two cannot drift. */
    tab: z.enum(MAP_TABS).optional(),

    /** A number on the dashboard: lists exactly the orders it counted. */
    board: z.enum(ORDER_BOARDS).optional(),

    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),

    /**
     * Delivery deadline on or before this date. Separate from `from`/`to`, which
     * bound `createdAt` — "logged last week" and "due by Friday" are different
     * questions and an operator asks the second one far more often.
     */
    deliverBy: z.coerce.date().optional(),

    /** Free text across order no, client ref, sender/receiver name and city. */
    q: z.string().trim().min(1).max(120).optional(),

    /**
     * Ops Log flag: `open` — an unresolved, unretracted needs-action note;
     * `cancelled` — a customer cancellation that stands (not withdrawn, not retracted).
     */
    opsFlag: z.enum(['open', 'cancelled']).optional(),

    page: z.coerce.number().int().min(1).default(1),
    /** 500, so the console shows a big import at once. */
    pageSize: z.coerce.number().int().min(1).max(500).default(20),

    sort: z
      .enum(['createdAt', 'orderNo', 'status', 'pickupAfter', 'deliverBefore'])
      .default('createdAt'),
    order: z.enum(['asc', 'desc']).default('desc'),
  })
  .strict();

export type ListConsignmentsQuery = z.infer<typeof listConsignmentsQuerySchema>;

/**
 * GET /api/consignments/services/:clientId?serviceLevelId=… — the level whose
 * card prices the consignment form shows. Optional: without it the list is
 * empty. ServiceLevel ids are cuids, so a bounded non-empty string; an empty
 * `serviceLevelId=` is a 400 rather than silently meaning "no level".
 */
export const servicesForClientQuerySchema = z
  .object({ serviceLevelId: z.string().min(1).max(64).optional() })
  .strict();

export type ServicesForClientQuery = z.infer<typeof servicesForClientQuerySchema>;
