import { createHash } from 'node:crypto';
import { ConsignmentStatus, PodLeg } from '@prisma/client';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';
/*
 * The paperwork gate. A cross-module read, listed as tolerated in CLAUDE.md: the
 * rule is "this leg's required documents are signed", which only that module can
 * answer, and a copy of the query here would be free to drift away from it.
 */
import * as orderDocs from '../orderDocs/orderDocs.service.js';
import { sniffImage } from '../../utils/imageSniff.js';
import { STATUS_LABELS } from '../../constants/enums.js';
import { canTransition } from '../../constants/statusFlow.js';
import { matchScan, pieceCount, type ScanKeys } from '../../utils/scanMatch.js';
import type { PickupBatchBody, PodBody } from '../../schemas/pod.schema.js';
import * as repo from './pod.repository.js';
import * as storage from './pod.storage.js';

export interface Actor {
  id: string;
  email: string;
}

export interface IncomingFile {
  buffer: Buffer;
  size: number;
}

/**
 * Each leg closes one half of the job, and each has exactly one status it may be
 * captured from. Capturing proof at the wrong moment is a 409, not a silent
 * overwrite.
 */
const LEG_RULES = {
  [PodLeg.PICKUP]: {
    from: ConsignmentStatus.AT_PICKUP,
    to: ConsignmentStatus.PICKED_UP,
    stamp: 'pickedUpAt' as const,
    label: 'pickup',
  },
  [PodLeg.DELIVERY]: {
    from: ConsignmentStatus.AT_DELIVERY,
    to: ConsignmentStatus.DELIVERED,
    stamp: 'deliveredAt' as const,
    label: 'delivery',
  },
};

function validateImage(
  file: IncomingFile | undefined,
  field: 'photo' | 'signature',
  maxBytes: number,
) {
  if (!file) throw AppError.badRequest(`A ${field} is required`);
  if (file.size === 0) throw AppError.badRequest(`The ${field} file is empty`);
  if (file.size > maxBytes) {
    throw new AppError(
      413,
      'PAYLOAD_TOO_LARGE',
      `The ${field} is ${(file.size / 1_048_576).toFixed(1)}MB, over the ${(
        maxBytes / 1_048_576
      ).toFixed(1)}MB limit`,
    );
  }

  const sniffed = sniffImage(file.buffer);
  if (!sniffed) {
    throw AppError.badRequest(
      `The ${field} is not a JPEG, PNG or WebP image (its actual contents were checked, not its declared type)`,
    );
  }
  return sniffed;
}

type ScanKeyRow = NonNullable<Awaited<ReturnType<typeof repo.findScanKeys>>>;

/** The codes that belong to one order, in the shape `matchScan` reads. */
function scanKeysOf(row: ScanKeyRow): ScanKeys {
  return {
    orderNo: row.orderNo,
    pieces: pieceCount(row),
    clientReference: row.clientReference,
    itemCodes: row.items.map((i) => i.barcode),
  };
}

function scanMismatch(orderNo: string) {
  return new AppError(409, 'SCAN_MISMATCH', `That barcode does not belong to ${orderNo}`);
}

/**
 * Cleanup after a failed capture that cannot destroy a proof which won a race.
 *
 * Object paths are deterministic (`<id>/<leg>/photo.<ext>`) and uploads upsert,
 * so when two captures of the same leg overlap — a retried batch catching up
 * with the original still running, a double send — the loser's paths can be
 * the very objects the winner's committed row points at. Deleting them blindly
 * would leave a PICKED_UP or DELIVERED order whose proof files are gone. So the
 * row is re-read and only paths no committed proof references are removed.
 * Returns that row so the caller can recognise its own replay.
 */
async function removeUnreferenced(consignmentId: string, leg: PodLeg, paths: string[]) {
  const committed = await repo.findProof(consignmentId, leg).catch(() => null);
  await storage.removeObjects(
    paths.filter((p) => p !== committed?.photoPath && p !== committed?.signaturePath),
  );
  return committed;
}

/**
 * Capture proof for one leg and, in the same breath, advance the order.
 *
 * Ordering is deliberate:
 *   1. validate in memory      — cheap rejects before any network cost
 *   2. pre-flight read         — wrong status / already captured fails here
 *   3. upload both files       — storage first, so a proof row can never point
 *                                at bytes that were never written
 *   4. one transaction         — CAS the status, insert the proof, write the
 *                                audit event; all three or none
 *   5. compensate on failure   — best-effort delete of the just-written objects
 *
 * Doing it the other way round (row first, upload second) would allow an order
 * marked DELIVERED whose proof file does not exist. That is the exact failure
 * this feature exists to prevent.
 *
 * `opts.batchId` tags the proof as one of several a batch pickup wrote under a
 * single signature; a single capture leaves it null.
 */
export async function captureProof(
  consignmentId: string,
  leg: PodLeg,
  files: { photo?: IncomingFile; signature?: IncomingFile },
  body: PodBody,
  actor: Actor,
  idempotencyKey?: string,
  opts: { batchId?: string } = {},
) {
  const { replayed } = await captureLeg(consignmentId, leg, files, body, actor, idempotencyKey, opts);
  return { proof: await getProofs(consignmentId), replayed };
}

/**
 * `captureProof` without the read-back. The batch pickup calls this directly so
 * twenty-five orders do not mint fifty signed links nobody will open.
 */
async function captureLeg(
  consignmentId: string,
  leg: PodLeg,
  files: { photo?: IncomingFile; signature?: IncomingFile },
  body: PodBody,
  actor: Actor,
  idempotencyKey: string | undefined,
  opts: { batchId?: string },
): Promise<{ replayed: boolean }> {
  const rule = LEG_RULES[leg];

  const photo = validateImage(files.photo, 'photo', env.POD_MAX_PHOTO_BYTES);
  const signature = validateImage(files.signature, 'signature', env.POD_MAX_SIGNATURE_BYTES);

  const consignment = await repo.findConsignmentForPod(consignmentId);
  if (!consignment) throw AppError.notFound('Consignment not found');

  const existingProof = await repo.findProof(consignmentId, leg);

  if (existingProof) {
    // A retry of a request whose response was lost should not look like a
    // conflict — that is the normal case on a phone with poor signal.
    if (idempotencyKey && existingProof.idempotencyKey === idempotencyKey) {
      return { replayed: true };
    }
    throw AppError.conflict(`The ${rule.label} proof has already been captured`);
  }

  if (consignment.status !== rule.from) {
    throw AppError.conflict(
      `${rule.label === 'pickup' ? 'Pickup' : 'Delivery'} proof can only be captured when the order is ` +
        `${STATUS_LABELS[rule.from]} — it is currently ${STATUS_LABELS[consignment.status]}`,
    );
  }

  if (!consignment.driverId) {
    throw AppError.conflict('The order has no driver, so nobody can capture proof for it');
  }

  if (!canTransition(consignment.status, rule.to, 'POD')) {
    throw AppError.conflict('That status change is not allowed');
  }

  /*
   * Scan check. When the app says which barcode it read, that barcode must
   * belong to this order — a parcel from another order is exactly what the scan
   * exists to catch. Optional: an app that sends no code is not checked.
   * Before any upload, like every other refusal here.
   */
  if (body.scanCode) {
    const keys = await repo.findScanKeys(consignmentId);
    if (!keys) throw AppError.notFound('Consignment not found');
    if (!matchScan(body.scanCode, scanKeysOf(keys))) throw scanMismatch(keys.orderNo);
  }

  /*
   * Paperwork gate. A document the operator marked "sign at this stop" must have
   * its signature before the leg may be closed - that flag is a rule, not a hint.
   *
   * Checked here, after the status guards and before anything is uploaded, so a
   * refusal costs a message and leaves no orphaned objects in storage.
   *
   * There is deliberately NO waive path: clearing the requirement is an operator
   * action on the document itself, which leaves a record of who decided the stop
   * could go unsigned. The cost is real and was accepted - a driver whose
   * signature pad is dead cannot close the stop until dispatch clears the flag.
   */
  const unsigned = await orderDocs.blockingDocuments(consignmentId, leg);
  if (unsigned.length) {
    throw AppError.conflict(
      `The ${unsigned.join(' and ')} must be signed at this stop before proof can be captured`,
    );
  }

  const photoPath = storage.objectPath(consignmentId, leg, 'photo', photo.ext);
  const signaturePath = storage.objectPath(consignmentId, leg, 'signature', signature.ext);

  await storage.uploadObject(photoPath, files.photo!.buffer, photo.mime);
  try {
    await storage.uploadObject(signaturePath, files.signature!.buffer, signature.mime);
  } catch (e) {
    await removeUnreferenced(consignmentId, leg, [photoPath]);
    throw e;
  }

  try {
    await repo.captureProofTx({
      consignmentId,
      leg,
      from: rule.from,
      to: rule.to,
      stamp: rule.stamp,
      photo: { path: photoPath, mime: photo.mime, bytes: files.photo!.size },
      signature: { path: signaturePath, mime: signature.mime, bytes: files.signature!.size },
      signedByName: body.signedByName,
      itemCount: body.itemCount,
      driverId: body.capturedByDriverId ?? consignment.driverId,
      actorId: actor.id,
      actorEmail: actor.email,
      note: body.note ?? `${rule.label === 'pickup' ? 'Pickup' : 'Delivery'} proof captured`,
      idempotencyKey,
      scanCode: body.scanCode ?? null,
      scanMethod: body.scanMethod ?? null,
      batchId: opts.batchId ?? null,
    });
  } catch (e) {
    // The status did not move for this request, so its objects belong to
    // nothing — unless an overlapping capture of the same leg committed onto the
    // same paths, in which case they are that proof's evidence and stay.
    const raced = await removeUnreferenced(consignmentId, leg, [photoPath, signaturePath]);

    // An overlapping attempt with the same key committed first (a retry whose
    // original was still running). Whichever way this one lost — the status CAS
    // or the one-proof-per-leg unique index — that is a replay, not a failure.
    if (idempotencyKey && raced?.idempotencyKey === idempotencyKey) {
      return { replayed: true };
    }
    throw e;
  }

  return { replayed: false };
}

/* ------------------------------------------------------------- batch pickup */

export interface BatchCaller {
  actor: Actor;
  role: string;
  driverId: string | null;
}

interface BatchFailure {
  id: string;
  orderNo: string | null;
  code: string;
  message: string;
}

/**
 * A stable UUID for one batch, derived from its idempotency key so a retry of
 * a lost response tags its proofs with the same batch as the first attempt.
 * The hash's version and variant nibbles are set (8 = custom, RFC 9562) so it
 * is a well-formed UUID to any validator, not just to Postgres.
 */
function batchIdFor(idempotencyKey: string): string {
  const h = createHash('sha256').update(idempotencyKey).digest('hex');
  const variant = ((parseInt(h.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    `8${h.slice(13, 16)}`,
    `${variant}${h.slice(17, 20)}`,
    h.slice(20, 32),
  ].join('-');
}

/**
 * One shared pickup for many orders: one shipper name, ONE signature and ONE
 * photo, and every scanned order becomes PICKED_UP with its own proof row and
 * its own copy of both files (so each order's proof stands alone, exactly as a
 * single capture would have left it).
 *
 * Partial success, like bulk assign: each order is checked and captured in
 * turn, and a refusal lands in `failed[]` without stopping the rest. A failure
 * that is not a rule (storage down, database error) stops the batch and
 * propagates; a retry with the same Idempotency-Key replays the orders already
 * done (each proof carries `<key>:<consignmentId>`) and carries on.
 *
 * Ownership is checked here — the single POD route gets it from middleware, but
 * a batch names its orders in the body. A driver gets the same FORBIDDEN for an
 * order that is not theirs and one that does not exist, so ids cannot be probed.
 */
export async function captureBatchPickup(
  input: PickupBatchBody,
  files: { photo?: IncomingFile; signature?: IncomingFile },
  caller: BatchCaller,
  idempotencyKey: string,
) {
  // A missing or broken file is a 400 for the whole request, as for one order.
  validateImage(files.photo, 'photo', env.POD_MAX_PHOTO_BYTES);
  validateImage(files.signature, 'signature', env.POD_MAX_SIGNATURE_BYTES);

  const batchId = batchIdFor(idempotencyKey);
  const isDriver = caller.role === 'driver';

  const pickedUp: { id: string; orderNo: string | null; replayed: boolean }[] = [];
  const failed: BatchFailure[] = [];
  const seen = new Set<string>();

  for (const order of input.orders) {
    const id = order.consignmentId;
    if (seen.has(id)) continue; // the schema refuses duplicates; belt and braces
    seen.add(id);

    let orderNo: string | null = null;
    const fail = (code: string, message: string) => failed.push({ id, orderNo, code, message });

    const consignment = await repo.findConsignmentForPod(id);
    if (isDriver && (!consignment || !caller.driverId || consignment.driverId !== caller.driverId)) {
      fail('FORBIDDEN', 'This consignment is not assigned to you');
      continue;
    }
    if (!consignment) {
      fail('NOT_FOUND', 'Consignment not found');
      continue;
    }

    const keys = await repo.findScanKeys(id);
    if (!keys) {
      fail('NOT_FOUND', 'Consignment not found');
      continue;
    }
    orderNo = keys.orderNo;

    if (!matchScan(order.scanCode, scanKeysOf(keys))) {
      const e = scanMismatch(keys.orderNo);
      fail(e.code, e.message);
      continue;
    }

    const key = `${idempotencyKey}:${id}`;
    const existing = await repo.findProof(id, PodLeg.PICKUP);
    const replay = existing?.idempotencyKey === key;

    if (existing && !replay) {
      fail('ALREADY_PICKED_UP', 'The pickup proof has already been captured');
      continue;
    }

    if (!replay) {
      if (consignment.status !== ConsignmentStatus.AT_PICKUP) {
        fail(
          'WRONG_STATUS',
          `Pickup proof can only be captured when the order is ${STATUS_LABELS[ConsignmentStatus.AT_PICKUP]}` +
            ` — it is currently ${STATUS_LABELS[consignment.status]}`,
        );
        continue;
      }

      // The paperwork gate, asked up front so the refusal can carry its own code.
      // captureProof asks again; the answer is the same.
      const unsigned = await orderDocs.blockingDocuments(id, PodLeg.PICKUP);
      if (unsigned.length) {
        fail(
          'DOCUMENTS_UNSIGNED',
          `The ${unsigned.join(' and ')} must be signed at this stop before proof can be captured`,
        );
        continue;
      }
    }

    try {
      const { replayed } = await captureLeg(
        id,
        PodLeg.PICKUP,
        files,
        {
          signedByName: input.signedByName,
          itemCount: order.itemCount,
          note: order.note ?? input.note,
          scanCode: order.scanCode,
          scanMethod: order.scanMethod,
        },
        caller.actor,
        key,
        { batchId },
      );
      pickedUp.push({ id, orderNo, replayed });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      fail(e.code, e.message);
    }
  }

  return {
    batchId,
    pickedUp,
    failed,
    counts: {
      requested: seen.size,
      pickedUp: pickedUp.length,
      failed: failed.length,
    },
  };
}

/** Both legs with time-limited links. Capturing proof nobody can retrieve is pointless. */
export async function getProofs(consignmentId: string) {
  const consignment = await repo.consignmentExists(consignmentId);
  if (!consignment) throw AppError.notFound('Consignment not found');

  const proofs = await repo.listProofs(consignmentId);
  const batchSizes = await repo.countProofsByBatch([
    ...new Set(proofs.flatMap((p) => (p.batchId ? [p.batchId] : []))),
  ]);

  return Promise.all(
    proofs.map(async (p) => ({
      leg: p.leg,
      capturedAt: p.capturedAt,
      signedByName: p.signedByName,
      itemCount: p.itemCount,
      capturedByDriver: p.capturedByDriver,
      photo: {
        mime: p.photoMime,
        bytes: p.photoBytes,
        url: await storage.signedUrl(p.photoPath),
      },
      signature: {
        mime: p.signatureMime,
        bytes: p.signatureBytes,
        url: await storage.signedUrl(p.signaturePath),
      },
      replacedAt: p.replacedAt,
      // Where the driver was, snapshotted from driver_positions at capture.
      // fixAt is the device's fix time, not the capture time, so a stale
      // position can be told apart from a fresh one. Null when no fix existed.
      gps:
        p.podLat != null && p.podLng != null
          ? {
              lat: p.podLat,
              lng: p.podLng,
              accuracyM: p.podAccuracyM,
              fixAt: p.podFixAt?.toISOString() ?? null,
            }
          : null,
      // The barcode read at the handover ('SCANNED' or 'KEYED'); null when the
      // app did not scan. `batch` is set when one signature covered several
      // orders, with how many proofs share it.
      scanCode: p.scanCode,
      scanMethod: p.scanMethod,
      batch: p.batchId ? { id: p.batchId, size: batchSizes.get(p.batchId) ?? 1 } : null,
      expiresInSeconds: env.POD_SIGNED_URL_TTL,
    })),
  );
}

/**
 * Replace the files on an existing proof — a blurry photo, a mis-tapped
 * signature. Admin only.
 *
 * Overwrites the objects and updates the metadata, but deliberately does NOT
 * touch the status and does NOT insert a second proof row: the chain stays
 * forward-only and the one-proof-per-leg rule holds. Without this, the absence
 * of any exception state would make a bad photo permanently unfixable.
 */
export async function replaceProofFiles(
  consignmentId: string,
  leg: PodLeg,
  files: { photo?: IncomingFile; signature?: IncomingFile },
  actor: Actor,
) {
  const existing = await repo.findProof(consignmentId, leg);
  if (!existing) throw AppError.notFound('No proof has been captured for this leg');

  const photo = validateImage(files.photo, 'photo', env.POD_MAX_PHOTO_BYTES);
  const signature = validateImage(files.signature, 'signature', env.POD_MAX_SIGNATURE_BYTES);

  const photoPath = storage.objectPath(consignmentId, leg, 'photo', photo.ext);
  const signaturePath = storage.objectPath(consignmentId, leg, 'signature', signature.ext);

  await storage.uploadObject(photoPath, files.photo!.buffer, photo.mime);
  await storage.uploadObject(signaturePath, files.signature!.buffer, signature.mime);

  await repo.replaceProofFiles(
    consignmentId,
    leg,
    { path: photoPath, mime: photo.mime, bytes: files.photo!.size },
    { path: signaturePath, mime: signature.mime, bytes: files.signature!.size },
    actor.id,
  );

  return getProofs(consignmentId);
}
