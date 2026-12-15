import type { Request } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/httpError.js';
import { getValidatedQuery } from '../../middleware/validate.js';
import type {
  CreateRouteInput,
  RecalculateInput,
  ReorderRouteInput,
} from '../../schemas/route.schema.js';
import * as service from './routes.service.js';

function actorId(req: Request): string {
  if (!req.user) throw AppError.unauthorized();
  return req.user.id;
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

export const create = asyncHandler(async (req, res) => {
  const created = await service.createRoute(req.body as CreateRouteInput, actorId(req));
  res.status(201).json(created);
});

export const forDriver = asyncHandler(async (req, res) => {
  // 200 with `null` rather than 404: "this driver has no plan" is a normal answer
  // the DRIVERS tab asks for constantly, not an error worth a red toast.
  res.status(200).json({ route: await service.activeRoute(driverIdOf(req)) });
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
  res.status(200).json(await service.optimisePreview(routeIdOf(req)));
});

export const clear = asyncHandler(async (req, res) => {
  res.status(200).json(await service.clearRoute(driverIdOf(req)));
});

/** The driver app: this driver's Sent route, or `{ data: null }` when none was sent. */
export const me = asyncHandler(async (req, res) => {
  res.status(200).json(await service.driverRoute(ownDriverId(req)));
});

/** Push the current plan to the driver's phone. Same body as `forDriver`: `{ route }`. */
export const send = asyncHandler(async (req, res) => {
  res.status(200).json({ route: await service.sendRoute(routeIdOf(req), actorId(req)) });
});

export const removeStop = asyncHandler(async (req, res) => {
  const { version } = getValidatedQuery<{ version: number }>(req);
  res
    .status(200)
    .json(await service.removeStop(routeIdOf(req), consignmentIdOf(req), version));
});
