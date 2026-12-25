/**
 * The printable documents for one consignment: a set of 4x6 labels, the two-up
 * A4 docket, and the POD report.
 *
 * Separate endpoints on purpose. A warehouse prints labels on a thermal roll and
 * the docket on office paper, usually on different machines — one combined PDF
 * would force whoever is printing to split it by hand every time. The POD report
 * is separate for a different reason: it only exists once the job is finished.
 */
import PDFDocument from 'pdfkit';
import bwipjs from 'bwip-js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';
import { fitsBarcode, hasExternalId, mainNumber } from '../../utils/orderNumber.js';
import { normaliseScan } from '../../utils/scanMatch.js';
import { arrivalBefore } from '../../utils/stopWait.js';
import * as repo from './documents.repository.js';
import {
  drawDocket,
  drawLabel,
  drawPodReport,
  pieceCode,
  pieceCount,
  type DispatchDelivered,
  type DocketMark,
  type DocketMarks,
  type PodStop,
  type PrintNumbers,
} from './documents.render.js';
/*
 * Reaching into pod's storage rather than copying it: these are POD files in the
 * POD bucket, and a second Supabase download helper pointed at the same bucket
 * would be the worse of the two evils. Listed as a tolerated leak in CLAUDE.md.
 */
import { downloadObject } from '../pod/pod.storage.js';

export interface RenderedPdf {
  filename: string;
  body: Buffer;
}

/**
 * `quiet` puts the blank margin a scanner needs inside the image, so the bars can be
 * stretched to a box without its frame or the text beside it running into them.
 */
function barcode(text: string, scale: number, height: number, quiet: boolean) {
  // includetext: false — the human-readable line is drawn by the layout so its
  // font and position match the rest of the document.
  return bwipjs.toBuffer({
    bcid: 'code128',
    text,
    scale,
    height,
    includetext: false,
    ...(quiet ? { paddingwidth: 10 } : {}),
  });
}

/** pdfkit streams; the response needs one buffer, and these documents are small. */
function collect(doc: PDFKit.PDFDocument): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

async function load(id: string) {
  const o = await repo.findForPrint(id);
  if (!o) throw AppError.notFound('Consignment not found');
  return o;
}

/**
 * Which number each order's bars hold, or null while LABELS_USE_EXTERNAL_ID is off and
 * paper prints exactly as it did before.
 *
 * The External ID, when the order has one, unless the bars cannot hold it or another open
 * order carries the same one: then ours, so two parcels never share a barcode. It is
 * printed as text either way.
 */
async function printNumbers(
  orders: repo.PrintableConsignment[],
): Promise<Map<string, PrintNumbers> | null> {
  if (env.LABELS_USE_EXTERNAL_ID !== 'true') return null;

  const wanted = orders.filter((o) => hasExternalId(o) && fitsBarcode(mainNumber(o)));
  // One question for the whole print, never one per label.
  const holders = await repo.findOpenByExternalId([
    ...new Set(wanted.map((o) => normaliseScan(mainNumber(o)))),
  ]);
  const inBars = new Set(
    wanted
      .filter((o) => {
        const number = normaliseScan(mainNumber(o));
        return !holders.some((h) => h.number === number && h.id !== o.id);
      })
      .map((o) => o.id),
  );

  return new Map(
    orders.map((o) => [
      o.id,
      {
        barcode: inBars.has(o.id) ? mainNumber(o) : o.orderNo,
        externalId: hasExternalId(o) ? mainNumber(o) : null,
      },
    ]),
  );
}

/** Every piece of every order, in the order given. */
async function drawLabels(
  doc: PDFKit.PDFDocument,
  orders: repo.PrintableConsignment[],
): Promise<void> {
  const numbers = await printNumbers(orders);
  for (const o of orders) {
    const n = numbers?.get(o.id);
    const pieces = pieceCount(o);
    const texts = Array.from({ length: pieces }, (_, i) =>
      pieceCode(n?.barcode ?? o.orderNo, i + 1),
    );
    const codes = await Promise.all(texts.map((t) => barcode(t, 2, 10, !!n)));
    codes.forEach((code, i) => drawLabel(doc, o, code, texts[i]!, i + 1, pieces, n));
  }
}

/** One 4x6 label per piece: `1 / 8` … `8 / 8`, each with its own piece barcode. */
export async function labelPdf(id: string): Promise<RenderedPdf> {
  const o = await load(id);

  const doc = new PDFDocument({ autoFirstPage: false, info: { Title: `${o.orderNo} labels` } });
  await drawLabels(doc, [o]);

  return { filename: `${o.orderNo}-labels.pdf`, body: await collect(doc) };
}

/** What `labelsPdf` prints for a planned route. */
export async function routeOrderIds(routeId: string): Promise<string[]> {
  const ids = await repo.findRouteOrderIds(routeId);
  if (ids.length === 0) throw AppError.notFound('This route does not exist or has no stops');
  return ids;
}

/**
 * Labels for several orders in one PDF — a planned route's stops, so the roll
 * comes off the printer in the order given. Each order's pieces are drawn
 * exactly as `labelPdf` draws them. Every order is loaded before anything is
 * drawn, so one missing id is a 404 for the whole set rather than a roll that
 * silently skips a stop.
 */
export async function labelsPdf(ids: string[]): Promise<Buffer> {
  const orders = await Promise.all(ids.map((id) => load(id)));

  const doc = new PDFDocument({ autoFirstPage: false, info: { Title: 'Route labels' } });
  await drawLabels(doc, orders);

  return collect(doc);
}

/** One A4 sheet carrying the receiver's copy and the sender's copy. */
export async function docketPdf(id: string): Promise<RenderedPdf> {
  const o = await load(id);
  const n = (await printNumbers([o]))?.get(o.id);
  const code = await barcode(n?.barcode ?? o.orderNo, 2, 10, !!n);
  const marks = await docketMarks(o);

  const doc = new PDFDocument({ autoFirstPage: false, info: { Title: `${o.orderNo} docket` } });
  drawDocket(doc, o, code, marks, n);

  return { filename: `${o.orderNo}-docket.pdf`, body: await collect(doc) };
}

/*
 * pdfkit embeds PNG and JPEG and nothing else, while the POD sniffer also
 * accepts WebP — so a perfectly valid proof photo can be undrawable. Checking
 * the stored mime here means the renderer never has to guess, and the report
 * prints a labelled gap instead of throwing halfway down the page.
 */
/**
 * The proofs a docket prints at its fixed signature spots: one per leg (a leg
 * has at most one current proof). No proof yet → null, and that leg's lines print
 * blank. A signature that cannot be fetched or drawn still prints its name and
 * time — a storage hiccup must never stop a docket printing.
 */
async function docketMarks(o: repo.PrintableConsignment): Promise<DocketMarks> {
  const mark = async (leg: 'PICKUP' | 'DELIVERY'): Promise<DocketMark | null> => {
    const p = o.proofs.find((x) => x.leg === leg);
    if (!p) return null;
    const signature = await drawableObject(p.signaturePath, p.signatureMime).catch(() => null);
    return { at: p.capturedAt, name: p.signedByName, signature };
  };
  const [pickup, delivery] = await Promise.all([mark('PICKUP'), mark('DELIVERY')]);
  return { pickup, delivery };
}

const DRAWABLE = new Set(['image/png', 'image/jpeg']);

function drawableObject(path: string, mime: string): Promise<Buffer | null> {
  return DRAWABLE.has(mime) ? downloadObject(path) : Promise.resolve(null);
}

/**
 * Who marked this order Delivered, when and why, for an order with no current
 * delivery proof. Null when there is one: the proof then speaks for itself.
 *
 * Read from the last event that moved the order INTO Delivered. An order can be
 * delivered more than once, and giving a delivered order another driver writes a
 * Delivered -> Delivered event whose reason is about the driver.
 */
async function dispatchDeliveredOf(o: repo.PrintableConsignment): Promise<DispatchDelivered | null> {
  if (o.proofs.some((p) => p.leg === 'DELIVERY')) return null;

  const event = o.trackingEvents
    .filter((e) => e.toStatus === 'DELIVERED' && e.fromStatus !== 'DELIVERED')
    .at(-1);
  const name = event?.actorUserId ? await repo.findUserName(event.actorUserId) : null;

  return {
    by: name ?? event?.actorEmail ?? '',
    at: event?.recordedAt ?? o.deliveredAt,
    // Any other event's note is the system's own wording, not an operator's reason.
    reason: event?.isOverride ? event.note : null,
  };
}

/**
 * The proof report, one sheet per order plus the photographs.
 *
 * Gated on DELIVERED, and a 409 rather than a 404 because the order is real and
 * the caller is simply early: a proof report for a job still in motion would be
 * a half-truth on company letterhead, and it is the document a customer keeps.
 */
export async function podReportPdf(id: string): Promise<RenderedPdf> {
  const o = await load(id);

  if (o.status !== 'DELIVERED') {
    throw AppError.conflict('A POD report is only available once the order has been delivered');
  }

  const stops: PodStop[] = await Promise.all(
    o.proofs.map(async (p) => ({
      leg: p.leg,
      driverName: p.capturedByDriver?.name ?? o.driver?.name ?? '',
      // The proof records the finish; the audit trail is the only record of the start.
      arrivalAt: arrivalBefore(o.trackingEvents, p.leg, p.capturedAt),
      late: p.lateAs !== null,
      completedAt: p.capturedAt,
      signedByName: p.signedByName,
      itemCount: p.itemCount,
      lat: p.podLat,
      lng: p.podLng,
      accuracyM: p.podAccuracyM,
      fixAt: p.podFixAt,
      signature: await drawableObject(p.signaturePath, p.signatureMime),
      photo: await drawableObject(p.photoPath, p.photoMime),
    })),
  );

  const doc = new PDFDocument({
    autoFirstPage: false,
    info: { Title: `${o.orderNo} POD report` },
  });
  drawPodReport(doc, o, stops, await dispatchDeliveredOf(o));

  return { filename: `${o.orderNo}-pod-report.pdf`, body: await collect(doc) };
}
