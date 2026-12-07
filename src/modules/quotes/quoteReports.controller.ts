import { getValidatedQuery } from '../../middleware/validate.js';
import type {
  QuoteChangesQuery,
  QuoteGapsQuery,
  QuoteVsInvoiceQuery,
  SavedQuotesQuery,
} from '../../schemas/quoteReports.schema.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as service from './quoteReports.service.js';

/* Quote reports — handlers only: read the validated query, call the service, send the result. */

export const saved = asyncHandler(async (req, res) => {
  res.status(200).json(await service.saved(getValidatedQuery<SavedQuotesQuery>(req)));
});

export const changes = asyncHandler(async (req, res) => {
  res.status(200).json(await service.changes(getValidatedQuery<QuoteChangesQuery>(req)));
});

export const gaps = asyncHandler(async (req, res) => {
  res.status(200).json(await service.gaps(getValidatedQuery<QuoteGapsQuery>(req)));
});

export const vsInvoice = asyncHandler(async (req, res) => {
  res.status(200).json(await service.vsInvoice(getValidatedQuery<QuoteVsInvoiceQuery>(req)));
});
