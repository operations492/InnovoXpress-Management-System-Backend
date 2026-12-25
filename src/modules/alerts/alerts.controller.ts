import type { Request, Response } from 'express';
import { AppError } from '../../utils/httpError.js';
import * as service from './alerts.service.js';
import type { DismissAlertInput, SnoozeAlertInput } from '../../schemas/alert.schema.js';

/* HTTP in, plain arguments out. No business rules here. */

function actor(req: Request): string {
  const id = req.user?.id;
  if (!id) throw AppError.unauthorized();
  return id;
}

export async function list(_req: Request, res: Response) {
  res.status(200).json(await service.list());
}

export async function updates(_req: Request, res: Response) {
  res.status(200).json(await service.updates());
}

export async function claim(req: Request, res: Response) {
  res.status(200).json(await service.claim(String(req.params.id), actor(req)));
}

export async function snooze(req: Request, res: Response) {
  const body = req.body as SnoozeAlertInput;
  res.status(200).json(await service.snooze(String(req.params.id), body.minutes, actor(req)));
}

export async function dismiss(req: Request, res: Response) {
  const body = req.body as DismissAlertInput;
  res.status(200).json(await service.dismiss(String(req.params.id), body.reason, actor(req)));
}

export async function check(_req: Request, res: Response) {
  res.status(200).json(await service.check());
}

export async function consignmentEvents(req: Request, res: Response) {
  res.status(200).json(await service.consignmentEvents(String(req.params.id)));
}
