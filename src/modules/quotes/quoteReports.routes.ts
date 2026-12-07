import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  quoteChangesQuerySchema,
  quoteGapsQuerySchema,
  quoteVsInvoiceQuerySchema,
  savedQuotesQuerySchema,
} from '../../schemas/quoteReports.schema.js';
import * as controller from './quoteReports.controller.js';

/*
 * /api/quote-reports — Finance → Quotes. Operators and admins only; read-only.
 */
const router = Router();

router.use(authenticate, requireMinRole('operator'));

router.get('/saved', validate(savedQuotesQuerySchema, 'query'), controller.saved);
router.get('/changes', validate(quoteChangesQuerySchema, 'query'), controller.changes);
router.get('/gaps', validate(quoteGapsQuerySchema, 'query'), controller.gaps);
router.get('/vs-invoice', validate(quoteVsInvoiceQuerySchema, 'query'), controller.vsInvoice);

export default router;
