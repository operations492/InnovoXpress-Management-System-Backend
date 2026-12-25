import { ConsignmentStatus, OrderDocumentKind, PodLeg, type Prisma } from '@prisma/client';
import { AppError } from '../../utils/httpError.js';
import { sniffImage, sniffPdf } from '../../utils/imageSniff.js';
import { isClosedOff, stepOf } from '../../constants/statusFlow.js';
import { handoverTime, overruledSince } from '../../utils/lateTap.js';
import { ARRIVED, visitEndedByDispatchAt } from '../../utils/stopWait.js';
import type { DocFlagsInput } from '../../schemas/orderDoc.schema.js';
import * as repo from './orderDocs.repository.js';
import * as storage from './orderDocs.storage.js';
import { formatSignDate, formatSignTime, stampPlaced, stampSigned } from './orderDocs.stamp.js';
import { zonedParts } from '../../utils/businessTime.js';
import { fieldsFor, templateSummary } from '../signatureTemplates/signatureTemplates.service.js';

/**
 * An order's paperwork: a release letter, a bill of lading, or both, each
 * configured for the stops it applies to and signed where it has to be.
 *
 * This replaces the single release-letter column. The reason it needed replacing
 * is the combination the column could not express: a BOL signed at the drop, a
 * release letter only shown at the collection, on the same order.
 *
 * Two rules carry the design:
 *   - **the original upload is never modified.** A signature produces a separate
 *     stamped copy, so the file the office sent and the file the customer agreed
 *     to are both recoverable, and neither can overwrite the other.
 *   - **signing blocks proof capture.** `findRequiredUnsigned` is the whole rule,
 *     and `pod.service` consults it before a driver may close a leg.
 */

export const KIND_LABELS: Record<OrderDocumentKind, string> = {
  [OrderDocumentKind.RELEASE_LETTER]: 'release letter',
  [OrderDocumentKind.BILL_OF_LADING]: 'bill of lading',
};

const SLUGS: Record<OrderDocumentKind, string> = {
  [OrderDocumentKind.RELEASE_LETTER]: 'release-letter',
  [OrderDocumentKind.BILL_OF_LADING]: 'bill-of-lading',
};

/**
 * `pdf-lib` embeds PNG and JPEG only, so a WebP signature could never be put on
 * the signed copy. Signatures are drawn on a canvas by the app, which produces a
 * PNG, so this costs nothing real — and rejecting it at the door beats storing a
 * signature that can never appear on the document it belongs to.
 */
const SIGNATURE_MIMES = new Set(['image/png', 'image/jpeg']);

/** Statuses from which the goods have been collected: the pickup stop is over. */
const PICKUP_DONE: ReadonlySet<ConsignmentStatus> = new Set<ConsignmentStatus>([
  ConsignmentStatus.PICKED_UP,
  ConsignmentStatus.EN_ROUTE_TO_DELIVERY,
  ConsignmentStatus.AT_DELIVERY,
  ConsignmentStatus.DELIVERED,
]);

async function docOr404(consignmentId: string, kind: OrderDocumentKind) {
  const order = await repo.consignmentExists(consignmentId);
  if (!order) throw AppError.notFound('Consignment not found');

  const doc = await repo.findByKind(consignmentId, kind);
  if (!doc) throw AppError.notFound(`No ${KIND_LABELS[kind]} has been attached to this order`);

  return { order, doc };
}

type TemplateSummary = Awaited<ReturnType<typeof templateSummary>>;

async function toDto(doc: repo.DocumentWithSignatures, signatureTemplate: TemplateSummary) {
  return {
    /** Lets dispatch save this exact file as the client's signature-spots sample. */
    id: doc.id,
    kind: doc.kind,
    label: KIND_LABELS[doc.kind],
    mime: doc.mime,
    bytes: doc.bytes,
    url: await storage.signedUrl(doc.path),
    showAtPickup: doc.showAtPickup,
    showAtDelivery: doc.showAtDelivery,
    signAtPickup: doc.signAtPickup,
    signAtDelivery: doc.signAtDelivery,
    createdAt: doc.createdAt,
    /** The customer's placement template for this kind, or null: signatures go on an appended page. */
    signatureTemplate,
    signatures: await Promise.all(
      doc.signatures.map(async (s) => ({
        leg: s.leg,
        capturedAt: s.capturedAt,
        signerName: s.signerName,
        signatureUrl: await storage.signedUrl(s.signaturePath),
        /** Null when the original could not be parsed — the signature still counts. */
        signedUrl: await storage.signedUrl(s.signedPath),
      })),
    ),
  };
}

/** Whether this document is shown at a leg. A sign flag always implies showing. */
function appliesTo(doc: repo.DocumentWithSignatures, leg: PodLeg): boolean {
  return leg === PodLeg.PICKUP
    ? doc.showAtPickup || doc.signAtPickup
    : doc.showAtDelivery || doc.signAtDelivery;
}

/**
 * Everything attached to an order, or just what applies to one stop.
 *
 * The driver app passes `leg` so it never shows paperwork for the other end of
 * the job; the console passes nothing and configures the lot.
 */
export async function list(consignmentId: string, leg?: PodLeg) {
  const order = await repo.consignmentExists(consignmentId);
  if (!order) throw AppError.notFound('Consignment not found');

  const all = await repo.listForConsignment(consignmentId);
  const visible = leg ? all.filter((d) => appliesTo(d, leg)) : all;

  // One template lookup per kind present (at most two), not one per document.
  const kinds = [...new Set(visible.map((d) => d.kind))];
  const summaries = new Map(
    await Promise.all(
      kinds.map(async (k) => [k, await templateSummary(order.clientId, k)] as const),
    ),
  );

  return {
    consignmentId,
    leg: leg ?? null,
    documents: await Promise.all(visible.map((d) => toDto(d, summaries.get(d.kind) ?? null))),
  };
}

/**
 * Store a document, replacing the file on whatever row is already there.
 *
 * Storage first, then the row: the reverse would leave a row pointing at a file
 * that was never written. The previous object is removed only once the new path
 * is committed, so a failed swap leaves the old document intact — the same order
 * as POD and driver documents, for the same reason.
 */
export async function put(
  consignmentId: string,
  kind: OrderDocumentKind,
  file: Express.Multer.File | undefined,
  actorUserId: string | null,
) {
  if (!file) throw AppError.badRequest('Attach the document as the "file" field');

  const order = await repo.consignmentExists(consignmentId);
  if (!order) throw AppError.notFound('Consignment not found');

  // The declared Content-Type was only an early reject; the bytes decide. PDFs
  // are accepted here and nowhere else, because POD must stay image-only.
  const sniffed = sniffImage(file.buffer) ?? sniffPdf(file.buffer);
  if (!sniffed) throw AppError.badRequest('That file is not a PDF, PNG, JPEG or WebP');

  const existing = await repo.findByKind(consignmentId, kind);
  const previous = existing?.path ?? null;

  const path = storage.objectPath(consignmentId, SLUGS[kind], sniffed.ext);
  await storage.uploadObject(path, file.buffer, sniffed.mime);

  await repo.upsertDoc(
    consignmentId,
    kind,
    { path, mime: sniffed.mime, bytes: file.size },
    actorUserId,
  );

  if (previous && previous !== path) await storage.removeObjects([previous]);

  return list(consignmentId);
}

/**
 * Change which stops a document applies to.
 *
 * A sign flag forces the matching show flag on. An operator who ticks "sign at
 * pickup" plainly means the driver should see it at pickup, and a document that
 * must be signed but is never displayed would block the leg with nothing on
 * screen to explain why — the single worst state this feature could reach.
 */
export async function setFlags(
  consignmentId: string,
  kind: OrderDocumentKind,
  flags: DocFlagsInput,
) {
  const { order, doc } = await docOr404(consignmentId, kind);

  // A stop the driver has finished can no longer show or sign anything, so its
  // ticks are frozen. Re-sending the current values is fine (the console sends
  // all four); only an actual change is refused. Uploading stays open always.
  const changes = (sent: boolean | undefined, current: boolean) =>
    sent !== undefined && sent !== current;
  if (
    PICKUP_DONE.has(order.status) &&
    (changes(flags.showAtPickup, doc.showAtPickup) || changes(flags.signAtPickup, doc.signAtPickup))
  ) {
    throw AppError.conflict('The pickup is already done, so its pickup settings can no longer change');
  }
  if (
    order.status === ConsignmentStatus.DELIVERED &&
    (changes(flags.showAtDelivery, doc.showAtDelivery) ||
      changes(flags.signAtDelivery, doc.signAtDelivery))
  ) {
    throw AppError.conflict('The order is delivered, so its drop-off settings can no longer change');
  }

  const signAtPickup = flags.signAtPickup ?? doc.signAtPickup;
  const signAtDelivery = flags.signAtDelivery ?? doc.signAtDelivery;

  await repo.updateFlags(doc.id, {
    signAtPickup,
    signAtDelivery,
    showAtPickup: signAtPickup || (flags.showAtPickup ?? doc.showAtPickup),
    showAtDelivery: signAtDelivery || (flags.showAtDelivery ?? doc.showAtDelivery),
  });

  return list(consignmentId);
}

/**
 * Remove a document. Row first, then the objects: an orphaned file wastes a few
 * kilobytes, while a row pointing at a deleted object is a dead link on a phone.
 *
 * Its signatures go with it, by cascade, the archived ones included. That is
 * deliberate — a signature on a document nobody can produce any more is not
 * evidence of anything.
 */
export async function remove(consignmentId: string, kind: OrderDocumentKind) {
  const { doc } = await docOr404(consignmentId, kind);

  // Not `doc.signatures`: that holds the current ones only.
  const deleted = await repo.deleteDoc(doc.id);

  const paths = [deleted.path];
  for (const s of deleted.signatures) {
    paths.push(s.signaturePath);
    if (s.signedPath) paths.push(s.signedPath);
  }
  await storage.removeObjects(paths);

  return list(consignmentId);
}

type SignActor = { userId: string | null; driverId: string | null };

/** Whether the order is still this driver's work. */
const holds = (order: repo.OrderState, driverId: string) =>
  order.driverId === driverId && !isClosedOff(order.status);

/**
 * Whether a signature arrives after dispatch took the work back: the order is
 * failed or cancelled, the driver sending it no longer has it, or dispatch ended
 * their visit by moving it back before the stop, or by filling the stop with an
 * earlier signature. The normal case is a phone that was offline while the operator
 * corrected the order.
 *
 * The same judgement as `decide` in pod.rules makes for the proof that follows
 * from the same phone, so the two end up together. `signedAt` is when it was given,
 * for a phone that says so.
 */
function isLate(
  order: repo.OrderState,
  leg: PodLeg,
  actor: SignActor,
  signedAt: Date | undefined,
): boolean {
  if (isClosedOff(order.status)) return true;
  if (actor.driverId === null) return false;
  if (actor.driverId !== order.driverId) return true;

  const [step, arrived] = [stepOf(order.status), stepOf(ARRIVED[leg])];
  if (
    (order.signed || step < arrived) &&
    visitEndedByDispatchAt(order.events, leg, actor.driverId) !== null
  ) {
    return true;
  }
  return (
    signedAt !== undefined &&
    (order.signed || step <= arrived) &&
    overruledSince(order.events, signedAt, order.signed)
  );
}

/**
 * Capture a signature for one document at one stop, and build the signed copy.
 *
 * Ordering matters and is the same everywhere in this codebase: the signature
 * goes to storage, then the row, and only then do we try to stamp. If stamping
 * fails — an encrypted PDF, a WebP original, a file this library cannot parse —
 * the signature is already safe and `signedPath` simply stays null. Losing the
 * stamped copy is an inconvenience; losing the signature a customer stood there
 * and drew is not recoverable.
 *
 * A late signature (see `isLate`) is kept, but archived from the start, so the
 * right person can still sign. It is never refused for what the order looks like
 * now: the phone stops its whole queue on a 409, with the proof waiting behind it.
 *
 * `occurredAt` is when a driver's phone took it, for one it sends once it has signal:
 * that is the time printed on the document. An operator's is not read.
 */
export async function sign(
  consignmentId: string,
  kind: OrderDocumentKind,
  leg: PodLeg,
  file: Express.Multer.File | undefined,
  actor: SignActor,
  signerName: string | null = null,
  occurredAt?: Date,
) {
  if (!file) throw AppError.badRequest('Attach the signature as the "signature" field');

  const { order, doc } = await docOr404(consignmentId, kind);
  const state = await repo.findOrderState(consignmentId, doc.id, leg);
  const { driverId } = actor;
  const tappedAt = driverId ? occurredAt : undefined;
  const late = state !== null && isLate(state, leg, actor, tappedAt);

  const wanted = leg === PodLeg.PICKUP ? doc.signAtPickup : doc.signAtDelivery;
  if (!wanted && !late) {
    throw AppError.conflict(
      `The ${KIND_LABELS[kind]} is not set to be signed at ${leg === PodLeg.PICKUP ? 'pickup' : 'delivery'}`,
    );
  }

  if (!late && doc.signatures.some((s) => s.leg === leg)) {
    throw AppError.conflict(`The ${KIND_LABELS[kind]} has already been signed at this stop`);
  }

  const sniffed = sniffImage(file.buffer);
  if (!sniffed || !SIGNATURE_MIMES.has(sniffed.mime)) {
    throw AppError.badRequest(
      'The signature must be a PNG or JPEG image (its actual contents were checked, not its declared type)',
    );
  }

  const slug = `${SLUGS[kind]}-${leg.toLowerCase()}-signature`;
  const signaturePath = storage.objectPath(consignmentId, slug, sniffed.ext);
  await storage.uploadObject(signaturePath, file.buffer, sniffed.mime);

  const { row, order: now } = await repo.createSignature(
    consignmentId,
    doc.id,
    leg,
    { signaturePath, signatureMime: sniffed.mime, signatureBytes: file.size },
    actor.driverId,
    actor.userId,
    signerName,
    (o) => {
      const tooLate = late || isLate(o, leg, actor, tappedAt);
      if (!driverId || !tappedAt) return { late: tooLate };
      const { events } = o;
      const signedAt = handoverTime({
        occurredAt: tappedAt,
        now: new Date(),
        leg,
        driverId,
        order: o,
        events,
        late: tooLate,
      });
      return { late: tooLate, signedAt };
    },
  );

  // No signed copy: it could be drawn over the next driver's. And a driver who may
  // no longer open the order gets the usual shape without its documents.
  if (row.supersededAt) {
    return actor.driverId && !(now && holds(now, actor.driverId))
      ? { consignmentId, leg: null, documents: [] }
      : list(consignmentId);
  }

  // The signature is safe, so nothing below may fail the request. The phone would
  // send it again, be told "already signed", and hold back the proof behind it.
  try {
    const stamped = await buildSignedCopy(order.clientId, doc, leg, row.capturedAt, {
      signature: file.buffer,
      signatureMime: sniffed.mime,
      signerName,
    });

    if (stamped) {
      const signedPath = storage.objectPath(
        consignmentId,
        `${SLUGS[kind]}-${leg.toLowerCase()}-signed`,
        'pdf',
      );
      await storage.uploadObject(signedPath, stamped, 'application/pdf');
      await repo.setSignedCopy(row.id, {
        signedPath,
        signedMime: 'application/pdf',
        signedBytes: stamped.length,
      });
    }
  } catch (e) {
    console.error('Could not make the signed copy of', KIND_LABELS[kind], 'for', consignmentId, e);
  }

  return list(consignmentId);
}

/** "Dec 12, 2026, 14:05" on the business clock. */
function signedAtText(d: Date): string {
  const p = zonedParts(d);
  return `${formatSignDate(d)}, ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/**
 * The signed copy for one new signature, or null when none can be built.
 *
 * If the customer has a placement template with boxes for this stop, the
 * signature, name, date and time are drawn onto the document's own pages — on top of
 * the copy already signed at the other stop when there is one, so the final
 * document carries both stops. Otherwise, or if placement fails, the old
 * behaviour: the original with a signature page appended. Called after the
 * signature row exists, so a null here costs only the copy, never the signature.
 */
async function buildSignedCopy(
  clientId: string,
  doc: repo.DocumentWithSignatures,
  leg: PodLeg,
  capturedAt: Date,
  sig: { signature: Buffer; signatureMime: string; signerName: string | null },
): Promise<Buffer | null> {
  const kind = doc.kind;

  // A template that cannot be read (lookup failure, unreadable JSON) falls back
  // to the appended page rather than costing the signed copy.
  const fields = await fieldsFor(clientId, kind)
    .then((all) => (all ?? []).filter((f) => f.leg === leg))
    .catch(() => []);

  if (fields.length > 0) {
    const other = doc.signatures.find((s) => s.leg !== leg && s.signedPath);
    const otherCopy = other?.signedPath ? await storage.downloadObject(other.signedPath) : null;
    const base = otherCopy ?? (await storage.downloadObject(doc.path));
    if (base) {
      const placed = await stampPlaced({
        base,
        baseMime: otherCopy ? (other?.signedMime ?? 'application/pdf') : doc.mime,
        signature: sig.signature,
        signatureMime: sig.signatureMime,
        fields,
        signerName: sig.signerName,
        // Separate boxes: customer forms (Purolator's) have separate date and
        // time spaces. Both on the business clock.
        dateText: formatSignDate(capturedAt),
        timeText: formatSignTime(capturedAt),
      });
      if (placed) return placed.pdf;
    }
  }

  const original = await storage.downloadObject(doc.path);
  if (!original) return null;

  const rows: [string, string][] = [];
  if (sig.signerName) rows.push(['Signed by', sig.signerName]);
  rows.push(
    ['Signed at', signedAtText(capturedAt)],
    ['Stop', leg === PodLeg.PICKUP ? 'Pickup' : 'Delivery'],
    ['Document', KIND_LABELS[kind]],
  );

  return stampSigned({
    original,
    originalMime: doc.mime,
    signature: sig.signature,
    signatureMime: sig.signatureMime,
    heading: `${KIND_LABELS[kind].replace(/^./, (c) => c.toUpperCase())} — signed at ${
      leg === PodLeg.PICKUP ? 'pickup' : 'delivery'
    }`,
    rows,
  });
}

/** What one stop's paperwork means for a proof that is being sent for it. */
export interface StopPaperwork {
  /**
   * The documents that need a signature here and have no current one, by name. Naming
   * them is the difference between a driver fixing it and a driver ringing the office.
   *
   * For a driver, one whose signature will come back with the proof is not missing.
   */
  unsigned: string[];
  /** The archived signatures that belong to this driver's proof: they become current with it. */
  returning: string[];
}

/** Read by `pod.service` for every order a proof is sent for, before and while it is stored. */
export async function paperworkFor(
  consignmentIds: readonly string[],
  leg: PodLeg,
  driverId: string | null,
  db?: Prisma.TransactionClient,
): Promise<Map<string, StopPaperwork>> {
  const required = await repo.findRequiredUnsigned(consignmentIds, leg, db);
  const archived = driverId
    ? await repo.findArchivedOfVisit(consignmentIds, leg, driverId, db)
    : [];
  const returningDocs = new Set(archived.map((s) => s.documentId));

  const paperwork = new Map<string, StopPaperwork>(
    consignmentIds.map((id) => [id, { unsigned: [], returning: [] }]),
  );
  for (const doc of required) {
    if (returningDocs.has(doc.id)) continue;
    paperwork.get(doc.consignmentId)!.unsigned.push(KIND_LABELS[doc.kind]);
  }
  for (const s of archived) paperwork.get(s.consignmentId)!.returning.push(s.id);
  return paperwork;
}

/* ------------------------------------------------ release letter (deprecated) */

/**
 * The shape the old `/release-letter` endpoints returned, served from the new
 * table so the deployed driver app and console keep working unchanged.
 *
 * Kept deliberately: breaking a phone build that is already in drivers' hands is
 * not a refactor, it is an outage. Remove once both clients use `/documents`.
 */
export async function releaseLetterCompat(consignmentId: string) {
  const order = await repo.consignmentExists(consignmentId);
  if (!order) throw AppError.notFound('Consignment not found');

  const doc = await repo.findByKind(consignmentId, OrderDocumentKind.RELEASE_LETTER);

  return {
    consignmentId,
    hasReleaseLetter: doc !== null,
    releaseLetterUrl: doc ? await storage.signedUrl(doc.path) : null,
  };
}

export async function putReleaseLetterCompat(
  consignmentId: string,
  file: Express.Multer.File | undefined,
  actorUserId: string | null,
) {
  await put(consignmentId, OrderDocumentKind.RELEASE_LETTER, file, actorUserId);
  return releaseLetterCompat(consignmentId);
}

export async function removeReleaseLetterCompat(consignmentId: string) {
  const doc = await repo.findByKind(consignmentId, OrderDocumentKind.RELEASE_LETTER);
  // The old endpoint was idempotent — removing nothing was a 200, not a 404.
  if (doc) await remove(consignmentId, OrderDocumentKind.RELEASE_LETTER);

  return { consignmentId, hasReleaseLetter: false, releaseLetterUrl: null };
}
