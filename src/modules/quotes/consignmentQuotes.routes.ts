import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { consignmentQuoteParamSchema, saveOrderQuoteSchema } from '../../schemas/quote.schema.js';
import * as controller from './quotes.controller.js';

/*
 * /api/consignments/:id/quotes — an order's quotes. Mounted in app.ts BEFORE
 * /api/consignments. Operators and admins only: a driver may own the order
 * but never sees its price.
 */
const router = Router({ mergeParams: true });

router.use(authenticate, requireMinRole('operator'));

router.get('/', validate(consignmentQuoteParamSchema, 'params'), controller.getForOrder);
router.post(
  '/',
  validate(consignmentQuoteParamSchema, 'params'),
  validate(saveOrderQuoteSchema),
  controller.saveForOrder,
);

export default router;
