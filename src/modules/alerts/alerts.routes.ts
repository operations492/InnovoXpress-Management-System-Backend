import { Router } from 'express';
import * as controller from './alerts.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  alertConsignmentParamSchema,
  alertIdParamSchema,
  dismissAlertSchema,
  snoozeAlertSchema,
} from '../../schemas/alert.schema.js';

/*
 * /api/alerts — operator alerts. Operators and admins only; drivers get 403.
 * Phase 1 has no admin-only (finance) alerts, so every operator sees them all.
 */
const router = Router();

router.use(authenticate, requireMinRole('operator'));

router.get('/', asyncHandler(controller.list));
router.get('/updates', asyncHandler(controller.updates));
router.post('/check', asyncHandler(controller.check));
router.get(
  '/consignment/:id/events',
  validate(alertConsignmentParamSchema, 'params'),
  asyncHandler(controller.consignmentEvents),
);
router.post('/:id/claim', validate(alertIdParamSchema, 'params'), asyncHandler(controller.claim));
router.post(
  '/:id/snooze',
  validate(alertIdParamSchema, 'params'),
  validate(snoozeAlertSchema),
  asyncHandler(controller.snooze),
);
router.post(
  '/:id/dismiss',
  validate(alertIdParamSchema, 'params'),
  validate(dismissAlertSchema),
  asyncHandler(controller.dismiss),
);

export default router;
