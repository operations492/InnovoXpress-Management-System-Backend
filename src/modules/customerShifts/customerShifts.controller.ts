import type { Request } from 'express';
import type {
  AddShiftInput,
  AskShiftInput,
  CorrectShiftInput,
  ShiftHistoryQuery,
  ShiftTapInput,
} from '../../schemas/customerShift.schema.js';
import { getValidatedQuery } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as service from './customerShifts.service.js';

/* Customer shifts — handlers only: read the request, call the service, send the result. */

const actorOf = (req: Request): service.Actor => ({
  userId: req.user!.id,
  email: req.user!.email,
  role: req.user!.role,
  driverId: req.user!.driverId ?? null,
});
const idOf = (req: Request) => req.params.id as string;

// Operators and admins
export const live = asyncHandler(async (_req, res) => {
  res.json(await service.live());
});
export const history = asyncHandler(async (req, res) => {
  res.json(await service.history(getValidatedQuery<ShiftHistoryQuery>(req)));
});
export const customers = asyncHandler(async (_req, res) => {
  res.json(await service.customers());
});
export const detail = asyncHandler(async (req, res) => {
  res.json(await service.detail(idOf(req), actorOf(req)));
});
export const ask = asyncHandler(async (req, res) => {
  res.status(201).json(await service.ask(req.body as AskShiftInput, actorOf(req)));
});
export const add = asyncHandler(async (req, res) => {
  res.status(201).json(await service.add(req.body as AddShiftInput, actorOf(req)));
});
export const approve = asyncHandler(async (req, res) => {
  res.json(await service.approve(idOf(req), actorOf(req)));
});
export const refuse = asyncHandler(async (req, res) => {
  res.json(await service.refuse(idOf(req), req.body.reason, actorOf(req)));
});
export const cancel = asyncHandler(async (req, res) => {
  res.json(await service.cancel(idOf(req), req.body.reason, actorOf(req)));
});
export const remind = asyncHandler(async (req, res) => {
  res.json(await service.remind(idOf(req), actorOf(req)));
});
export const start = asyncHandler(async (req, res) => {
  res.json(await service.start(idOf(req), req.body, actorOf(req)));
});
export const end = asyncHandler(async (req, res) => {
  res.json(await service.end(idOf(req), req.body, actorOf(req)));
});
export const correct = asyncHandler(async (req, res) => {
  res.json(await service.correct(idOf(req), req.body as CorrectShiftInput, actorOf(req)));
});
export const reopen = asyncHandler(async (req, res) => {
  res.json(await service.reopen(idOf(req), req.body.reason, actorOf(req)));
});
export const resolveIssue = asyncHandler(async (req, res) => {
  res.json(await service.resolveIssue(idOf(req), req.body, actorOf(req)));
});

// The driver app
export const mine = asyncHandler(async (req, res) => {
  res.json(await service.mine(actorOf(req)));
});
export const request = asyncHandler(async (req, res) => {
  const result = await service.request(req.body, actorOf(req));
  res.status(result.outcome === 'done' ? 201 : 200).json(result);
});
export const accept = asyncHandler(async (req, res) => {
  res.json(await service.accept(idOf(req), actorOf(req)));
});
export const decline = asyncHandler(async (req, res) => {
  res.json(await service.decline(idOf(req), req.body.reason, actorOf(req)));
});
export const withdraw = asyncHandler(async (req, res) => {
  res.json(await service.withdraw(idOf(req), req.body.reason, actorOf(req)));
});
export const startMine = asyncHandler(async (req, res) => {
  res.json(await service.startMine(idOf(req), req.body as ShiftTapInput, actorOf(req)));
});
export const endMine = asyncHandler(async (req, res) => {
  res.json(await service.endMine(idOf(req), req.body as ShiftTapInput, actorOf(req)));
});
export const report = asyncHandler(async (req, res) => {
  res.json(await service.report(idOf(req), req.body.text, actorOf(req)));
});
