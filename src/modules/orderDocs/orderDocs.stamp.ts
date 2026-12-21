import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import type { PDFFont, PDFImage, PDFPage } from 'pdf-lib';
import { BUSINESS_TIME_ZONE } from '../../utils/businessTime.js';

/**
 * Producing the signed copy of a document.
 *
 * The signature goes on a page APPENDED to the document, not stamped over one of
 * its existing pages. This is a customer's own PDF and we have no idea what sits
 * where: a signature placed at a guessed offset can land squarely on top of a
 * liability clause, and on a document that exists to settle cargo claims that is
 * the worst bug available. A new final page is always safe, always legible, and
 * leaves every original page byte-identical.
 *
 * `pdfkit` builds new documents and cannot open an existing one, which is why
 * this module uses `pdf-lib` instead.
 */

/** A4, matching the documents module. */
const PAGE: [number, number] = [595.28, 841.89];
const NAVY = rgb(0.102, 0.102, 0.431);
const INK = rgb(0.067, 0.067, 0.067);
const MUTED = rgb(0.333, 0.333, 0.333);

export interface StampInput {
  original: Buffer;
  originalMime: string;
  /** PNG or JPEG only — see `signableSignature` in the service. */
  signature: Buffer;
  signatureMime: string;
  heading: string;
  /** Label/value pairs printed under the signature. */
  rows: Array<[string, string]>;
}

/**
 * Wrap a non-PDF original into a one-page PDF so there is a single output format.
 *
 * WebP is deliberately unhandled: `pdf-lib` embeds PNG and JPEG only, and there
 * is no image decoder in this project to convert with. A WebP original therefore
 * gets no stamped copy — the signature is still stored and still authoritative.
 */
async function wrapImage(buf: Buffer, mime: string): Promise<PDFDocument> {
  return (await wrapImageWithRect(buf, mime)).pdf;
}

/** Where the wrapped image was drawn on its A4 page, in PDF user space. */
interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** `wrapImage`, also reporting the image's rectangle so fractions can map onto it. */
async function wrapImageWithRect(
  buf: Buffer,
  mime: string,
): Promise<{ pdf: PDFDocument; rect: Rect }> {
  const pdf = await PDFDocument.create();
  const img = mime === 'image/png' ? await pdf.embedPng(buf) : await pdf.embedJpg(buf);

  const page = pdf.addPage(PAGE);
  const scale = Math.min((PAGE[0] - 80) / img.width, (PAGE[1] - 80) / img.height, 1);
  const rect: Rect = {
    x: (PAGE[0] - img.width * scale) / 2,
    y: (PAGE[1] - img.height * scale) / 2,
    width: img.width * scale,
    height: img.height * scale,
  };
  page.drawImage(img, rect);
  return { pdf, rect };
}

/**
 * The document with its signature page, or null if it could not be produced.
 *
 * Never throws. A malformed, encrypted or unsupported original is a reason to
 * ship the signature without a stamped copy, not a reason to fail the driver's
 * upload at the roadside.
 */
export async function stampSigned(input: StampInput): Promise<Buffer | null> {
  try {
    const pdf =
      input.originalMime === 'application/pdf'
        ? // Encrypted PDFs are common in carrier paperwork and are readable; we
          // only append, so ignoring the flag does not defeat any protection
          // the sender actually relied on.
          await PDFDocument.load(input.original, { ignoreEncryption: true })
        : await wrapImage(input.original, input.originalMime);

    const img =
      input.signatureMime === 'image/png'
        ? await pdf.embedPng(input.signature)
        : await pdf.embedJpg(input.signature);

    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    const reg = await pdf.embedFont(StandardFonts.Helvetica);

    const page = pdf.addPage(PAGE);
    const m = 56;
    let y = PAGE[1] - m;

    page.drawText(input.heading, { x: m, y, size: 16, font: bold, color: NAVY });
    y -= 10;
    page.drawLine({
      start: { x: m, y },
      end: { x: PAGE[0] - m, y },
      thickness: 1,
      color: NAVY,
    });

    // The signature, scaled into a fixed box with its aspect kept. A signature
    // stretched to fill a box is not the mark the person actually made.
    y -= 30;
    const boxW = PAGE[0] - m * 2;
    const boxH = 150;
    const scale = Math.min(boxW / img.width, boxH / img.height, 1);
    const w = img.width * scale;
    const h = img.height * scale;
    page.drawImage(img, { x: m, y: y - h, width: w, height: h });
    y -= h + 8;

    page.drawLine({
      start: { x: m, y },
      end: { x: m + Math.max(w, 220), y },
      thickness: 0.75,
      color: INK,
    });
    y -= 14;
    page.drawText('Signature', { x: m, y, size: 8, font: reg, color: MUTED });

    y -= 28;
    for (const [label, value] of input.rows) {
      page.drawText(label, { x: m, y, size: 9.5, font: bold, color: INK });
      page.drawText(value, { x: m + 150, y, size: 9.5, font: reg, color: INK });
      y -= 17;
    }

    return Buffer.from(await pdf.save());
  } catch (e) {
    // Logged, not thrown: the signature is already stored and is the thing that
    // matters. The stamped copy can be regenerated later from the same two files.
    console.error('Could not produce the signed copy', e);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Positioned stamping
// ---------------------------------------------------------------------------

export type SignatureLeg = 'PICKUP' | 'DELIVERY';
/**
 * DATE and TIME are separate boxes because customer paperwork (Purolator's, for
 * one) prints separate date and time spaces. Our own docket prints them together.
 */
export type SignatureFieldKind = 'SIGNATURE' | 'NAME' | 'DATE' | 'TIME';

/**
 * Where one value goes on a document. `page` is 0-based; `x`, `y`, `w`, `h` are
 * fractions (0..1) of the page AS DISPLAYED (CropBox, after /Rotate), measured
 * from its top-left corner. For an image original they are fractions of the
 * image itself, not of the A4 page it is wrapped onto.
 */
export interface SignatureField {
  leg: SignatureLeg;
  field: SignatureFieldKind;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedInput {
  /** The document to draw on: the original, or a copy already signed at the other stop. */
  base: Buffer;
  baseMime: string;
  /** PNG or JPEG. */
  signature: Buffer;
  signatureMime: string;
  /** Already filtered to this leg by the caller. */
  fields: SignatureField[];
  /** Printed name; NAME boxes are left empty when null or blank. */
  signerName: string | null;
  /** Already formatted by the caller (see `formatSignDate`). */
  dateText: string;
  /** Already formatted by the caller (see `formatSignTime`). */
  timeText: string;
}

/**
 * "2:05 PM", read on the business clock. Assembled from parts with a plain
 * space: newer ICU puts a narrow no-break space before AM/PM, which the
 * standard PDF font cannot encode.
 */
export function formatSignTime(d: Date, timeZone: string = BUSINESS_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(d);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  return `${part('hour')}:${part('minute')} ${part('dayPeriod').toUpperCase()}`;
}

/** "Dec 12, 2026", read on the business clock. */
export function formatSignDate(d: Date, timeZone: string = BUSINESS_TIME_ZONE): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(d);
}

/**
 * The displayed page as a drawing surface: `w` x `h` in display units with the
 * origin at the displayed bottom-left, y up. `toUser` maps a display point to
 * PDF user space; anything drawn there is rotated by `rot` degrees so it reads
 * upright once the viewer applies the page's (clockwise) /Rotate.
 */
interface Frame {
  w: number;
  h: number;
  rot: 0 | 90 | 180 | 270;
  toUser(dx: number, dy: number): { x: number; y: number };
}

function pageFrame(page: PDFPage): Frame {
  const c = page.getCropBox();
  const a = ((Math.round(page.getRotation().angle) % 360) + 360) % 360;
  // A non-right-angle /Rotate is invalid PDF; it is read as 0.
  switch (a) {
    case 90:
      return { w: c.height, h: c.width, rot: 90, toUser: (dx, dy) => ({ x: c.x + c.width - dy, y: c.y + dx }) };
    case 180:
      return {
        w: c.width,
        h: c.height,
        rot: 180,
        toUser: (dx, dy) => ({ x: c.x + c.width - dx, y: c.y + c.height - dy }),
      };
    case 270:
      return { w: c.height, h: c.width, rot: 270, toUser: (dx, dy) => ({ x: c.x + dy, y: c.y + c.height - dx }) };
    default:
      return { w: c.width, h: c.height, rot: 0, toUser: (dx, dy) => ({ x: c.x + dx, y: c.y + dy }) };
  }
}

function rectFrame(r: Rect): Frame {
  return { w: r.width, h: r.height, rot: 0, toUser: (dx, dy) => ({ x: r.x + dx, y: r.y + dy }) };
}

interface Box {
  left: number;
  bottom: number;
  w: number;
  h: number;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** The field's box in display units (bottom-left origin), or null if degenerate. */
function boxOf(f: SignatureField, fr: Frame): Box | null {
  if (![f.x, f.y, f.w, f.h].every(Number.isFinite)) return null;
  const x = clamp01(f.x);
  const y = clamp01(f.y);
  const w = Math.min(Math.max(0, f.w), 1 - x);
  const h = Math.min(Math.max(0, f.h), 1 - y);
  if (w <= 0 || h <= 0) return null;
  return { left: x * fr.w, bottom: fr.h - (y + h) * fr.h, w: w * fr.w, h: h * fr.h };
}

const PAD = 2;
const MIN_TEXT = 5;
const MAX_TEXT = 12;

/** Replace characters Helvetica (WinAnsi) cannot encode, which would otherwise throw. */
function encodable(font: PDFFont, text: string): string {
  let out = '';
  for (const ch of text.replace(/\s+/g, ' ')) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += '?';
    }
  }
  return out;
}

/** The size and (possibly truncated) text that fit the box, or null if nothing fits. */
function fitText(font: PDFFont, text: string, boxW: number, boxH: number): { text: string; size: number } | null {
  const room = boxW - PAD * 2;
  if (room <= 0) return null;
  let size = Math.min(boxH * 0.7, MAX_TEXT);
  const floor = Math.min(size, MIN_TEXT);
  while (size > floor && font.widthOfTextAtSize(text, size) > room) size = Math.max(floor, size - 0.5);
  if (font.widthOfTextAtSize(text, size) <= room) return { text, size };

  for (let n = text.length - 1; n > 0; n--) {
    const t = text.slice(0, n).trimEnd() + '…';
    if (font.widthOfTextAtSize(t, size) <= room) return { text: t, size };
  }
  return null;
}

/** Fit inside the box keeping aspect, left-aligned, vertically centred. */
function drawSignature(page: PDFPage, fr: Frame, img: PDFImage, b: Box): boolean {
  const scale = Math.min(b.w / img.width, b.h / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  if (!(w > 0 && h > 0)) return false;
  const at = fr.toUser(b.left, b.bottom + (b.h - h) / 2);
  page.drawImage(img, { x: at.x, y: at.y, width: w, height: h, rotate: degrees(fr.rot) });
  return true;
}

function drawLabel(page: PDFPage, fr: Frame, font: PDFFont, raw: string, b: Box): boolean {
  const text = encodable(font, raw.trim());
  if (!text) return false;
  const fit = fitText(font, text, b.w, b.h);
  if (!fit) return false;
  const capH = font.heightAtSize(fit.size, { descender: false });
  const at = fr.toUser(b.left + PAD, b.bottom + (b.h - capH) / 2);
  page.drawText(fit.text, { x: at.x, y: at.y, size: fit.size, font, color: INK, rotate: degrees(fr.rot) });
  return true;
}

/**
 * The document with the signature, printed name, date and time drawn into the boxes
 * dispatch marked for this client and document type. No page is added.
 *
 * Unlike `stampSigned`, this does draw over the customer's pages — but only in
 * boxes a person chose on that exact layout, which is the reason it is safe.
 *
 * Returns null when nothing could be placed (no fields, every field on a page
 * the document does not have, no name and no date …) so the caller falls back
 * to `stampSigned`'s appended page. Never throws, for the same reason.
 */
export async function stampPlaced(input: PlacedInput): Promise<{ pdf: Buffer; placed: number } | null> {
  try {
    if (input.fields.length === 0) return null;

    let pdf: PDFDocument;
    let frameFor: (pageIndex: number) => Frame;
    if (input.baseMime === 'application/pdf') {
      const doc = await PDFDocument.load(input.base, { ignoreEncryption: true });
      pdf = doc;
      frameFor = (i) => pageFrame(doc.getPage(i));
    } else {
      const wrapped = await wrapImageWithRect(input.base, input.baseMime);
      pdf = wrapped.pdf;
      frameFor = () => rectFrame(wrapped.rect);
    }

    const pageCount = pdf.getPageCount();
    let img: PDFImage | null = null;
    let font: PDFFont | null = null;
    let placed = 0;

    for (const f of input.fields) {
      if (!Number.isInteger(f.page) || f.page < 0 || f.page >= pageCount) continue;
      const page = pdf.getPage(f.page);
      const fr = frameFor(f.page);
      const b = boxOf(f, fr);
      if (!b) continue;

      if (f.field === 'SIGNATURE') {
        img ??=
          input.signatureMime === 'image/png'
            ? await pdf.embedPng(input.signature)
            : await pdf.embedJpg(input.signature);
        if (drawSignature(page, fr, img, b)) placed++;
      } else {
        const value =
          f.field === 'NAME'
            ? (input.signerName ?? '')
            : f.field === 'TIME'
              ? input.timeText
              : input.dateText;
        if (!value.trim()) continue;
        font ??= await pdf.embedFont(StandardFonts.Helvetica);
        if (drawLabel(page, fr, font, value, b)) placed++;
      }
    }

    if (placed === 0) return null;
    return { pdf: Buffer.from(await pdf.save()), placed };
  } catch (e) {
    // Logged, not thrown: the caller falls back to the appended page.
    console.error('Could not produce the positioned signed copy', e);
    return null;
  }
}
