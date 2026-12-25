import { Router } from 'express';
import * as controller from './users.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  createDriverAccountSchema,
  createUserSchema,
  setDriverPasswordSchema,
  updateUserSchema,
  userIdParamSchema,
  usersQuerySchema,
} from '../../schemas/user.schema.js';

/**
 * User administration — admin only, except the two driver-login routes below.
 *
 * This is the one part of the API that can create the credentials to reach the
 * rest of it, so there is no operator-level read here: an operator cannot even
 * list who exists.
 */
const router = Router();

router.use(authenticate);

/*
 * What an operator may do here: add a driver with their app login, and set a
 * driver's password. Neither can touch a staff account (the service checks).
 * Multi-segment paths, so neither can be taken for /:id.
 */
router.post(
  '/drivers',
  requireMinRole('operator'),
  validate(createDriverAccountSchema),
  asyncHandler(controller.createDriverAccount),
);
router.post(
  '/drivers/:id/password',
  requireMinRole('operator'),
  validate(userIdParamSchema, 'params'),
  validate(setDriverPasswordSchema),
  asyncHandler(controller.setDriverPassword),
);

// Everything declared after this line is admin only.
router.use(requireMinRole('admin'));

// Before /:id, or "unlinked-drivers" is read as an id.
router.get('/unlinked-drivers', asyncHandler(controller.unlinkedDrivers));

router.get('/', validate(usersQuerySchema, 'query'), asyncHandler(controller.list));

router.post('/', validate(createUserSchema), asyncHandler(controller.create));

router.get('/:id', validate(userIdParamSchema, 'params'), asyncHandler(controller.get));

router.patch(
  '/:id',
  validate(userIdParamSchema, 'params'),
  validate(updateUserSchema),
  asyncHandler(controller.update),
);

router.delete('/:id', validate(userIdParamSchema, 'params'), asyncHandler(controller.remove));

/** Remove a courier from the roster entirely — only if they have no history. */
router.delete(
  '/drivers/:id',
  validate(userIdParamSchema, 'params'),
  asyncHandler(controller.removeDriver),
);

export default router;
