import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  calculateQuoteSchema,
  quoteIdParamSchema,
  saveQuickQuoteSchema,
} from '../../schemas/quote.schema.js';
import * as controller from './quotes.controller.js';

/*
 * /api/quotes — operators and admins only. Drivers never see a price: nothing
 * here is added to the consignment DTO, the driver app or a realtime payload.
 */
const router = Router();

router.use(authenticate, requireMinRole('operator'));

// `/calculate` before `/:quoteId`.
router.post('/calculate', validate(calculateQuoteSchema), controller.calculate);
router.post('/', validate(saveQuickQuoteSchema), controller.saveQuick);
router.get('/:quoteId', validate(quoteIdParamSchema, 'params'), controller.get);

export default router;
