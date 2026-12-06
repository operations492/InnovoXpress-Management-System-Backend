import type { Prisma } from '@prisma/client';
import { AppError } from '../../utils/httpError.js';
import type {
  AddLinesInput,
  BillToOverrideInput,
  CreateInvoiceInput,
  EditLineInput,
  InvoiceCandidatesInput,
  ListInvoicesQuery,
  PreviewInvoiceInput,
  PriceJobsInput,
  UpdateFinanceSettingsInput,
  UpdateInvoiceInput,
} from '../../schemas/invoice.schema.js';
import * as repo from './invoices.repository.js';
import {
  addDays,
  businessToday,
  dayOf,
  dayValue,
  isDayValue,
  rangeEnd,
  rangeStart,
} from '../../utils/businessTime.js';
import { priceMany, waitsOf, type PricedJob, type PricedLine } from './pricing.service.js';

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (d: Prisma.Decimal | number | null) => (d === null ? null : Number(d));

/* ---------------------------------------------------------------- DTOs */

/**
 * The billed wait is both stops together: pickup wait plus delivery wait. A
 * stop with no recorded wait adds nothing; with neither recorded there is no
 * figure at all.
 */
function combinedWait(pickup: number | null | undefined, delivery: number | null | undefined) {
  return pickup == null && delivery == null ? null : (pickup ?? 0) + (delivery ?? 0);
}

/**
 * The three wait figures every line and priced job carries. The rate card's
 * free minutes come off the combined wait once, not once per stop; with no
 * card to say how many are free, what is charged is unknown, not zero.
 */
function waitFields(waitMinutes: number | null, freeWaitMinutes: number | null) {
  return {
    /** Pickup and delivery waits combined. */
    waitMinutes,
    /** Free minutes from the rate card that priced it; null when no card did. */
    freeWaitMinutes,
    chargedWaitMinutes:
      waitMinutes === null || freeWaitMinutes === null
        ? null
        : Math.max(0, waitMinutes - freeWaitMinutes),
  };
}

function toLineDto(row: repo.InvoiceLineRow, w?: repo.WaitWindow) {
  const c = row.consignment;
  const waits = waitsOf(w, c);
  return {
    id: row.id,
    consignment: {
      id: c.id,
      orderNo: c.orderNo,
      clientReference: c.clientReference,
      status: c.status,
      deliveredAt: c.deliveredAt,
      pickedUpAt: c.pickedUpAt,
      date: c.createdAt,
      sender: {
        name: c.senderName,
        line1: c.senderLine1,
        city: c.senderCity,
        province: c.senderProvince,
        postcode: c.senderPostcode,
      },
      receiver: {
        name: c.receiverName,
        line1: c.receiverLine1,
        city: c.receiverCity,
        province: c.receiverProvince,
        postcode: c.receiverPostcode,
      },
      qty: c.items.reduce((s, i) => s + i.qty, 0),
      weightLb: round2(c.items.reduce((s, i) => s + Number(i.weightLb ?? 0), 0)),
      items: c.items.map((i) => ({
        qty: i.qty,
        description: i.description,
        weightLb: num(i.weightLb),
      })),
    },
    rateCardId: row.rateCardId,
    levyPct: Number(row.levyPct),
    distanceKm: num(row.distanceKm),
    // Stored when the line was priced, so they match the waiting charge on it.
    ...waitFields(row.waitMinutes, row.freeWaitMinutes),
    /** Each stop's wait, live: the two parts the combined figure is made of. */
    pickupWaitMinutes: waits.pickup,
    deliveryWaitMinutes: waits.delivery,
    baseAmount: Number(row.baseAmount),
    serviceAmount: Number(row.serviceAmount),
    levyAmount: Number(row.levyAmount),
    taxAmount: Number(row.taxAmount),
    grandTotal: Number(row.grandTotal),
    ratingNotes: row.ratingNotes,
    edited: row.edited,
    priceLines: row.priceLines.map((p) => ({
      id: p.id,
      kind: p.kind,
      key: p.key,
      label: p.label,
      detail: p.detail,
      amount: Number(p.amount),
      sortOrder: p.sortOrder,
      editable: p.editable,
    })),
  };
}

/**
 * Who the invoice is addressed to: the override typed on this invoice when
 * there is one, otherwise the customer's saved details. Cc stays the
 * customer's either way; the override's email (if any) replaces only the To.
 */
function billToOf(row: repo.InvoiceListRow) {
  const c = row.client;
  if (row.billToName) {
    return {
      name: row.billToName,
      email: row.billToEmail ?? c.email,
      ccEmails: c.ccEmails,
      line1: row.billToLine1,
      line2: row.billToLine2,
      cityLine: [row.billToCity, row.billToPostcode, row.billToProvince].filter(Boolean).join(', '),
    };
  }
  return {
    name: c.name,
    email: c.email,
    ccEmails: c.ccEmails,
    line1: c.line1,
    line2: null as string | null,
    cityLine: [c.city, c.postcode, c.province].filter(Boolean).join(', '),
  };
}

function billToColumns(b: BillToOverrideInput | null) {
  return {
    billToName: b?.name ?? null,
    billToLine1: b?.line1 ?? null,
    billToLine2: b?.line2 ?? null,
    billToCity: b?.city ?? null,
    billToProvince: b?.province ?? null,
    billToPostcode: b?.postcode ?? null,
    billToEmail: b?.email ?? null,
  };
}

function toInvoiceDto(
  row: repo.InvoiceListRow | repo.InvoiceDetailRow,
  waits?: Map<string, repo.WaitWindow>,
) {
  const detail = 'lines' in row ? row.lines : null;
  return {
    id: row.id,
    number: row.number,
    client: { id: row.client.id, name: row.client.name, code: row.client.code },
    billTo: billToOf(row),
    /** What was typed for this invoice only, or null when the customer's details print. */
    billToOverride: row.billToName
      ? {
          name: row.billToName,
          line1: row.billToLine1,
          line2: row.billToLine2,
          city: row.billToCity,
          province: row.billToProvince,
          postcode: row.billToPostcode,
          email: row.billToEmail,
        }
      : null,
    invoiceDate: row.invoiceDate,
    dueDate: row.dueDate,
    status: row.status,
    currency: row.currency,
    taxPct: Number(row.taxPct),
    baseTotal: Number(row.baseTotal),
    serviceTotal: Number(row.serviceTotal),
    levyTotal: Number(row.levyTotal),
    taxTotal: Number(row.taxTotal),
    grandTotal: Number(row.grandTotal),
    notes: row.notes,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt,
    consignmentCount: row._count.lines,
    /**
     * One printed line per distinct levy percentage, which is how the sample
     * invoices read: jobs priced on cards with different levies cannot be
     * collapsed into a single "Levy" figure without losing the rate.
     */
    ...(detail
      ? {
          lines: detail.map((l) => toLineDto(l, waits?.get(l.consignment.id))),
          sends:
            'sends' in row
              ? row.sends.map((s) => ({
                  id: s.id,
                  to: s.toEmails,
                  cc: s.ccEmails,
                  sentAt: s.sentAt,
                  sentBy: s.sentBy.email,
                }))
              : [],
          levyBreakdown: levyByRate(detail),
          totalQty: detail.reduce(
            (s, l) => s + l.consignment.items.reduce((q, i) => q + i.qty, 0),
            0,
          ),
          totalWeightLb: round2(
            detail.reduce(
              (s, l) => s + l.consignment.items.reduce((w, i) => w + Number(i.weightLb ?? 0), 0),
              0,
            ),
          ),
        }
      : {}),
  };
}

function levyByRate(lines: repo.InvoiceDetailRow['lines']) {
  const by = new Map<number, number>();
  for (const l of lines) {
    const pct = Number(l.levyPct);
    const amount = Number(l.levyAmount);
    if (pct <= 0 || amount === 0) continue;
    by.set(pct, round2((by.get(pct) ?? 0) + amount));
  }
  return [...by.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pct, amount]) => ({ pct, amount, label: `Levy ${pct}%` }));
}

/* ------------------------------------------------------------ guards */

/** One invoice as the detail screen shows it, with each job's waits at both stops. */
async function detailDto(id: string) {
  const row = await invoiceOr404(id);
  const waits = await repo.findWaitWindows(row.lines.map((l) => l.consignment.id));
  return toInvoiceDto(row, waits);
}

async function invoiceOr404(id: string) {
  const row = await repo.findInvoiceById(id);
  if (!row) throw AppError.notFound('Invoice not found');
  return row;
}

/**
 * OPEN and CLOSED differ in exactly one way: whether jobs may join or leave.
 * APPROVED freezes everything, and is the only state with a person's name
 * against it — which is the whole reason it cannot be edited through.
 */
function mustBeOpen(row: { status: string; number: string }) {
  if (row.status !== 'OPEN') {
    throw AppError.conflict(
      row.status === 'APPROVED'
        ? `Invoice ${row.number} is approved and locked. Un-approve it first.`
        : `Invoice ${row.number} is closed. Re-open it to change which jobs are on it.`,
    );
  }
}

function mustBeEditable(row: { status: string; number: string }) {
  if (row.status === 'APPROVED') {
    throw AppError.conflict(
      `Invoice ${row.number} is approved and locked. Un-approve it first.`,
    );
  }
}

/* ---------------------------------------------------------- settings */

export async function getFinanceSettings() {
  const s = await repo.getSettings();
  return {
    taxPct: Number(s.taxPct),
    invoicePrefix: s.invoicePrefix,
    invoiceNextNumber: s.invoiceNextNumber,
  };
}

export async function updateFinanceSettings(input: UpdateFinanceSettingsInput) {
  await repo.updateSettings(input);
  return getFinanceSettings();
}

/* ---------------------------------------------------- list, then price */

/** How many candidates one list returns; past it the screen says "narrow the dates". */
const CANDIDATE_LIMIT = 500;

/**
 * What could go on an invoice for this customer, LISTED and not priced.
 *
 * Pricing costs a paid routing lookup per job, so the list no longer prices
 * anything: it is one query and comes back at once. The operator ticks jobs and
 * only those are priced (`priceJobs`). Every eligible job is listed — none is
 * hidden for being hard to price; that is found out when it is ticked.
 */
export async function listInvoiceCandidates(input: InvoiceCandidatesInput) {
  const client = await repo.findClientById(input.clientId);
  if (!client) throw AppError.badRequest('That customer does not exist');

  // Bare days are whole business days; an explicit moment ("last 24 hours") is exact.
  const from = rangeStart(input.from);
  const to = rangeEnd(input.to);
  if (from > to) throw AppError.badRequest('The start date must not be after the end date.');

  const rows = await repo.findInvoiceableConsignments({
    clientId: input.clientId,
    from,
    to,
    take: CANDIDATE_LIMIT + 1,
  });
  const shown = rows.slice(0, CANDIDATE_LIMIT);
  const waits = await repo.findWaitWindows(shown.map((j) => j.id));

  return {
    client: { id: client.id, name: client.name, code: client.code, taxExempt: client.taxExempt },
    jobs: shown.map((j) => {
      const s = summaryOf(j, waits.get(j.id));
      return {
        consignmentId: j.id,
        orderNo: j.orderNo,
        ...s,
        // Not priced yet, so no card has said how many minutes are free.
        ...waitFields(combinedWait(s.pickupWaitMinutes, s.deliveryWaitMinutes), null),
      };
    }),
    /** More than `limit` jobs matched; the oldest `limit` are listed. */
    truncated: rows.length > CANDIDATE_LIMIT,
    limit: CANDIDATE_LIMIT,
  };
}

/**
 * Price just these jobs — the ones an operator ticked — exactly as they would
 * go on the invoice. Nothing is stored.
 *
 * With `invoiceId` the jobs are priced for that existing invoice, at the tax
 * rate it was raised with; otherwise for a new one, at today's rate.
 * Ids that are no longer invoiceable (billed meanwhile, another customer's,
 * not delivered) are returned in `unavailable` rather than dropped silently.
 */
export async function priceJobs(input: PriceJobsInput) {
  let taxPct: number;
  if (input.invoiceId) {
    const inv = await invoiceOr404(input.invoiceId);
    if (inv.client.id !== input.clientId) {
      throw AppError.badRequest('That invoice belongs to another customer');
    }
    taxPct = Number(inv.taxPct);
  } else {
    const client = await repo.findClientById(input.clientId);
    if (!client) throw AppError.badRequest('That customer does not exist');
    const settings = await repo.getSettings();
    taxPct = client.taxExempt ? 0 : Number(settings.taxPct);
  }

  const wanted = unique(input.consignmentIds);
  const rows = await repo.findInvoiceableConsignments({ clientId: input.clientId, ids: wanted });
  const found = new Set(rows.map((r) => r.id));
  const [priced, waits] = await Promise.all([
    priceMany(rows, { taxPct }),
    repo.findWaitWindows(rows.map((r) => r.id)),
  ]);

  return {
    taxPct,
    jobs: priced.map((p, i) => pricedJobDto(p, rows[i]!, waits.get(rows[i]!.id))),
    unavailable: wanted.filter((id) => !found.has(id)),
  };
}

const unique = (ids: string[]) => [...new Set(ids)];

/**
 * Refuse, naming them, when any asked-for job is no longer invoiceable. Before,
 * such jobs were dropped and the rest went on quietly — an invoice short of
 * jobs the operator ticked, with nothing said.
 */
async function refuseUnavailable(wanted: string[], jobs: { id: string }[]) {
  if (jobs.length === wanted.length) return;
  const have = new Set(jobs.map((j) => j.id));
  const gone = wanted.filter((id) => !have.has(id));
  const names = await repo.findOrderNumbers(gone);
  const which = names.length > 0 ? names.join(', ') : `${gone.length} job(s)`;
  throw AppError.conflict(
    `${which} can no longer be invoiced: already on an invoice, not delivered, or another customer's. Refresh the list and try again.`,
  );
}

/** Refuse, naming them, when any ticked job came back unpriceable. Nothing goes on. */
function refuseUnpriced(priced: PricedJob[]) {
  const bad = priced.filter((p) => !p.ok);
  if (bad.length === 0) return;
  throw AppError.badRequest(
    `Could not price ${bad.map((p) => `${p.orderNo} (${p.problem ?? 'unknown reason'})`).join('; ')}. Untick ${bad.length === 1 ? 'it' : 'them'} or fix and try again.`,
  );
}

/**
 * Two operators putting the same job on two invoices at once: the database's
 * unique rule stops the second, which used to surface as "Duplicate value for
 * consignmentId". Say what happened instead.
 */
function explainRace(err: unknown): unknown {
  if ((err as { code?: string } | null)?.code === 'P2002') {
    return AppError.conflict(
      'One of those jobs was put on another invoice while this was being priced. Refresh the list and try again.',
    );
  }
  return err;
}

/* ----------------------------------------------------------- preview */

/**
 * What could go on an invoice for this customer, priced but not committed.
 *
 * Jobs that cannot be priced are returned too, with the reason, rather than
 * being filtered out. A job silently missing from a billing run is how revenue
 * goes astray; a job listed with "no delivery postcode" gets fixed. (No rate
 * card is not a failure: such a job comes back OK at $0, to be priced by hand.)
 */
export async function previewInvoice(input: PreviewInvoiceInput) {
  const client = await repo.findClientById(input.clientId);
  if (!client) throw AppError.badRequest('That customer does not exist');

  const settings = await repo.getSettings();
  const taxPct = client.taxExempt ? 0 : Number(settings.taxPct);

  // Whole business days, both ends inclusive, in BUSINESS_TIME_ZONE: an
  // operator picking "the 1st to the 7th" means everything delivered from
  // 00:00 on the 1st to the last moment of the 7th, Toronto time, not UTC.
  // The picker sends plain days, which arrive here as midnight UTC; an
  // explicit moment ("last 24 hours") is honoured exactly.
  const jobs = await repo.findInvoiceableConsignments({
    clientId: input.clientId,
    from: rangeStart(input.from),
    to: rangeEnd(input.to),
  });
  const [priced, waits] = await Promise.all([
    priceMany(jobs, { taxPct }),
    repo.findWaitWindows(jobs.map((j) => j.id)),
  ]);

  return {
    client: { id: client.id, name: client.name, code: client.code, taxExempt: client.taxExempt },
    taxPct,
    jobs: priced.map((p, i) => pricedJobDto(p, jobs[i]!, waits.get(jobs[i]!.id))),
    totals: totalsOf(priced.filter((p) => p.ok)),
  };
}

/** A priced job as the console shows it: the price, the order, and its waits. */
function pricedJobDto(p: PricedJob, job: repo.InvoiceableRow, w?: repo.WaitWindow) {
  return {
    ...p,
    ...summaryOf(job, w),
    // Last, so the combined minutes and free minutes are the ones it was priced on.
    ...waitFields(p.waitMinutes, p.freeWaitMinutes),
  };
}

function summaryOf(job: repo.InvoiceableRow, w?: repo.WaitWindow) {
  const waits = waitsOf(w, job);
  return {
    /** Each stop's wait; the billed wait is the two combined. */
    pickupWaitMinutes: waits.pickup,
    deliveryWaitMinutes: waits.delivery,
    clientReference: job.clientReference,
    deliveredAt: job.deliveredAt,
    senderName: job.senderName,
    receiverName: job.receiverName,
    receiverCity: job.receiverCity,
    qty: job.items.reduce((s, i) => s + i.qty, 0),
    weightLb: round2(job.items.reduce((s, i) => s + Number(i.weightLb ?? 0), 0)),
  };
}

function totalsOf(priced: PricedJob[]) {
  const sum = (pick: (p: PricedJob) => number) => round2(priced.reduce((s, p) => s + pick(p), 0));
  return {
    count: priced.length,
    baseTotal: sum((p) => p.baseAmount),
    serviceTotal: sum((p) => p.serviceAmount),
    levyTotal: sum((p) => p.levyAmount),
    taxTotal: sum((p) => p.taxAmount),
    grandTotal: sum((p) => p.grandTotal),
  };
}

/* ------------------------------------------------------------ create */

export async function createInvoice(input: CreateInvoiceInput, actorId: string) {
  const client = await repo.findClientById(input.clientId);
  if (!client) throw AppError.badRequest('That customer does not exist');

  /*
   * An empty invoice is a legitimate thing to raise: the customer is being
   * billed this cycle and the work is still going out of the door, so the
   * header exists first and jobs join it later.
   *
   * Asking for *specific* jobs and getting none is still an error, though —
   * that means every id was wrong, already billed, or not delivered, and
   * silently handing back an empty invoice would look like it had worked.
   */
  const wanted = unique(input.consignmentIds);

  const jobs =
    wanted.length === 0
      ? []
      : await repo.findInvoiceableConsignments({ clientId: input.clientId, ids: wanted });
  // Every ticked job goes on, or none does and the operator is told which.
  await refuseUnavailable(wanted, jobs);

  const settings = await repo.getSettings();
  const taxPct = client.taxExempt ? 0 : Number(settings.taxPct);
  const priced = jobs.length === 0 ? [] : await priceMany(jobs, { taxPct });
  refuseUnpriced(priced);

  // Both are calendar days (midnight UTC), so they print the same day on any
  // machine; "today" is the business's today, not the server's.
  const invoiceDate = input.invoiceDate ?? businessToday();
  const dueDate = dayValue(addDays(dayOf(invoiceDate), client.paymentTermsDays));

  // The number is taken outside the insert on purpose; see the repository.
  const number = await repo.nextInvoiceNumber();

  // Header, lines and totals in one transaction: a clash on any job leaves
  // no empty invoice behind.
  let created: { id: string };
  try {
    created = await repo.createInvoiceWithLines(
      {
        number,
        clientId: client.id,
        invoiceDate,
        dueDate,
        status: 'OPEN',
        taxPct,
        createdById: actorId,
        ...(input.notes ? { notes: input.notes } : {}),
      },
      (invoiceId) => priced.map((p) => lineCreate(invoiceId, p)),
    );
  } catch (err) {
    throw explainRace(err);
  }

  return detailDto(created.id);
}

function lineCreate(invoiceId: string, p: PricedJob): Prisma.InvoiceLineUncheckedCreateInput {
  return {
    invoiceId,
    consignmentId: p.consignmentId,
    rateCardId: p.rateCardId,
    levyPct: p.levyPct,
    distanceKm: p.distanceKm,
    waitMinutes: p.waitMinutes,
    freeWaitMinutes: p.freeWaitMinutes,
    baseAmount: p.baseAmount,
    serviceAmount: p.serviceAmount,
    levyAmount: p.levyAmount,
    taxAmount: p.taxAmount,
    grandTotal: p.grandTotal,
    // Warnings travel with the line. "The routing engine was unreachable, so
    // distance was not charged" used to be shown once and thrown away, leaving
    // an under-billed line with nothing on it to say why.
    ratingNotes: [p.ratingNotes, ...p.warnings.map((w) => `! ${w}`)].filter(Boolean).join('\n'),
    priceLines: { create: p.lines.map(priceLineCreate) },
  };
}

function priceLineCreate(l: PricedLine) {
  return {
    kind: l.kind,
    key: l.key,
    label: l.label,
    detail: l.detail,
    amount: l.amount,
    sortOrder: l.sortOrder,
    editable: l.editable,
  };
}

/* -------------------------------------------------------------- read */

export async function listInvoices(q: ListInvoicesQuery) {
  const where: Prisma.InvoiceWhereInput = {
    ...(q.clientId ? { clientId: q.clientId } : {}),
    ...(q.status ? { status: q.status } : {}),
    // invoiceDate is a calendar day, so "to the 7th" runs up to (not into) the
    // 8th — which also catches older invoices stamped with a time on the 7th.
    ...(q.from || q.to
      ? {
          invoiceDate: {
            ...(q.from ? { gte: q.from } : {}),
            ...(q.to
              ? isDayValue(q.to)
                ? { lt: dayValue(addDays(dayOf(q.to), 1)) }
                : { lte: q.to }
              : {}),
          },
        }
      : {}),
    ...(q.q
      ? {
          OR: [
            { number: { contains: q.q, mode: 'insensitive' } },
            { client: { name: { contains: q.q, mode: 'insensitive' } } },
            { client: { code: { contains: q.q, mode: 'insensitive' } } },
            // A cash sale is found by who it was billed to, not just "Walk-in".
            { billToName: { contains: q.q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  return (await repo.listInvoices(where)).map((r) => toInvoiceDto(r));
}

export async function getInvoice(id: string) {
  return detailDto(id);
}

/* ------------------------------------------------------------ mutate */

export async function updateInvoice(id: string, input: UpdateInvoiceInput) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);
  const { billTo, ...rest } = input;
  await repo.updateInvoice(id, {
    ...rest,
    ...(billTo !== undefined ? billToColumns(billTo) : {}),
  });
  return detailDto(id);
}

export async function addLines(id: string, input: AddLinesInput) {
  const row = await invoiceOr404(id);
  mustBeOpen(row);

  const wanted = unique(input.consignmentIds);
  const jobs = await repo.findInvoiceableConsignments({ clientId: row.client.id, ids: wanted });
  await refuseUnavailable(wanted, jobs);

  const priced = await priceMany(jobs, { taxPct: Number(row.taxPct) });
  refuseUnpriced(priced);

  // Pricing took a while: re-check the invoice under a lock before writing.
  try {
    await repo.addLinesLocked(
      id,
      priced.map((p) => lineCreate(id, p)),
      (status) => {
        if (status === null) throw AppError.notFound('That invoice was deleted meanwhile');
        mustBeOpen({ status, number: row.number });
      },
    );
  } catch (err) {
    throw explainRace(err);
  }
  return detailDto(id);
}

export async function removeLine(id: string, lineId: string) {
  const row = await invoiceOr404(id);
  mustBeOpen(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');

  await repo.deleteLine(lineId);
  await repo.refreshTotals(id);
  return detailDto(id);
}

/**
 * Override one job's carriage amounts, or its manual lines.
 *
 * Everything downstream is recomputed from what is left: change the base and
 * the levy follows, change either and the tax follows. Nothing recalculates
 * the *rate*, because the whole point of an override is that the rate card got
 * it wrong.
 */
export async function editLine(id: string, lineId: string, input: EditLineInput) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');

  const kept = line.priceLines
    .filter((p) => p.kind !== 'LEVY' && p.kind !== 'TAX' && p.kind !== 'MANUAL')
    .map((p) => ({
      kind: p.kind,
      key: p.key,
      label: p.label,
      detail: p.detail,
      amount: Number(p.amount),
      sortOrder: p.sortOrder,
      editable: p.editable,
    }));

  const set = (kind: 'BASE' | 'DISTANCE' | 'WAITING', amount: number | undefined) => {
    if (amount === undefined) return;
    const found = kept.find((p) => p.kind === kind);
    if (found) {
      found.amount = amount;
      // The old detail described arithmetic that no longer produced this
      // number, so it would read as a lie. Say who changed it instead.
      found.detail = 'edited by hand';
    } else {
      kept.push({
        kind,
        key: kind.toLowerCase(),
        label: kind === 'BASE' ? 'Base rate' : kind === 'DISTANCE' ? 'Distance' : 'Waiting',
        detail: 'added by hand',
        amount,
        sortOrder: kept.length,
        editable: true,
      });
    }
  };

  set('BASE', input.baseAmount);
  set('DISTANCE', input.distanceAmount);
  set('WAITING', input.waitingAmount);

  /*
   * Service charges, corrected one by one.
   *
   * Refused rather than ignored when the line is not editable: a charge the
   * system added from the clock must keep agreeing with the rule that produced
   * it, and silently dropping the change would leave the operator believing
   * they had made one.
   */
  for (const s of input.serviceAmounts ?? []) {
    const row = kept.find((p) => p.key === s.key && p.kind === 'SERVICE');
    if (!row) throw AppError.badRequest(`No service charge "${s.key}" on this job`);
    if (!row.editable) {
      throw AppError.badRequest(`"${row.label}" is added by the system and cannot be re-priced`);
    }
    row.amount = s.amount;
    row.detail = 'edited by hand';
  }

  const manual =
    input.manualLines?.map((m, i) => ({
      kind: 'MANUAL' as const,
      key: `manual:${i}`,
      label: m.label,
      detail: 'added by hand',
      amount: m.amount,
      sortOrder: 500 + i,
      editable: true,
    })) ??
    line.priceLines
      .filter((p) => p.kind === 'MANUAL')
      .map((p) => ({
        kind: 'MANUAL' as const,
        key: p.key,
        label: p.label,
        detail: p.detail,
        amount: Number(p.amount),
        sortOrder: p.sortOrder,
        editable: true,
      }));

  const rebuilt = [...kept, ...manual].sort((a, b) => a.sortOrder - b.sortOrder);

  const sumOf = (...kinds: string[]) =>
    round2(rebuilt.filter((p) => kinds.includes(p.kind)).reduce((s, p) => s + p.amount, 0));

  const baseAmount = sumOf('BASE', 'DISTANCE', 'WAITING');
  const serviceAmount = sumOf('SERVICE', 'MANUAL');

  // The levy rides on the carriage only, exactly as the quote engine has it.
  const levyPct = Number(line.levyPct);
  const levyAmount = round2((baseAmount * levyPct) / 100);
  if (levyAmount !== 0) {
    rebuilt.push({
      kind: 'LEVY',
      key: 'levy',
      label: `Levy ${levyPct}%`,
      detail: `${levyPct}% of ${baseAmount.toFixed(2)} base price`,
      amount: levyAmount,
      sortOrder: 900,
      editable: false,
    });
  }

  const taxPct = Number(row.taxPct);
  const subTotal = round2(baseAmount + serviceAmount + levyAmount);
  const taxAmount = taxPct > 0 ? round2((subTotal * taxPct) / 100) : 0;
  if (taxAmount !== 0) {
    rebuilt.push({
      kind: 'TAX',
      key: 'tax',
      label: 'Tax',
      detail: `${taxPct}% of ${subTotal.toFixed(2)} sub total`,
      amount: taxAmount,
      sortOrder: 950,
      editable: false,
    });
  }

  await repo.replaceLinePrices(
    lineId,
    {
      baseAmount,
      serviceAmount,
      levyAmount,
      taxAmount,
      grandTotal: round2(subTotal + taxAmount),
      edited: true,
    },
    rebuilt,
  );
  await repo.refreshTotals(id);
  return detailDto(id);
}

/** Throw away the hand edits on one job and ask the rate card again. */
export async function repriceLine(id: string, lineId: string) {
  const row = await invoiceOr404(id);
  mustBeEditable(row);

  const line = await repo.findLine(id, lineId);
  if (!line) throw AppError.notFound('That job is not on this invoice');

  // Not the pool query: that one filters out anything already invoiced, which
  // is precisely the job being re-priced.
  const job = await repo.findPriceableConsignment(line.consignmentId);
  if (!job) {
    throw AppError.conflict('That job can no longer be priced from a rate card.');
  }

  const [p] = await priceMany([job], { taxPct: Number(row.taxPct) });
  if (!p.ok) throw AppError.conflict(p.problem ?? 'That job could not be re-priced.');
  // Still no card: "re-pricing" would only reset the hand-entered prices to $0.
  // Once the customer has an active card, Reprice prices it from that card.
  if (p.rateCardId === null) {
    throw AppError.conflict(
      `There is still no active rate card for this customer, so ${p.orderNo} is priced by hand. Edit its prices instead.`,
    );
  }

  await repo.replaceLinePrices(
    lineId,
    {
      rateCard: p.rateCardId ? { connect: { id: p.rateCardId } } : { disconnect: true },
      levyPct: p.levyPct,
      distanceKm: p.distanceKm,
      waitMinutes: p.waitMinutes,
      freeWaitMinutes: p.freeWaitMinutes,
      baseAmount: p.baseAmount,
      serviceAmount: p.serviceAmount,
      levyAmount: p.levyAmount,
      taxAmount: p.taxAmount,
      grandTotal: p.grandTotal,
      ratingNotes: p.ratingNotes,
      edited: false,
    },
    p.lines.map(priceLineCreate),
  );
  await repo.refreshTotals(id);
  return detailDto(id);
}

/* ----------------------------------------------------------- approval */

export async function approveInvoice(id: string, actorId: string) {
  const row = await invoiceOr404(id);
  if (row.status === 'APPROVED') {
    throw AppError.conflict(`Invoice ${row.number} is already approved.`);
  }
  if (row.lines.length === 0) {
    throw AppError.conflict('An invoice with no jobs on it cannot be approved.');
  }
  // A job added with no rate card goes on with its carriage at $0 for a person
  // to price. Locking it there would bill the customer nothing for the work
  // itself. The CARRIAGE (base) is checked, not the total: an automatic After
  // Hour Charge can make the total non-zero while the job is still unpriced.
  const unpriced = row.lines.filter((l) => l.rateCardId === null && Number(l.baseAmount) === 0);
  if (unpriced.length > 0) {
    throw AppError.conflict(
      `${unpriced.map((l) => l.consignment.orderNo).join(', ')} ${
        unpriced.length === 1 ? 'has' : 'have'
      } no rate card and no base price yet. Price ${unpriced.length === 1 ? 'it' : 'them'} by hand before approving.`,
    );
  }

  await repo.updateInvoice(id, {
    status: 'APPROVED',
    approvedBy: { connect: { id: actorId } },
    approvedAt: new Date(),
  });
  return detailDto(id);
}

/**
 * Back to CLOSED, with the stamps cleared.
 *
 * Clearing them is the point: an invoice that was approved, changed and
 * re-approved must show the second approval, not the first. Leaving the
 * original name attached would put someone's signature on numbers they never
 * saw.
 */
export async function unapproveInvoice(id: string) {
  const row = await invoiceOr404(id);
  if (row.status !== 'APPROVED') {
    throw AppError.conflict(`Invoice ${row.number} is not approved.`);
  }

  await repo.updateInvoice(id, {
    status: 'CLOSED',
    approvedBy: { disconnect: true },
    approvedAt: null,
  });
  return detailDto(id);
}

export async function deleteInvoice(id: string) {
  const row = await invoiceOr404(id);
  if (row.status === 'APPROVED') {
    throw AppError.conflict(
      `Invoice ${row.number} is approved and locked and cannot be deleted. Un-approve it first.`,
    );
  }
  await repo.deleteInvoice(id);
}
