import type { Request } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/httpError.js';
import { getValidatedQuery } from '../../middleware/validate.js';
import type {
  CancelRouteInput,
  CreateRouteInput,
  OptimiseInput,
  PlanRouteInput,
  RecalculateInput,
  ReorderRouteInput,
} from '../../schemas/route.schema.js';
import * as dispatch from './routes.dispatch.service.js';
import * as service from './routes.service.js';

function actorOf(req: Request): { id: string; email: string } {
  if (!req.user) throw AppError.unauthorized();
  return { id: req.user.id, email: req.user.email };
}

/** The signed-in driver's own id. `requireDriver` has already demanded it. */
function ownDriverId(req: Request): string {
  if (!req.user) throw AppError.unauthorized();
  if (!req.user.driverId) throw AppError.forbidden('This endpoint is for the driver app');
  return req.user.driverId;
}

const routeIdOf = (req: Request) => (req.params as unknown as { id: string }).id;
const driverIdOf = (req: Request) => (req.params as unknown as { driverId: string }).driverId;
const consignmentIdOf = (req: Request) =>
  (req.params as unknown as { consignmentId: string }).consignmentId;

/**
 * Assign and route in one step. 201 for a new route; 200 for an Add or a repeated request.
 * Answers the route DTO with `late` and `unplaced` beside its fields, like `recalculate`.
 */
export const planRoute = asyncHandler(async (req, res) => {
  const input = req.body as PlanRouteInput;
  const { created, route, ...findings } = await dispatch.planRoute(input, actorOf(req));
  res.status(created ? 201 : 200).json({ ...route, ...findings });
});

/** Cancel one route, with what becomes of its orders in the body. */
export const cancelRoute = asyncHandler(async (req, res) => {
  const input = req.body as CancelRouteInput;
  res.status(200).json(await dispatch.cancelRoute(routeIdOf(req), input, actorOf(req)));
});

export const create = asyncHandler(async (req, res) => {
  const created = await service.createRoute(req.body as CreateRouteInput, actorOf(req).id);
  res.status(201).json(created);
});

export const forDriver = asyncHandler(async (req, res) => {
  // 200 with an empty list rather than 404: "this driver has no plan" is a normal answer
  // the DRIVERS tab asks for constantly, not an error worth a red toast.
  res.status(200).json(await service.routesForDriver(driverIdOf(req)));
});

export const reorder = asyncHandler(async (req, res) => {
  res.status(200).json(await service.reorder(routeIdOf(req), req.body as ReorderRouteInput));
});

/** The explicit, billed re-ask of Google for the saved order. Bare DTO, like `reorder`. */
export const recalculate = asyncHandler(async (req, res) => {
  const { version } = req.body as RecalculateInput;
  res.status(200).json(await service.recalculate(routeIdOf(req), version));
});

export const optimise = asyncHandler(async (req, res) => {
  const { meetDeadlines } = req.body as OptimiseInput;
  res.status(200).json(await service.optimisePreview(routeIdOf(req), meetDeadlines));
});

/** The driver app: all of this driver's Sent routes, unfinished first. */
export const mine = asyncHandler(async (req, res) => {
  res.status(200).json(await service.driverRoutes(ownDriverId(req)));
});

/** Driver apps before 1.2.0 show one route: that one, or `{ data: null }` when none was sent. */
export const me = asyncHandler(async (req, res) => {
  res.status(200).json(await service.driverRoute(ownDriverId(req)));
});

/** Push the current plan to the driver's phone. Answers `{ route }`. */
export const send = asyncHandler(async (req, res) => {
  res.status(200).json({ route: await service.sendRoute(routeIdOf(req), actorOf(req).id) });
});

export const removeStop = asyncHandler(async (req, res) => {
  const { version } = getValidatedQuery<{ version: number }>(req);
  res
    .status(200)
    .json(await service.removeStop(routeIdOf(req), consignmentIdOf(req), version));
});
