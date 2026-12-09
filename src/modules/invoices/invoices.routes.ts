import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  addLinesSchema,
  createInvoiceSchema,
  editLineSchema,
  invoiceIdParamSchema,
  invoiceLineParamSchema,
  linePriceSourceSchema,
  lineQuoteSchema,
  listInvoicesQuerySchema,
  previewInvoiceSchema,
  invoiceCandidatesSchema,
  priceJobsSchema,
  sendInvoiceSchema,
  updateFinanceSettingsSchema,
  updateInvoiceSchema,
} from '../../schemas/invoice.schema.js';
import * as controller from './invoices.controller.js';

const router = Router();

router.use(authenticate);

/*
 * An invoice is margin made explicit, so the floor is `operator` throughout —
 * the same reasoning as the rate cards it is built from, and a driver must
 * never see what their customer was charged.
 *
 * Approval is the one exception and is admin-only. It is the act that freezes
 * the numbers and puts a name against them, which is a different kind of
 * authority from raising the paperwork.
 */

/* ------------------------------------------------------------- settings */
// Before /:id, or "settings" is read as an invoice id.
router.get('/settings', requireMinRole('operator'), controller.getSettings);
router.put(
  '/settings',
  requireMinRole('admin'),
  validate(updateFinanceSettingsSchema),
  controller.putSettings,
);

/* --------------------------------------------------------------- browse */
router.get('/', requireMinRole('operator'), validate(listInvoicesQuerySchema, 'query'), controller.list);

/*
 * What could be billed. A POST because the question carries a body and prices
 * every candidate on the way through; nothing is created or stored.
 */
router.post('/preview', requireMinRole('operator'), validate(previewInvoiceSchema), controller.preview);

/*
 * The instant list, then the prices. The console lists candidates with no
 * paid lookups and prices only the jobs an operator ticks. POSTs for the same
 * reason as /preview: a body, and nothing created.
 */
router.post(
  '/candidates',
  requireMinRole('operator'),
  validate(invoiceCandidatesSchema),
  controller.candidates,
);
router.post('/price-jobs', requireMinRole('operator'), validate(priceJobsSchema), controller.priceJobs);

router.post('/', requireMinRole('operator'), validate(createInvoiceSchema), controller.create);

router.get('/:id', requireMinRole('operator'), validate(invoiceIdParamSchema, 'params'), controller.get);

router.get(
  '/:id/invoice.pdf',
  requireMinRole('operator'),
  validate(invoiceIdParamSchema, 'params'),
  controller.print,
);

router.patch(
  '/:id',
  requireMinRole('operator'),
  validate(invoiceIdParamSchema, 'params'),
  validate(updateInvoiceSchema),
  controller.update,
);

router.delete(
  '/:id',
  requireMinRole('admin'),
  validate(invoiceIdParamSchema, 'params'),
  controller.remove,
);

/* ------------------------------------------------------------- approval */
router.post(
  '/:id/approve',
  requireMinRole('admin'),
  validate(invoiceIdParamSchema, 'params'),
  controller.approve,
);
router.post(
  '/:id/unapprove',
  requireMinRole('admin'),
  validate(invoiceIdParamSchema, 'params'),
  controller.unapprove,
);

/* ---------------------------------------------------------------- email */
// Operator+, not admin: approval is the act that needs authority, and the
// service refuses anything not yet approved. Sending what is already final is
// clerical.
router.post(
  '/:id/send',
  requireMinRole('operator'),
  validate(invoiceIdParamSchema, 'params'),
  validate(sendInvoiceSchema),
  controller.send,
);

/* ---------------------------------------------------------------- lines */
router.post(
  '/:id/lines',
  requireMinRole('operator'),
  validate(invoiceIdParamSchema, 'params'),
  validate(addLinesSchema),
  controller.addLines,
);
router.delete(
  '/:id/lines/:lineId',
  requireMinRole('operator'),
  validate(invoiceLineParamSchema, 'params'),
  controller.removeLine,
);
router.patch(
  '/:id/lines/:lineId',
  requireMinRole('operator'),
  validate(invoiceLineParamSchema, 'params'),
  validate(editLineSchema),
  controller.editLine,
);
router.post(
  '/:id/lines/:lineId/reprice',
  requireMinRole('operator'),
  validate(invoiceLineParamSchema, 'params'),
  controller.repriceLine,
);

/*
 * A quoted job: charge one row from the rate card or from the quote. Admin
 * only — operators do not handle invoice prices; the admin decides. Everyone
 * operator+ may read the job's price history.
 */
router.post(
  '/:id/lines/:lineId/price-source',
  requireMinRole('admin'),
  validate(invoiceLineParamSchema, 'params'),
  validate(linePriceSourceSchema),
  controller.setPriceSource,
);
// Which saved version of the job's quote prices the line, or null for the
// rate card alone. Admin only, for the same reason as price-source.
router.post(
  '/:id/lines/:lineId/quote',
  requireMinRole('admin'),
  validate(invoiceLineParamSchema, 'params'),
  validate(lineQuoteSchema),
  controller.setLineQuote,
);
router.get(
  '/:id/lines/:lineId/price-log',
  requireMinRole('operator'),
  validate(invoiceLineParamSchema, 'params'),
  controller.linePriceLog,
);
// Services the operator may add to the job: price and where it came from
// (customer card, Generic card or standard). Read-only, so operator+.
router.get(
  '/:id/lines/:lineId/service-options',
  requireMinRole('operator'),
  validate(invoiceLineParamSchema, 'params'),
  controller.lineServiceOptions,
);

/*
 * Reprice every job on the invoice from the rate card alone, as if none had a
 * quote. Admin only, like the per-line choices above. A job the card cannot
 * price is skipped, left as it was, and reported. No `/:id/:x` route exists,
 * so nothing above can swallow this path.
 */
router.post(
  '/:id/use-card-price',
  requireMinRole('admin'),
  validate(invoiceIdParamSchema, 'params'),
  controller.useCardPrices,
);

export default router;
