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
  addShiftLinesSchema,
  editShiftLineSchema,
  shiftCandidatesQuerySchema,
} from '../../schemas/invoice.schema.js';
import * as controller from './invoices.controller.js';

const router = Router();

/*
 * Finance is admin-only, so the whole router is gated here and no route below
 * repeats it. An invoice is margin made explicit: operators do not handle
 * invoice prices, and a driver must never see what their customer was charged.
 */
router.use(authenticate, requireMinRole('admin'));

/* ------------------------------------------------------------- settings */
// Before /:id, or "settings" is read as an invoice id.
router.get('/settings', controller.getSettings);
router.put('/settings', validate(updateFinanceSettingsSchema), controller.putSettings);

/* --------------------------------------------------------------- browse */
router.get('/', validate(listInvoicesQuerySchema, 'query'), controller.list);

/*
 * What could be billed. A POST because the question carries a body and prices
 * every candidate on the way through; nothing is created or stored.
 */
router.post('/preview', validate(previewInvoiceSchema), controller.preview);

/*
 * The instant list, then the prices. The console lists candidates with no
 * paid lookups and prices only the jobs that are ticked. POSTs for the same
 * reason as /preview: a body, and nothing created.
 */
router.post('/candidates', validate(invoiceCandidatesSchema), controller.candidates);
router.post('/price-jobs', validate(priceJobsSchema), controller.priceJobs);

/** Ended driver shifts of a customer that no invoice has yet. Before /:id. */
router.get(
  '/shift-candidates',
  validate(shiftCandidatesQuerySchema, 'query'),
  controller.shiftCandidates,
);

router.post('/', validate(createInvoiceSchema), controller.create);

router.get('/:id', validate(invoiceIdParamSchema, 'params'), controller.get);

router.get('/:id/invoice.pdf', validate(invoiceIdParamSchema, 'params'), controller.print);

router.patch(
  '/:id',
  validate(invoiceIdParamSchema, 'params'),
  validate(updateInvoiceSchema),
  controller.update,
);

router.delete('/:id', validate(invoiceIdParamSchema, 'params'), controller.remove);

/* ------------------------------------------------------------- approval */
// Approval freezes the numbers and puts a name against them.
router.post('/:id/approve', validate(invoiceIdParamSchema, 'params'), controller.approve);
router.post('/:id/unapprove', validate(invoiceIdParamSchema, 'params'), controller.unapprove);

/* ---------------------------------------------------------------- email */
// The service refuses anything not yet approved.
router.post(
  '/:id/send',
  validate(invoiceIdParamSchema, 'params'),
  validate(sendInvoiceSchema),
  controller.send,
);

/* ---------------------------------------------------------------- lines */
router.post(
  '/:id/lines',
  validate(invoiceIdParamSchema, 'params'),
  validate(addLinesSchema),
  controller.addLines,
);
router.delete('/:id/lines/:lineId', validate(invoiceLineParamSchema, 'params'), controller.removeLine);
router.patch(
  '/:id/lines/:lineId',
  validate(invoiceLineParamSchema, 'params'),
  validate(editLineSchema),
  controller.editLine,
);
router.post(
  '/:id/lines/:lineId/reprice',
  validate(invoiceLineParamSchema, 'params'),
  controller.repriceLine,
);

/*
 * A quoted job: charge one row from the rate card or from the quote.
 */
router.post(
  '/:id/lines/:lineId/price-source',
  validate(invoiceLineParamSchema, 'params'),
  validate(linePriceSourceSchema),
  controller.setPriceSource,
);
// Which saved version of the job's quote prices the line, or null for the
// rate card alone.
router.post(
  '/:id/lines/:lineId/quote',
  validate(invoiceLineParamSchema, 'params'),
  validate(lineQuoteSchema),
  controller.setLineQuote,
);
// The job's price history.
router.get(
  '/:id/lines/:lineId/price-log',
  validate(invoiceLineParamSchema, 'params'),
  controller.linePriceLog,
);
// Services that may be added to the job: price and where it came from
// (customer card, Generic card or standard). Read-only.
router.get(
  '/:id/lines/:lineId/service-options',
  validate(invoiceLineParamSchema, 'params'),
  controller.lineServiceOptions,
);

/*
 * Reprice every job on the invoice from the rate card alone, as if none had a
 * quote. A job the card cannot price is skipped, left as it was, and reported.
 * No `/:id/:x` route exists, so nothing above can swallow this path.
 */
router.post('/:id/use-card-price', validate(invoiceIdParamSchema, 'params'), controller.useCardPrices);

/* ------------------------------------------------------- driver shifts */
router.post(
  '/:id/shift-lines',
  validate(invoiceIdParamSchema, 'params'),
  validate(addShiftLinesSchema),
  controller.addShifts,
);
router.patch(
  '/:id/shift-lines/:lineId',
  validate(invoiceLineParamSchema, 'params'),
  validate(editShiftLineSchema),
  controller.editShift,
);
router.delete(
  '/:id/shift-lines/:lineId',
  validate(invoiceLineParamSchema, 'params'),
  controller.removeShift,
);

export default router;
