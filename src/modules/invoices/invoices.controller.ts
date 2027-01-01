import { asyncHandler } from '../../utils/asyncHandler.js';
import { getValidatedQuery } from '../../middleware/validate.js';
import { AppError } from '../../utils/httpError.js';
import type { ListInvoicesQuery, ShiftCandidatesQuery } from '../../schemas/invoice.schema.js';
import * as service from './invoices.service.js';
import * as shifts from './invoices.shifts.service.js';
import * as pdf from './invoices.pdf.js';
import { sendInvoice } from './invoices.send.js';

/**
 * Who is doing this.
 *
 * `authenticate` guarantees it, but the type does not, and an invoice stamped
 * `createdBy: undefined` would be worse than a 401 — it would be a record with
 * nobody's name on it.
 */
function actor(req: { user?: { id: string } }): string {
  const id = req.user?.id;
  if (!id) throw AppError.unauthorized();
  return id;
}

/** The same, with the email the price log records beside the id. */
function actorWithEmail(req: { user?: { id: string; email: string } }) {
  const user = req.user;
  if (!user?.id) throw AppError.unauthorized();
  return { id: user.id, email: user.email };
}

export const list = asyncHandler(async (req, res) => {
  res.status(200).json(await service.listInvoices(getValidatedQuery<ListInvoicesQuery>(req)));
});

export const get = asyncHandler(async (req, res) => {
  res.status(200).json(await service.getInvoice(req.params.id as string));
});

export const candidates = asyncHandler(async (req, res) => {
  res.status(200).json(await service.listInvoiceCandidates(req.body));
});

export const priceJobs = asyncHandler(async (req, res) => {
  res.status(200).json(await service.priceJobs(req.body));
});

export const preview = asyncHandler(async (req, res) => {
  res.status(200).json(await service.previewInvoice(req.body));
});

export const create = asyncHandler(async (req, res) => {
  res.status(201).json(await service.createInvoice(req.body, actor(req)));
});

export const update = asyncHandler(async (req, res) => {
  res.status(200).json(await service.updateInvoice(req.params.id as string, req.body));
});

export const remove = asyncHandler(async (req, res) => {
  await service.deleteInvoice(req.params.id as string, actor(req));
  res.status(204).end();
});

export const approve = asyncHandler(async (req, res) => {
  res.status(200).json(await service.approveInvoice(req.params.id as string, actor(req)));
});

export const unapprove = asyncHandler(async (req, res) => {
  res.status(200).json(await service.unapproveInvoice(req.params.id as string));
});

/* ---------------------------------------------------------------- lines */

// Every line mutation returns the whole invoice: one edit moves the line's
// own totals, the levy, the tax and five figures in the header, so handing
// back anything smaller just makes the client reassemble it.
export const addLines = asyncHandler(async (req, res) => {
  res.status(200).json(await service.addLines(req.params.id as string, req.body));
});

export const removeLine = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(await service.removeLine(req.params.id as string, req.params.lineId as string));
});

export const editLine = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(await service.editLine(req.params.id as string, req.params.lineId as string, req.body));
});

export const repriceLine = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(
      await service.repriceLine(
        req.params.id as string,
        req.params.lineId as string,
        actorWithEmail(req),
      ),
    );
});

/** Charge one row of a quoted job from the rate card or the quote (admin). */
export const setPriceSource = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(
      await service.setLinePriceSource(
        req.params.id as string,
        req.params.lineId as string,
        req.body,
        actorWithEmail(req),
      ),
    );
});

/** Price the line from one saved quote version, or the rate card alone (admin). */
export const setLineQuote = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(
      await service.setLineQuote(
        req.params.id as string,
        req.params.lineId as string,
        req.body,
        actorWithEmail(req),
      ),
    );
});

/** Reprice every job from the rate card alone; reports what it skipped (admin). */
export const useCardPrices = asyncHandler(async (req, res) => {
  res.status(200).json(await service.useCardPrices(req.params.id as string, actorWithEmail(req)));
});

/** The job's price history: quotes saved for it and every switch. */
export const linePriceLog = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(await service.getLinePriceLog(req.params.id as string, req.params.lineId as string));
});

/**
 * The additional services the job's line could add, priced from the
 * customer's card, else the Generic card, else the standard rate.
 */
export const lineServiceOptions = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(
      await service.listLineServiceOptions(req.params.id as string, req.params.lineId as string),
    );
});

/* ---------------------------------------------------------------- email */

export const send = asyncHandler(async (req, res) => {
  res.status(200).json(await sendInvoice(req.params.id as string, req.body, actor(req)));
});

/* ------------------------------------------------------------- settings */

export const getSettings = asyncHandler(async (_req, res) => {
  res.status(200).json(await service.getFinanceSettings());
});

export const putSettings = asyncHandler(async (req, res) => {
  res.status(200).json(await service.updateFinanceSettings(req.body));
});

/* ------------------------------------------------------------------ pdf */

export const print = asyncHandler(async (req, res) => {
  const doc = await pdf.invoicePdf(req.params.id as string);
  res
    .status(200)
    .set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${doc.filename}"`,
      'Content-Length': String(doc.body.length),
      // Rebuilt per request, so a reprint always shows the latest edit.
      'Cache-Control': 'no-store',
    })
    .send(doc.body);
});

/* Driver shifts billed by the hour. */

export const shiftCandidates = asyncHandler(async (req, res) => {
  res.status(200).json(await shifts.listShiftsToBill(getValidatedQuery<ShiftCandidatesQuery>(req)));
});

export const addShifts = asyncHandler(async (req, res) => {
  res.status(200).json(await shifts.addShifts(req.params.id as string, req.body, actor(req)));
});

export const editShift = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(
      await shifts.editShift(req.params.id as string, req.params.lineId as string, req.body, actor(req)),
    );
});

export const removeShift = asyncHandler(async (req, res) => {
  res
    .status(200)
    .json(await shifts.removeShift(req.params.id as string, req.params.lineId as string, actor(req)));
});
