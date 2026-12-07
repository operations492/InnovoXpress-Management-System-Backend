import type { Request } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as service from './quotes.service.js';

/* Quotes — handlers only: read the request, call the service, send the result. */

const actorOf = (req: Request): service.Actor => ({ id: req.user!.id, email: req.user!.email });

export const calculate = asyncHandler(async (req, res) => {
  res.status(200).json(await service.calculate(req.body));
});

export const saveQuick = asyncHandler(async (req, res) => {
  res.status(201).json(await service.saveQuickQuote(req.body, actorOf(req)));
});

export const get = asyncHandler(async (req, res) => {
  res.status(200).json(await service.getQuote(req.params.quoteId as string));
});

export const getForOrder = asyncHandler(async (req, res) => {
  res.status(200).json(await service.getOrderQuotes(req.params.id as string));
});

export const saveForOrder = asyncHandler(async (req, res) => {
  res.status(201).json(await service.saveOrderQuote(req.params.id as string, req.body, actorOf(req)));
});
