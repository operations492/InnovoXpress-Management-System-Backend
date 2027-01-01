import type {
  AddShiftLinesInput,
  EditShiftLineInput,
  ShiftCandidatesQuery,
} from '../../schemas/invoice.schema.js';
import { endOfBusinessDay, startOfBusinessDay } from '../../utils/businessTime.js';
import { AppError } from '../../utils/httpError.js';
import { secondsBetween, shiftAmount, withTax } from '../../utils/shiftMoney.js';
import { billed, place, toBackground } from './invoices.shifts.dto.js';
import * as repo from './invoices.shifts.repository.js';
import { getInvoice, mustBeEditable, mustBeOpen } from './invoices.service.js';

/*
 * Billing driver shifts: (end - start - break) × the hourly rate, plus the invoice's tax.
 * The time is exact to the second and never rounded; only the amount is, to the cent.
 */

export async function listShiftsToBill({ clientId, from, to }: ShiftCandidatesQuery) {
  const [client, shifts] = await Promise.all([
    repo.findBilling(clientId),
    repo.findShiftsToBill(
      clientId,
      from ? startOfBusinessDay(from) : undefined,
      to ? endOfBusinessDay(to) : undefined,
    ),
  ]);
  if (!client) throw AppError.notFound('Customer not found');
  const hourlyRate = client.shiftHourlyRate === null ? null : Number(client.shiftHourlyRate);
  return {
    billByHours: client.billByHours,
    hourlyRate,
    data: shifts.map((s) => {
      const workedSeconds = secondsBetween(s.startedAt!, s.endedAt!);
      const billedSeconds = workedSeconds - s.breakSeconds;
      return {
        id: s.id,
        driver: s.driver,
        ...toBackground(s),
        startedAt: s.startedAt!,
        endedAt: s.endedAt!,
        startPoint: place(s.startLat, s.startLng),
        endPoint: place(s.endLat, s.endLng),
        workedSeconds,
        breakSeconds: s.breakSeconds,
        billedSeconds,
        amount: shiftAmount(billedSeconds, hourlyRate),
      };
    }),
  };
}

const deleted = () => AppError.notFound('That invoice was deleted meanwhile');

export async function addShifts(id: string, input: AddShiftLinesInput, actorId: string) {
  const wanted = [...new Set(input.shiftIds)];
  const actor = await repo.findActor(actorId);
  try {
    await repo.addShiftLines(id, wanted, (invoice, shifts) => {
      if (!invoice) throw deleted();
      mustBeOpen(invoice);
      if (shifts.length !== wanted.length) throw AppError.notFound('One of those shifts no longer exists');
      for (const s of shifts) {
        if (s.clientId !== invoice.clientId) {
          throw AppError.badRequest('One of those shifts belongs to another customer');
        }
        if (s.onInvoice) throw AppError.conflict(`A shift of ${s.driverName} is already on an invoice.`);
        if (s.status !== 'ENDED') {
          throw AppError.conflict(`A shift of ${s.driverName} has not ended, so it cannot be billed.`);
        }
      }
      const taxPct = Number(invoice.taxPct);
      const lines = shifts.map((s) => {
        const workedSeconds = secondsBetween(s.startedAt!, s.endedAt!);
        const billedSeconds = workedSeconds - s.breakSeconds;
        const amount = shiftAmount(billedSeconds, s.hourlyRate === null ? null : Number(s.hourlyRate));
        return {
          shiftId: s.id,
          driverName: s.driverName,
          startedAt: s.startedAt!,
          endedAt: s.endedAt!,
          startLat: s.startLat,
          startLng: s.startLng,
          endLat: s.endLat,
          endLng: s.endLng,
          workedSeconds,
          breakSeconds: s.breakSeconds,
          billedSeconds,
          hourlyRate: s.hourlyRate,
          amount,
          taxPct,
          ...withTax(amount, taxPct),
        };
      });
      return {
        lines,
        events: lines.map((l) => ({
          ...actor,
          shiftId: l.shiftId,
          kind: 'BILLED',
          after: billed(invoice.number, l),
        })),
      };
    });
  } catch (err) {
    if (repo.isBilledTwice(err)) throw AppError.conflict('One of those shifts is already on an invoice.');
    throw err;
  }
  return getInvoice(id);
}

export async function editShift(id: string, lineId: string, input: EditShiftLineInput, actorId: string) {
  const actor = await repo.findActor(actorId);
  await repo.changeShiftLine(id, lineId, (invoice, line) => {
    if (!invoice) throw deleted();
    mustBeEditable(invoice);
    if (!line) throw AppError.notFound('That shift is not on this invoice');
    const oldRate = line.hourlyRate === null ? null : Number(line.hourlyRate);
    const billedSeconds = input.billedSeconds ?? line.billedSeconds;
    const hourlyRate = input.hourlyRate ?? oldRate;
    if (billedSeconds === line.billedSeconds && hourlyRate === oldRate) {
      throw AppError.badRequest('Nothing was changed');
    }
    // Filling in a rate nobody had set yet explains itself; any other change does not.
    const onlyFillsRate = oldRate === null && billedSeconds === line.billedSeconds;
    if (!input.reason && !onlyFillsRate) throw AppError.badRequest('Say why the hours or the rate change');
    const amount = shiftAmount(billedSeconds, hourlyRate);
    return {
      line: {
        billedSeconds,
        hourlyRate,
        amount,
        ...withTax(amount, Number(line.taxPct)),
        updatedAt: actor.at,
        ...(onlyFillsRate
          ? {}
          : { editedAt: actor.at, editedByName: actor.actorName, editReason: input.reason }),
      },
      event: {
        ...actor,
        shiftId: line.shiftId,
        kind: 'BILL_CHANGED',
        reason: input.reason ?? null,
        before: billed(invoice.number, line),
        after: billed(invoice.number, { billedSeconds, hourlyRate, amount }),
      },
    };
  });
  return getInvoice(id);
}

export async function removeShift(id: string, lineId: string, actorId: string) {
  const actor = await repo.findActor(actorId);
  await repo.changeShiftLine(id, lineId, (invoice, line) => {
    if (!invoice) throw deleted();
    mustBeOpen(invoice);
    if (!line) throw AppError.notFound('That shift is not on this invoice');
    return {
      line: null,
      event: {
        ...actor,
        shiftId: line.shiftId,
        kind: 'UNBILLED',
        before: billed(invoice.number, line),
      },
    };
  });
  return getInvoice(id);
}
