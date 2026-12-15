import type { Request } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { getValidatedQuery } from '../../middleware/validate.js';
import type {
  CreateNoteInput,
  ListNotesQuery,
  ResolveNoteInput,
  RetractNoteInput,
  WithdrawNoteInput,
} from '../../schemas/consignmentNote.schema.js';
import * as service from './consignmentNotes.service.js';

/* Ops Log — handlers only: read the request, call the service, send the result. */

const actorOf = (req: Request): service.Actor => ({
  userId: req.user!.id,
  email: req.user!.email,
  role: req.user!.role,
});

const orderIdOf = (req: Request) => req.params.id as string;
const noteIdOf = (req: Request) => req.params.noteId as string;

export const list = asyncHandler(async (req, res) => {
  const { filter } = getValidatedQuery<ListNotesQuery>(req);
  res.status(200).json(await service.listNotes(orderIdOf(req), filter, actorOf(req)));
});

export const add = asyncHandler(async (req, res) => {
  res.status(201).json(await service.addNote(orderIdOf(req), req.body as CreateNoteInput, actorOf(req)));
});

export const resolve = asyncHandler(async (req, res) => {
  const { resolution } = req.body as ResolveNoteInput;
  res
    .status(200)
    .json(await service.resolveNote(orderIdOf(req), noteIdOf(req), resolution, actorOf(req)));
});

export const withdraw = asyncHandler(async (req, res) => {
  const { reason } = req.body as WithdrawNoteInput;
  res.status(200).json(await service.withdrawNote(orderIdOf(req), noteIdOf(req), reason, actorOf(req)));
});

export const retract = asyncHandler(async (req, res) => {
  const { reason } = req.body as RetractNoteInput;
  res.status(200).json(await service.retractNote(orderIdOf(req), noteIdOf(req), reason, actorOf(req)));
});
