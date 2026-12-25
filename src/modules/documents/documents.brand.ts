/**
 * Innovo's print identity, and the small formatters both documents share.
 *
 * Kept apart from the drawing code so the palette and the company block are in
 * one place: these appear on paper a customer keeps, so they are the one thing
 * here that must never drift between the label and the docket.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { businessDate, dayOf, zonedParts } from '../../utils/businessTime.js';

export const COMPANY = {
  name: 'Innovo Xpress Inc',
  line1: '6660 Kennedy Road, Unit 23',
  city: 'Mississauga ON L5T 2M9',
  email: 'dispatch@innovoxpress.com',
  phone: '905-674-0666',
  site: 'www.innovoxpress.com',
};

/**
 * The parts of the company block that only an invoice prints.
 *
 * Kept here beside COMPANY rather than in the invoice renderer, because the
 * console's browser receipt (features/finance/rateCardReceipt.ts) prints the
 * same strings. Two copies of a bank account number is exactly the kind of
 * drift that gets a payment sent to the wrong place.
 */
export const BILLING = {
  taxNumber: '719574089RT0001',
  paymentTerms: '15 Days',
  bank: [
    'Account Holder: 11163779 CANADA INC',
    'Financial Institution: BANK OF MONTREAL',
    'Transit Number: 38582',
    'Institution Number: 001',
    'Account No:1947131',
  ],
  etransfer: 'payments@innovoxpress.com',
  billingEmail: 'billing@innovoxpress.com',
  thanks:
    "Thank you for your business! If you have any questions regarding your invoice, please don't hesitate to reach out to us.",
};

export const NAVY = '#1A1A6E';
export const ORANGE = '#F5A623';
export const INK = '#111111';
export const MUTED = '#555555';
export const RULE = '#222222';

export const REG = 'Helvetica';
export const BOLD = 'Helvetica-Bold';

/**
 * The Innovo logo (the same file as the console's), read once at start-up.
 * Three levels up is backend/ both from src/modules/documents (tsx) and from
 * dist/modules/documents (production), which is where assets/ lives.
 *
 * Text, not a Buffer: pdfkit stores an image given as text once per document, and a Buffer
 * again on every page. On the labels of a large route that was most of the file.
 */
const LOGO: string | null = (() => {
  try {
    const file = fileURLToPath(new URL('../../../assets/logo.png', import.meta.url));
    return `data:image/png;base64,${readFileSync(file, 'base64')}`;
  } catch {
    return null;
  }
})();
/** backend/assets/logo.png is 385 x 72. */
const LOGO_RATIO = 385 / 72;

/**
 * The logo at the top of every printed document: invoice, labels, docket and
 * POD report. `size` keeps the scale the call sites were written for; `maxWidth`
 * caps it where a column sits beside it (the 4x6 label). If the image is ever
 * missing from a deploy, the typed wordmark is drawn instead, so a document
 * still has a header rather than failing.
 */
export function wordmark(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  size: number,
  maxWidth?: number,
) {
  if (LOGO) {
    let h = size * 1.25;
    let w = h * LOGO_RATIO;
    if (maxWidth && w > maxWidth) {
      w = maxWidth;
      h = w / LOGO_RATIO;
    }
    doc.image(LOGO, x, y, { width: w, height: h });
    return;
  }
  doc.font(BOLD).fontSize(size).fillColor(NAVY).text('INN', x, y, { continued: true });
  doc.fillColor(ORANGE).text('O', { continued: true });
  doc.fillColor(NAVY).text('VO');
  doc
    .font(REG)
    .fontSize(size * 0.34)
    .fillColor(MUTED)
    .text('XPRESS', x + 1, y + size * 1.05, { characterSpacing: size * 0.13 });
}

/**
 * `2026-10-19` — the business day a MOMENT fell on (createdAt, deliveredAt …),
 * in BUSINESS_TIME_ZONE. Dates on paperwork are read, not parsed — keep them ISO.
 */
export function fmtDate(d: Date): string {
  return businessDate(d);
}

/**
 * `2026-10-19` for a CALENDAR DAY value (an invoice date, a card's validity),
 * which is stored as midnight UTC and must never be shifted by a zone.
 */
export function fmtDay(d: Date): string {
  return dayOf(d);
}

/** `4:30 PM` in BUSINESS_TIME_ZONE, because a cut-off time is read by someone standing there. */
export function fmtTime(d: Date): string {
  const { hour, minute } = zonedParts(d);
  const ampm = hour >= 12 ? 'PM' : 'AM';
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${ampm}`;
}

export function fmtDateTime(d: Date): string {
  return `${fmtDate(d)} ${fmtTime(d)}`;
}

export function num(v: unknown): number {
  return v == null ? 0 : Number(v);
}

/** `Mississauga ON, L4W 2P7` — city then province, as the console shows it. */
export function cityLine(city: string, province: string | null, postcode: string | null): string {
  const tail = [province, postcode].filter(Boolean).join(', ');
  return [city, tail].filter(Boolean).join(' ');
}

/**
 * Cubic in m³, exactly as `/api/consignments/:id` derives it: L×W×H inches over
 * 61,023.744, and NOT multiplied by quantity. The API is the single definition —
 * a sheet that disagreed with the screen would be the worse bug.
 */
export function cubicOf(l: number, w: number, h: number): number {
  return l && w && h ? (l * w * h) / 61_023.744 : 0;
}

export interface Totals {
  qty: number;
  weight: number;
  cubic: number;
}

export function totalsOf(
  items: Array<{ qty: number; weightLb: unknown; lengthIn: unknown; widthIn: unknown; heightIn: unknown }>,
): Totals {
  return items.reduce<Totals>(
    (acc, it) => ({
      qty: acc.qty + it.qty,
      weight: acc.weight + num(it.weightLb),
      cubic: acc.cubic + cubicOf(num(it.lengthIn), num(it.widthIn), num(it.heightIn)),
    }),
    { qty: 0, weight: 0, cubic: 0 },
  );
}
