import type { Request } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { getValidatedQuery } from '../../middleware/validate.js';
import { AppError } from '../../utils/httpError.js';
import { isClosedOff } from '../../constants/statusFlow.js';
import type {
  ListConsignmentsQuery,
  ServicesForClientQuery,
} from '../../schemas/query.schema.js';
import * as service from './consignments.service.js';
import { overrideStatus as overrideStatusOf } from './consignments.override.service.js';
import { previewBillableDistance } from './consignments.distance.js';

type OrderDetail = Awaited<ReturnType<typeof service.getConsignment>>;

function actorOf(req: Request): service.Actor {
  if (!req.user) throw AppError.unauthorized();
  return { id: req.user.id, email: req.user.email, role: req.user.role };
}

/**
 * Express 5 types every path param as `string | string[]`. The route validates
 * `:id` with consignmentIdParamSchema first, so by the time a handler runs it is
 * a single validated string.
 */
function idOf(req: Request): string {
  return (req.params as unknown as { id: string }).id;
}

/**
 * A step dispatch set by hand, or one in or out of Failed / Cancelled.
 *
 * The first carries the operator's reason, which is written for the office; the
 * second names a status the installed apps have never heard of.
 */
function hiddenFromDriver(event: OrderDetail['timeline'][number]): boolean {
  return (
    event.isOverride ||
    isClosedOff(event.toStatus) ||
    (event.fromStatus !== null && isClosedOff(event.fromStatus))
  );
}

/**
 * Strip what is meant for the office before an order reaches a driver.
 *
 * `generalNote` is "Operator notes" in the console — written for the
 * operations team, not the person at the door. The assigned driver can reach
 * an order through two routes here (read, and the manual status steps), so the
 * redaction happens at the edge rather than trusting every app build to not
 * render it: a field that is sent can be read off the network by anyone.
 *
 * Pickup and drop notes are untouched — those are written FOR the driver. The
 * invoice an order is on is finance's business, and corrections by dispatch are
 * left out of the timeline (see `hiddenFromDriver`).
 */
function forViewer(req: Request, dto: OrderDetail): object {
  if (req.user?.role !== 'driver') return dto;
  const copy: Record<string, unknown> = {
    ...dto,
    timeline: dto.timeline.filter((event) => !hiddenFromDriver(event)),
  };
  delete copy.generalNote;
  delete copy.invoiceNumber;
  return copy;
}

export const create = asyncHandler(async (req, res) => {
  const created = await service.createConsignment(req.body, actorOf(req));
  res.status(201).json(created);
});

export const list = asyncHandler(async (req, res) => {
  const query = getValidatedQuery<ListConsignmentsQuery>(req);
  res.status(200).json(await service.listConsignments(query));
});

export const getOne = asyncHandler(async (req, res) => {
  const driverId = req.user?.role === 'driver' ? req.user.driverId : null;
  res.status(200).json(forViewer(req, await service.viewConsignment(idOf(req), driverId)));
});

export const update = asyncHandler(async (req, res) => {
  const updated = await service.updateConsignment(idOf(req), req.body, actorOf(req));
  res.status(200).json(updated);
});

export const changeStatus = asyncHandler(async (req, res) => {
  const updated = await service.changeStatus(idOf(req), req.body, actorOf(req));
  res.status(200).json(forViewer(req, updated));
});

export const assignBulk = asyncHandler(async (req, res) => {
  // 200, never 207. Partial success is the normal outcome here, and a status code
  // most HTTP clients treat as exotic would push every caller into special-casing
  // what is really just a body to read.
  res.status(200).json(await service.assignDriverBulk(req.body, actorOf(req)));
});

export const unassignBulk = asyncHandler(async (req, res) => {
  // 200 for the same reason as assignBulk: partial success is a body to read.
  res.status(200).json(await service.unassignDriverBulk(req.body, actorOf(req)));
});

export const overrideStatus = asyncHandler(async (req, res) => {
  // 200 for the same reason as assignBulk: partial success is a body to read.
  res.status(200).json(await overrideStatusOf(req.body, actorOf(req)));
});

export const importConsignments = asyncHandler(async (req, res) => {
  // 200 for the same reason as assignBulk: some rows failing is a body to read.
  const { rows, keys } = req.body;
  res.status(200).json(await service.importConsignments(rows, actorOf(req), keys));
});

export const pinsBulk = asyncHandler(async (req, res) => {
  res.status(200).json(await service.fillReceiverPins(req.body, actorOf(req)));
});

export const statusBulk = asyncHandler(async (req, res) => {
  // No role gate on the route: drivers use this like PATCH /:id/status, and the
  // service checks ownership per order. 200 for the same reason as assignBulk.
  const actor = actorOf(req);
  const caller: service.BulkCaller = {
    actor,
    role: req.user!.role,
    driverId: req.user!.driverId ?? null,
  };
  res.status(200).json(await service.changeStatusBulk(req.body, caller));
});

export const assign = asyncHandler(async (req, res) => {
  const updated = await service.assignDriver(idOf(req), req.body, actorOf(req));
  res.status(200).json(updated);
});

export const unassign = asyncHandler(async (req, res) => {
  const updated = await service.unassignDriver(idOf(req), actorOf(req));
  res.status(200).json(updated);
});

export const servicesForClient = asyncHandler(async (req, res) => {
  const { serviceLevelId } = getValidatedQuery<ServicesForClientQuery>(req);
  res
    .status(200)
    .json(
      await service.listServicesForClient(req.params.clientId as string, serviceLevelId ?? null),
    );
});

// The order form's read-only distance, before the order exists. Stores nothing.
export const previewDistance = asyncHandler(async (req, res) => {
  res.status(200).json(await previewBillableDistance(req.body.from, req.body.to));
});
