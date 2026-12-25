import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { conversationIdParamSchema } from '../../schemas/chat.schema.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as controller from './chat.controller.js';

/*
 * /api/consignments/:id/chat — the chat inside one order. Mounted in app.ts BEFORE
 * /api/consignments. It only opens the thread, making it on first use; reading and
 * writing go through /api/chat/conversations/:id like any other chat.
 */
const router = Router({ mergeParams: true });

router.post(
  '/',
  authenticate,
  requireMinRole('driver'),
  validate(conversationIdParamSchema, 'params'),
  asyncHandler(controller.openOrderChat),
);

export default router;
