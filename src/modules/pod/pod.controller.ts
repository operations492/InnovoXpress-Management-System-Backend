import type { Request } from 'express';
import type { PodLeg } from '@prisma/client';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/httpError.js';
import * as service from './pod.service.js';

function actorOf(req: Request): service.Actor {
  if (!req.user) throw AppError.unauthorized();
  return { id: req.user.id, email: req.user.email };
}

/** Whose proof it is: the service treats a driver's late proof differently from an operator's. */
function callerOf(req: Request): { role: string; driverId: string | null } {
  if (!req.user) throw AppError.unauthorized();
  return { role: req.user.role, driverId: req.user.driverId ?? null };
}

/** Params are validated (and `leg` uppercased to the enum) before a handler runs. */
function paramsOf(req: Request) {
  return req.params as unknown as { id: string; leg: PodLeg };
}

function filesOf(req: Request) {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const pick = (field: string) => {
    const f = files?.[field]?.[0];
    return f ? { buffer: f.buffer, size: f.size } : undefined;
  };
  return { photo: pick('photo'), signature: pick('signature') };
}

export const capture = asyncHandler(async (req, res) => {
  const { id, leg } = paramsOf(req);
  const idempotencyKey = req.get('Idempotency-Key') ?? undefined;

  const { proof, replayed, savedToHistory } = await service.captureProof(
    id,
    leg,
    filesOf(req),
    req.body,
    actorOf(req),
    idempotencyKey,
    { caller: callerOf(req) },
  );

  // 200 on a replayed retry, 201 on a genuine capture. A proof kept as history is
  // a 201 too: the phone only needs to know that it arrived.
  res
    .status(replayed ? 200 : 201)
    .json(savedToHistory ? { proof, replayed, savedToHistory } : { proof });
});

/*
 * Route Run batch pickup: one signature and one photo for every parcel the driver
 * scanned at a shared pickup. Each order still gets its own proof row; the
 * service decides per order and reports partial success in the body, so this is
 * 200 like the other bulk endpoints.
 *
 * The Idempotency-Key is required here, not optional as on single capture: it is
 * what the batch id and every per-order key are derived from, so a retry from the
 * phone's outbox lands on the same rows instead of failing as ALREADY_PICKED_UP.
 */
export const pickupBatch = asyncHandler(async (req, res) => {
  const idempotencyKey = req.get('Idempotency-Key')?.trim();
  if (!idempotencyKey) throw AppError.badRequest('Idempotency-Key header is required');
  if (!req.user) throw AppError.unauthorized();

  const result = await service.captureBatchPickup(
    req.body,
    filesOf(req),
    {
      actor: actorOf(req),
      role: req.user.role,
      driverId: req.user.driverId ?? null,
    },
    idempotencyKey,
  );

  res.status(200).json(result);
});

export const list = asyncHandler(async (req, res) => {
  const id = (req.params as unknown as { id: string }).id;
  const proof = await service.getProofs(id);

  // Installed driver apps delete their own copy when they see any proof for a stop,
  // so what a correction replaced goes to operators only, under its own key.
  if (callerOf(req).role === 'driver') {
    res.status(200).json({ proof });
    return;
  }

  res.status(200).json({ proof, earlier: await service.getEarlierProofs(id) });
});

export const replace = asyncHandler(async (req, res) => {
  const { id, leg } = paramsOf(req);
  const proof = await service.replaceProofFiles(id, leg, filesOf(req), actorOf(req));
  res.status(200).json({ proof });
});
