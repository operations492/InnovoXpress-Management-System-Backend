import type { InvoiceDetailRow } from './invoices.repository.js';

/* Driver shifts on an invoice, as the admin sees them. Admin routes only: this has money. */

type ShiftLineRow = InvoiceDetailRow['shiftLines'][number];

export const place = (lat: number | null, lng: number | null) =>
  lat === null || lng === null ? null : { lat, lng };

interface Background {
  origin: string;
  approvedByName: string | null;
  startTappedAt: Date | null;
  endTappedAt: Date | null;
  correctedAt: Date | null;
  correctedByName: string | null;
  correctReason: string | null;
  issueAt: Date | null;
  issueFrom: string | null;
  issueText: string | null;
  issueResolvedAt: Date | null;
  issueResolvedByName: string | null;
  issueResolution: string | null;
}

/** What an admin wants to know before billing: who allowed it, and whether anything was wrong. */
export const toBackground = (s: Background) => ({
  origin: s.origin,
  approvedBy: s.approvedByName,
  startTappedAt: s.startTappedAt,
  endTappedAt: s.endTappedAt,
  correction: s.correctedAt
    ? { at: s.correctedAt, by: s.correctedByName, reason: s.correctReason }
    : null,
  issue: s.issueAt
    ? {
        at: s.issueAt,
        from: s.issueFrom,
        text: s.issueText,
        resolvedAt: s.issueResolvedAt,
        resolvedBy: s.issueResolvedByName,
        resolution: s.issueResolution,
      }
    : null,
});

/** What the shift's own history keeps about a change to its billing. */
export const billed = (
  invoice: string,
  l: { billedSeconds: number; hourlyRate: unknown; amount: unknown },
) => ({
  invoice,
  billedSeconds: l.billedSeconds,
  hourlyRate: l.hourlyRate === null ? null : Number(l.hourlyRate),
  amount: Number(l.amount),
});

export function toShiftLineDto(l: ShiftLineRow) {
  return {
    id: l.id,
    shiftId: l.shiftId,
    driver: { id: l.shift.driverId, name: l.driverName },
    ...toBackground(l.shift),
    startedAt: l.startedAt,
    endedAt: l.endedAt,
    startPoint: place(l.startLat, l.startLng),
    endPoint: place(l.endLat, l.endLng),
    workedSeconds: l.workedSeconds,
    breakSeconds: l.breakSeconds,
    billedSeconds: l.billedSeconds,
    hourlyRate: l.hourlyRate === null ? null : Number(l.hourlyRate),
    amount: Number(l.amount),
    taxPct: Number(l.taxPct),
    taxAmount: Number(l.taxAmount),
    grandTotal: Number(l.grandTotal),
    edit: l.editedAt ? { at: l.editedAt, by: l.editedByName, reason: l.editReason } : null,
  };
}
