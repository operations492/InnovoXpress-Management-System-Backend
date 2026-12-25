import { createHash } from 'node:crypto';
import { PodLeg, type Prisma } from '@prisma/client';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';
/*
 * The paperwork gate. A cross-module read, listed as tolerated in CLAUDE.md: the
 * rule is "this leg's required documents are signed", which only that module can
 * answer, and a copy of the query here would be free to drift away from it.
 */
import * as orderDocs from '../orderDocs/orderDocs.service.js';
import { sniffImage } from '../../utils/imageSniff.js';
import { tapOf, type Tap } from '../../utils/lateTap.js';
import type { PickupBatchBody, PodBody } from '../../schemas/pod.schema.js';
import { dropStopsForOrders } from '../routes/routes.service.js';
import * as repo from './pod.repository.js';
import {
  captureRefusal,
  decide,
  handoverAt,
  lateReason,
  LEG_RULES,
  scanRefusal,
  senderOf,
  type Decision,
  type PodCaller,
  type ProofFacts,
} from './pod.rules.js';
import * as storage from './pod.storage.js';

export interface Actor {
  id: string;
  email: string;
}

export interface IncomingFile {
  buffer: Buffer;
  size: number;
}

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

/** What the rules ask about one stop of these orders. In a transaction, as they are in it. */
async function loadFacts(
  ids: readonly string[],
  leg: PodLeg,
  caller: PodCaller | undefined,
  keyOf: (id: string) => string | undefined,
  db?: Prisma.TransactionClient,
): Promise<Map<string, ProofFacts>> {
  const stops = await repo.loadBatchFacts(ids, leg, keyOf, db);
  const paperwork = await orderDocs.paperworkFor([...stops.keys()], leg, senderOf(caller), db);
  return new Map([...stops].map(([id, stop]) => [id, { ...stop, ...paperwork.get(id)! }]));
}

interface StoredFiles {
  photo: repo.StoredFile;
  signature: repo.StoredFile;
}

/** Validate both images. Before any read or upload: a cheap reject costs nothing. */
function checkFiles(files: { photo?: IncomingFile; signature?: IncomingFile }) {
  return {
    photo: validateImage(files.photo, 'photo', env.POD_MAX_PHOTO_BYTES),
    signature: validateImage(files.signature, 'signature', env.POD_MAX_SIGNATURE_BYTES),
  };
}

/**
 * Upload both files under new names. If the second fails, the first goes too. The
 * folder is the order's id, or the batch's own for a pair that many orders share.
 */
async function storeFiles(
  folder: string,
  leg: PodLeg,
  files: { photo?: IncomingFile; signature?: IncomingFile },
  types: ReturnType<typeof checkFiles>,
): Promise<StoredFiles> {
  const file = (kind: 'photo' | 'signature'): repo.StoredFile => ({
    path: storage.objectPath(folder, leg, kind, types[kind].ext),
    mime: types[kind].mime,
    bytes: files[kind]!.size,
  });
  const stored = { photo: file('photo'), signature: file('signature') };

  try {
    await storage.uploadObject(stored.photo.path, files.photo!.buffer, stored.photo.mime);
    await storage.uploadObject(
      stored.signature.path,
      files.signature!.buffer,
      stored.signature.mime,
    );
  } catch (e) {
    await storage.removeObjects([stored.photo.path, stored.signature.path]);
    throw e;
  }
  return stored;
}

/**
 * Cleanup after a failed write that cannot destroy a proof which was saved after
 * all: a commit whose answer got lost looks like a failure from here. So the rows
 * are read again and only paths no proof points at are removed: no proof of ANY
 * order of the batch, when the files are a batch's. When that cannot be checked,
 * nothing is removed: a stray file is harmless, a proof without its photo is not.
 */
async function removeUnreferenced(owner: repo.FileOwner, stored: StoredFiles | null) {
  if (!stored) return;
  const paths = [stored.photo.path, stored.signature.path];
  const used = await repo.findUsedPaths(owner, paths).catch(() => null);
  if (used) await storage.removeObjects(paths.filter((p) => !used.has(p)));
}

/** Where a proof was taken, as the phone says. Nothing for one that is sent as it is taken. */
function placeOf(tap: Tap | null): Pick<repo.ProofInput, 'fix' | 'liveFixUntil'> {
  if (!tap) return {};
  const { occurredAt, fix } = tap;
  const now = new Date();
  return {
    // As for a ping: a phone's clock can be ahead, and no position is from the future.
    fix: fix && { ...fix, recordedAt: fix.recordedAt > now ? now : fix.recordedAt },
    liveFixUntil: new Date(occurredAt.getTime() + env.POSITION_LIVE_SECONDS * 1000),
  };
}

/** Read, decide and write this many times before asking the phone to come back. */
const MAX_TRIES = 3;

/**
 * Capture proof for one leg and, in the same breath, advance the order.
 *
 * Ordering is deliberate:
 *   1. validate in memory      — cheap rejects before any network cost
 *   2. read and decide         — wrong status / already captured fails here, and a
 *                                driver's late proof finds its place (see `decide`)
 *   3. upload both files       — storage first, so a proof row can never point
 *                                at bytes that were never written
 *   4. one transaction         — CAS the status, insert the proof, write the
 *                                audit event; all three or none
 *   5. decide again            — if the order moved between 2 and 4, with the
 *                                files already uploaded
 *   6. compensate on failure   — best-effort delete of the just-written objects
 *
 * Doing it the other way round (row first, upload second) would allow an order
 * marked DELIVERED whose proof file does not exist. That is the exact failure
 * this feature exists to prevent.
 *
 * `opts.caller` is who sends it; without it the call is treated as an operator's.
 *
 * `savedToHistory` means the proof was kept but does not count for the stop. A
 * driver who may no longer open the order gets no proofs back: the links would be
 * to somebody else's photo.
 */
export async function captureProof(
  consignmentId: string,
  leg: PodLeg,
  files: { photo?: IncomingFile; signature?: IncomingFile },
  body: PodBody,
  actor: Actor,
  idempotencyKey?: string,
  opts: { caller?: PodCaller } = {},
) {
  const { replayed, savedToHistory, mayRead } = await captureLeg(
    consignmentId,
    leg,
    files,
    body,
    actor,
    idempotencyKey,
    opts.caller,
  );
  // The last delivery of a route finishes the route. On a repeat too: the first answer
  // may have been lost before it got this far.
  if (leg === PodLeg.DELIVERY && !savedToHistory) await dropStopsForOrders([consignmentId]);
  return { proof: mayRead ? await getProofs(consignmentId) : [], replayed, savedToHistory };
}

/** `captureProof` without what comes after the write. */
async function captureLeg(
  consignmentId: string,
  leg: PodLeg,
  files: { photo?: IncomingFile; signature?: IncomingFile },
  body: PodBody,
  actor: Actor,
  idempotencyKey: string | undefined,
  caller: PodCaller | undefined,
): Promise<{ replayed: boolean; savedToHistory: boolean; mayRead: boolean }> {
  const types = checkFiles(files);
  const tap = tapOf(body, caller?.role ?? '');

  let stored: StoredFiles | null = null;
  try {
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      const facts = await loadFacts([consignmentId], leg, caller, () => idempotencyKey);
      const decision = decide(facts.get(consignmentId), leg, caller, tap);
      if (decision instanceof AppError) throw decision;
      const { action, mayRead } = decision;

      if (action === 'REPLAY') {
        // Another copy of this send landed while this one was uploading.
        await removeUnreferenced({ consignmentId }, stored);
        const savedToHistory = decision.facts.stored === 'HISTORY';
        return { replayed: true, savedToHistory, mayRead };
      }
      if (action === 'CAPTURE') {
        // Before anything is uploaded, so a refusal costs a message and leaves no
        // orphaned objects in storage.
        const refused = captureRefusal(decision.facts, leg, body.scanCode);
        // Only a batch names the other reasons; here they have always been a CONFLICT.
        if (refused?.code === 'SCAN_MISMATCH') throw refused;
        if (refused) throw AppError.conflict(refused.message);
      }

      stored ??= await storeFiles(consignmentId, leg, files, types);

      const proof: repo.ProofInput = {
        consignmentId,
        leg,
        ...stored,
        signedByName: body.signedByName,
        itemCount: body.itemCount,
        // A driver's proof is theirs, with their position on it, whoever has the
        // order now. An operator may name the driver they are standing in for.
        driverId:
          decision.driverId ?? body.capturedByDriverId ?? decision.facts.order.driverId!,
        ...placeOf(tap),
        actorId: actor.id,
        idempotencyKey,
        scanCode: body.scanCode ?? null,
        scanMethod: body.scanMethod ?? null,
      };
      const written = await writeDecision(decision, proof, actor, body.note, tap);
      if (written) return { replayed: false, savedToHistory: action === 'HISTORY', mayRead };
    }

    // Not a 409: the phone would take that for a refusal.
    throw new AppError(
      503,
      'ORDER_BUSY',
      'The order kept changing while the proof was being saved, please retry',
    );
  } catch (e) {
    await removeUnreferenced({ consignmentId }, stored);
    throw e;
  }
}

const captureNote = (leg: PodLeg) => `${LEG_RULES[leg].label} proof captured`;

/** Write what `decide` settled on. False = the order changed meanwhile; decide again. */
async function writeDecision(
  decision: Decision,
  proof: repo.ProofInput,
  actor: Actor,
  note: string | undefined,
  tap: Tap | null,
): Promise<boolean> {
  const { action, facts, driverId, holdsOrder } = decision;
  const { from, to, stamp } = LEG_RULES[proof.leg];
  const seen = { status: facts.order.status, driverId: facts.order.driverId };
  const capturedAt = handoverAt(decision, proof.leg, proof.driverId, new Date(), tap);
  const timeKnown = tap !== null;

  if (action === 'HISTORY') {
    const driver = await repo.findDriverName(proof.driverId);
    return repo.saveProofToHistoryTx({
      ...proof,
      seen,
      reason: lateReason(driver?.name),
      capturedAt,
      timeKnown,
      archiveCurrent: holdsOrder,
    });
  }

  const signatureIds = facts.returning;
  if (action === 'ATTACH') {
    return repo.attachProofTx({ ...proof, signatureIds, seen, capturedAt, timeKnown });
  }
  return repo.captureProofTx({
    ...proof,
    signatureIds,
    from,
    to,
    stamp,
    actorEmail: actor.email,
    note: note ?? captureNote(proof.leg),
    // Without a tap the database's own clock says when, as it always has.
    at: tap ? capturedAt : undefined,
    heldBy: driverId ?? undefined,
  });
}

export interface BatchCaller extends PodCaller {
  actor: Actor;
}

/** An order as the answer names it. Neither number for one that is not the caller's. */
interface BatchOrder {
  id: string;
  orderNo: string | null;
  clientReference: string | null;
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
 * photo, stored once, and every scanned order becomes PICKED_UP with its own proof
 * row pointing at them.
 *
 * Partial success, like bulk assign: each order is judged on its own, and a refusal
 * lands in `failed[]` without stopping the rest. A failure that is not a rule
 * (storage down, database error) saves nothing and propagates as a 5xx, on which the
 * phone sends the batch again; an order in `failed[]` it deletes. Each proof carries
 * `<key>:<consignmentId>`, so a repeat with the same Idempotency-Key replays the
 * orders already stored, whichever they are, and carries on with the others.
 *
 * Judged twice: before the upload, so a request that is all repeats and refusals
 * stores nothing, and again with the orders locked, because the upload takes seconds
 * and dispatch may have changed one meanwhile. That one is then judged like any late
 * proof (see `decide`): attached, it is in `pickedUp`; kept only as history, it is in
 * `savedToHistory`, which is not a refusal and needs nothing from the driver.
 *
 * Ownership is judged here too — the single POD route gets it from middleware, but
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
  const types = checkFiles(files);

  const leg = PodLeg.PICKUP;
  const batchId = batchIdFor(idempotencyKey);
  const actorId = caller.actor.id;
  const sent = new Map(input.orders.map((o) => [o.consignmentId, o]));
  const ids = [...sent.keys()];
  const keyOf = (id: string) => `${idempotencyKey}:${id}`;
  const tap = tapOf(input, caller.role);
  const place = placeOf(tap);
  const senderId = senderOf(caller);
  const sender = senderId ? await repo.findDriverName(senderId) : null;

  const judge = (facts: Map<string, ProofFacts>, now: Date) => {
    const rows: repo.BatchRow[] = [];
    const pickedUp: (BatchOrder & { replayed: boolean })[] = [];
    const savedToHistory: BatchOrder[] = [];
    const failed: (BatchOrder & { code: string; message: string })[] = [];

    for (const [id, scanned] of sent) {
      const decision = decide(facts.get(id), leg, caller, tap);
      if (decision instanceof AppError) {
        const { code, message } = decision;
        failed.push({ id, orderNo: null, clientReference: null, code, message });
        continue;
      }
      const { action, facts: stop, driverId, holdsOrder } = decision;
      const { orderNo, clientReference, status } = stop.order;
      const order: BatchOrder = { id, orderNo, clientReference };

      if (action === 'REPLAY') {
        // The first answer may never have arrived, so this one must say the same: a driver
        // told that a cancelled order is picked up drives off with the parcel.
        if (stop.stored === 'HISTORY') savedToHistory.push(order);
        else pickedUp.push({ ...order, replayed: true });
        continue;
      }
      if (action === 'CAPTURE') {
        // The parcel first: with the wrong one in hand nothing else matters yet.
        const refused = scanRefusal(stop, scanned.scanCode) ?? captureRefusal(stop, leg);
        if (refused) {
          failed.push({ ...order, code: refused.code, message: refused.message });
          continue;
        }
      }

      const proofDriverId = driverId ?? stop.order.driverId!;
      rows.push({
        action,
        consignmentId: id,
        leg,
        from: status,
        driverId: proofDriverId,
        ...place,
        actorId,
        signedByName: input.signedByName,
        itemCount: scanned.itemCount,
        idempotencyKey: keyOf(id),
        scanCode: scanned.scanCode,
        scanMethod: scanned.scanMethod,
        batchId,
        capturedAt: handoverAt(decision, leg, proofDriverId, now, tap),
        timeKnown: tap !== null,
        signatureIds: stop.returning,
        archiveCurrent: holdsOrder,
        note: scanned.note ?? input.note ?? captureNote(leg),
        reason: lateReason(sender?.name),
      });
      if (action === 'HISTORY') savedToHistory.push(order);
      else pickedUp.push({ ...order, replayed: false });
    }

    const counts = { requested: ids.length, pickedUp: pickedUp.length, failed: failed.length };
    return { rows, answer: { batchId, pickedUp, savedToHistory, failed, counts } };
  };

  const first = judge(await loadFacts(ids, leg, caller, keyOf), new Date());
  if (first.rows.length === 0) return first.answer;

  const stored = await storeFiles(`batch-${batchId}`, leg, files, types);
  try {
    const { answer, written } = await repo.captureBatchTx({
      ids,
      leg,
      ...stored,
      actorId,
      actorEmail: caller.actor.email,
      judge: async (tx, at) => judge(await loadFacts(ids, leg, caller, keyOf, tx), at),
    });
    // Another copy of this send landed meanwhile, or no order takes a proof any more.
    if (written === 0) await removeUnreferenced({ batchId }, stored);
    return answer;
  } catch (e) {
    await removeUnreferenced({ batchId }, stored);
    throw e;
  }
}

type ProofRow = Awaited<ReturnType<typeof repo.listProofs>>[number];

/** What the current and the earlier proofs both show: who, when, where, and the files. */
async function proofFields(p: ProofRow) {
  return {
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
    // app did not scan.
    scanCode: p.scanCode,
    scanMethod: p.scanMethod,
    expiresInSeconds: env.POD_SIGNED_URL_TTL,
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
      ...(await proofFields(p)),
      replacedAt: p.replacedAt,
      // Set when one signature covered several orders, with how many proofs share it.
      batch: p.batchId ? { id: p.batchId, size: batchSizes.get(p.batchId) ?? 1 } : null,
    })),
  );
}

/**
 * The proofs that no longer count, newest first, each with why. Operators only:
 * an installed driver app that sees any proof for a stop deletes its own copy.
 */
export async function getEarlierProofs(consignmentId: string) {
  const proofs = await repo.listEarlierProofs(consignmentId);
  return Promise.all(
    proofs.map(async (p) => ({
      id: p.id,
      ...(await proofFields(p)),
      supersededAt: p.supersededAt,
      supersededReason: p.supersededReason,
      // It came too late to be the proof of the stop. "Use the earlier proof" never
      // takes one of these from a driver other than the one the order ends up with.
      neverCounted: p.lateAs === 'HISTORY',
    })),
  );
}

/**
 * Replace the files on an existing proof — a blurry photo, a mis-tapped
 * signature. Admin only.
 *
 * Points the current proof at the new files and updates the metadata, but
 * deliberately does NOT touch the status and does NOT insert a second proof row.
 * The files it replaces stay in storage under their own names: after a batch pickup
 * the other orders still show them.
 */
export async function replaceProofFiles(
  consignmentId: string,
  leg: PodLeg,
  files: { photo?: IncomingFile; signature?: IncomingFile },
  actor: Actor,
) {
  const existing = await repo.findProof(consignmentId, leg);
  if (!existing) throw AppError.notFound('No proof has been captured for this leg');

  const stored = await storeFiles(consignmentId, leg, files, checkFiles(files));
  try {
    await repo.replaceProofFiles(existing.id, stored.photo, stored.signature, actor.id);
  } catch (e) {
    await removeUnreferenced({ consignmentId }, stored);
    throw e;
  }

  return getProofs(consignmentId);
}
