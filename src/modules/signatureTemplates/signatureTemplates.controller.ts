import type { Request, Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/httpError.js';
import { KIND_SLUGS } from '../../schemas/orderDoc.schema.js';
import type { PutTemplateInput } from '../../schemas/signatureTemplate.schema.js';
import * as service from './signatureTemplates.service.js';

/**
 * Express 5 types path params as `string | string[]`; the routes validate them
 * with `signatureTemplate.schema.ts` first, so here they are single strings.
 */
function paramsOf(req: Request) {
  return req.params as unknown as { clientId: string; kind: string };
}

function kindOf(req: Request) {
  // Already restricted to the slug set by the schema; this is the lookup.
  return KIND_SLUGS[paramsOf(req).kind]!;
}

function userIdOf(req: Request): string {
  if (!req.user) throw AppError.unauthorized();
  return req.user.id;
}

function send(res: Response, body: unknown) {
  res.status(200).json(body);
}

export const list = asyncHandler(async (req, res) => {
  send(res, await service.list(paramsOf(req).clientId));
});

export const put = asyncHandler(async (req, res) => {
  send(
    res,
    await service.put(paramsOf(req).clientId, kindOf(req), req.body as PutTemplateInput, userIdOf(req)),
  );
});

export const putSample = asyncHandler(async (req, res) => {
  send(res, await service.putSample(paramsOf(req).clientId, kindOf(req), req.file, userIdOf(req)));
});

export const remove = asyncHandler(async (req, res) => {
  await service.remove(paramsOf(req).clientId, kindOf(req));
  res.status(204).end();
});
