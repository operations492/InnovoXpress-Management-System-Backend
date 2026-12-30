import type { Request } from 'express';
import type { SaveLayoutInput } from '../../schemas/dashboard.schema.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/httpError.js';
import * as service from './dashboard.service.js';

function userId(req: Request): string {
  const id = req.user?.id;
  if (!id) throw AppError.unauthorized();
  return id;
}

export const get = asyncHandler(async (_req, res) => {
  const { body, etag } = await service.getDashboard();
  // `no-cache` = keep it, but ask every time. Express answers 304 without a body
  // when the browser already holds this ETag.
  res.status(200).set({ 'Cache-Control': 'private, no-cache', ETag: etag }).type('json').send(body);
});

export const getLayout = asyncHandler(async (req, res) => {
  res.status(200).json(await service.getLayout(userId(req)));
});

export const saveLayout = asyncHandler(async (req, res) => {
  const { widgets } = req.body as SaveLayoutInput;
  res.status(200).json(await service.saveLayout(userId(req), widgets));
});
