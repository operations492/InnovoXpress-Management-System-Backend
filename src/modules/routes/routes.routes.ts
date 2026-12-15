import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireDriver, requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  createRouteSchema,
  driverIdParamSchema,
  recalculateSchema,
  removeStopQuerySchema,
  reorderRouteSchema,
  routeIdParamSchema,
  routeStopParamsSchema,
} from '../../schemas/route.schema.js';
import * as controller from './routes.controller.js';

/**
 * Planned delivery runs, at /api/routes.
 *
 * Operator+ for everything but one route. A plan is a dispatcher's working document
 * until an operator deliberately Sends it; after that the driver may read their own
 * Sent route at GET /me — and nothing else here.
 *
 * Google Routes is metered, so no read here ever calls it: every GET answers from
 * what is stored. Recalculate (POST /:id/recalculate, or `recalculate: true` on a
 * reorder) is the one explicit call that spends money on a fresh line and timings.
 */
const router = Router();

/**
 * Registered BEFORE the file-wide operator gate on purpose. Express runs routes and
 * `use` middleware in registration order, and this handler ends the chain by sending
 * a response (or passes an error straight to the error handler), so a driver never
 * reaches `requireMinRole('operator')` below — and is never let past it either.
 */
router.get('/me', authenticate, requireDriver, controller.me);

router.use(authenticate, requireMinRole('operator'));

router.post('/', validate(createRouteSchema), controller.create);

/** What the DRIVERS tab loads when a driver is selected. */
router.get(
  '/driver/:driverId',
  validate(driverIdParamSchema, 'params'),
  controller.forDriver,
);

router.delete(
  '/driver/:driverId',
  validate(driverIdParamSchema, 'params'),
  controller.clear,
);

/** Apply an operator's own order. Strictly a permutation of the current stops. */
router.patch(
  '/:id/sequence',
  validate(routeIdParamSchema, 'params'),
  validate(reorderRouteSchema),
  controller.reorder,
);

/** What the optimiser WOULD do. Changes nothing — accepting it is a reorder. */
router.post('/:id/optimise', validate(routeIdParamSchema, 'params'), controller.optimise);

/** Push the current plan to the driver's app. Only an ACTIVE route can be sent. */
router.post('/:id/send', validate(routeIdParamSchema, 'params'), controller.send);

/** Re-ask Google for the saved order's line and timings. `version` is the optimistic lock. */
router.post(
  '/:id/recalculate',
  validate(routeIdParamSchema, 'params'),
  validate(recalculateSchema),
  controller.recalculate,
);

/** Take one stop off the plan. `?version=` is the same optimistic lock as a reorder. */
router.delete(
  '/:id/stops/:consignmentId',
  validate(routeStopParamsSchema, 'params'),
  validate(removeStopQuerySchema, 'query'),
  controller.removeStop,
);

export default router;
