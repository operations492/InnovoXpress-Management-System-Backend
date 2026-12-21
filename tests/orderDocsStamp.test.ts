/**
 * Signed-copy stamping (pure — no database, no HTTP).
 *
 * `stampPlaced` draws into dispatch-marked boxes without adding a page and
 * returns null when nothing lands, so the caller falls back to `stampSigned`,
 * which appends one page.
 */
import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { PDFDocument, degrees } from 'pdf-lib';
import {
  formatSignDate,
  formatSignTime,
  stampPlaced,
  stampSigned,
  type SignatureField,
} from '../src/modules/orderDocs/orderDocs.stamp.js';

/** A valid 1x1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** A white `w`x`h` greyscale PNG, built by hand (pdf-lib cannot write PNGs). */
function blankPng(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const byte of b) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const raw = Buffer.alloc((w + 1) * h, 0xff);
  for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0; // filter byte
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function twoPagePdf(rotateSecond = 0): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  const p2 = pdf.addPage([612, 792]);
  if (rotateSecond) p2.setRotation(degrees(rotateSecond));
  return Buffer.from(await pdf.save());
}

const field = (f: Partial<SignatureField>): SignatureField => ({
  leg: 'DELIVERY',
  field: 'SIGNATURE',
  page: 0,
  x: 0.1,
  y: 0.8,
  w: 0.3,
  h: 0.08,
  ...f,
});

const base = {
  baseMime: 'application/pdf',
  signature: PNG,
  signatureMime: 'image/png',
  signerName: 'Jane Receiver',
  dateText: 'Dec 12, 2026',
  timeText: '2:05 PM',
};

describe('stampPlaced', () => {
  it('places every field on existing pages and adds no page', async () => {
    const pdf = await twoPagePdf();
    const out = await stampPlaced({
      ...base,
      base: pdf,
      fields: [
        field({ field: 'SIGNATURE', page: 0 }),
        field({ field: 'NAME', page: 0, y: 0.9, h: 0.03 }),
        field({ field: 'DATE', page: 1, y: 0.9, h: 0.03 }),
        field({ field: 'TIME', page: 1, y: 0.95, h: 0.03 }),
      ],
    });
    expect(out).not.toBeNull();
    expect(out!.placed).toBe(4);
    const doc = await PDFDocument.load(out!.pdf);
    expect(doc.getPageCount()).toBe(2);
    expect(doc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  });

  it('skips fields on a page the document does not have', async () => {
    const out = await stampPlaced({
      ...base,
      base: await twoPagePdf(),
      fields: [field({ page: 0 }), field({ page: 2 }), field({ field: 'NAME', page: 5 })],
    });
    expect(out!.placed).toBe(1);
    expect((await PDFDocument.load(out!.pdf)).getPageCount()).toBe(2);
  });

  it('returns null when nothing could be placed', async () => {
    const pdf = await twoPagePdf();
    expect(await stampPlaced({ ...base, base: pdf, fields: [] })).toBeNull();
    expect(await stampPlaced({ ...base, base: pdf, fields: [field({ page: 7 })] })).toBeNull();
    // A NAME box with no name is left empty, so it does not count.
    expect(
      await stampPlaced({ ...base, base: pdf, signerName: '  ', fields: [field({ field: 'NAME' })] }),
    ).toBeNull();
  });

  it('returns null rather than throwing on a broken base', async () => {
    const out = await stampPlaced({ ...base, base: Buffer.from('not a pdf'), fields: [field({})] });
    expect(out).toBeNull();
  });

  it('fits a long name into a narrow box without throwing (truncates)', async () => {
    const out = await stampPlaced({
      ...base,
      base: await twoPagePdf(),
      signerName: 'Bartholomew Montgomery-Fitzwilliam the Third of Mississauga Ontario',
      fields: [field({ field: 'NAME', w: 0.05, h: 0.02 })],
    });
    expect(out!.placed).toBe(1);
  });

  it('draws on rotated pages', async () => {
    const out = await stampPlaced({
      ...base,
      base: await twoPagePdf(90),
      fields: [field({ page: 1 }), field({ field: 'DATE', page: 1, y: 0.95, h: 0.03 })],
    });
    expect(out!.placed).toBe(2);
    const doc = await PDFDocument.load(out!.pdf);
    expect(doc.getPageCount()).toBe(2);
    expect(doc.getPage(1).getRotation().angle).toBe(90);
  });

  it('works on an image base, producing a one-page PDF', async () => {
    const out = await stampPlaced({
      ...base,
      base: blankPng(400, 300),
      baseMime: 'image/png',
      fields: [field({ page: 0 }), field({ field: 'DATE', page: 0, y: 0.5, h: 0.1 }), field({ page: 1 })],
    });
    expect(out!.placed).toBe(2);
    expect((await PDFDocument.load(out!.pdf)).getPageCount()).toBe(1);
  });

  it('maps image-base fractions onto the image, not the page (tiny image → too small for text)', async () => {
    // A 1x1 image is drawn 1pt square, so a DATE box on it has no room for text.
    const out = await stampPlaced({
      ...base,
      base: PNG,
      baseMime: 'image/png',
      fields: [field({ field: 'DATE', x: 0, y: 0, w: 1, h: 1 })],
    });
    expect(out).toBeNull();
  });
});

describe('stampSigned (unchanged fallback)', () => {
  it('appends exactly one page', async () => {
    const out = await stampSigned({
      original: await twoPagePdf(),
      originalMime: 'application/pdf',
      signature: PNG,
      signatureMime: 'image/png',
      heading: 'Proof of delivery',
      rows: [['Signed by', 'Jane Receiver']],
    });
    expect(out).not.toBeNull();
    expect((await PDFDocument.load(out!)).getPageCount()).toBe(3);
  });
});

describe('formatSignTime', () => {
  it('formats on the given clock, 12-hour, with a plain space', () => {
    expect(formatSignTime(new Date('2026-12-12T19:05:00Z'), 'America/Toronto')).toBe('2:05 PM');
    expect(formatSignTime(new Date('2026-12-13T04:30:00Z'), 'America/Toronto')).toBe('11:30 PM');
    expect(formatSignTime(new Date('2026-12-12T05:07:00Z'), 'UTC')).toBe('5:07 AM');
    expect(formatSignTime(new Date('2026-12-12T12:00:00Z'), 'UTC')).toBe('12:00 PM');
    // No narrow no-break space: the standard PDF font cannot encode it.
    expect(formatSignTime(new Date('2026-12-12T19:05:00Z'), 'America/Toronto')).not.toMatch(/[\u202f\u00a0]/);
  });
});

describe('formatSignDate', () => {
  it('formats on the given clock', () => {
    expect(formatSignDate(new Date('2026-12-12T15:00:00Z'), 'America/Toronto')).toBe('Dec 12, 2026');
    // 03:00Z on the 13th is still the 12th in Toronto.
    expect(formatSignDate(new Date('2026-12-13T03:00:00Z'), 'America/Toronto')).toBe('Dec 12, 2026');
    expect(formatSignDate(new Date('2026-12-13T03:00:00Z'), 'UTC')).toBe('Dec 13, 2026');
  });
});
