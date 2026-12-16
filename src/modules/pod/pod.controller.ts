import type { Request } from 'express';
import type { PodLeg } from '@prisma/client';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/httpError.js';
import * as service from './pod.service.js';

function actorOf(req: Request): service.Actor {
  if (!req.user) throw AppError.unauthorized();
  return { id: req.user.id, email: req.user.email };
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

  const { proof, replayed } = await service.captureProof(
    id,
    leg,
    filesOf(req),
    req.body,
    actorOf(req),
    idempotencyKey,
  );

  // 200 on a replayed retry, 201 on a genuine capture.
  res.status(replayed ? 200 : 201).json({ proof });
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
  res.status(200).json({ proof: await service.getProofs(id) });
});

export const replace = asyncHandler(async (req, res) => {
  const { id, leg } = paramsOf(req);
  const proof = await service.replaceProofFiles(id, leg, filesOf(req), actorOf(req));
  res.status(200).json({ proof });
});
