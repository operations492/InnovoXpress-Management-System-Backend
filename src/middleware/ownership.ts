import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/prisma.js';
import { isClosedOff } from '../constants/statusFlow.js';
import { AppError } from '../utils/httpError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

// One answer whether the order does not exist, is not theirs, or is closed to them.
// Returning 404 for one and 403 for the other would let a driver probe which order
// ids are real by watching the status code.
const notYours = () => AppError.forbidden('This consignment is not assigned to you');

/** The driver asking and the order they named, or null for a dispatcher. */
function driverAsking(req: Request): { driverId: string; id: string } | null {
  const user = req.user;
  if (!user) throw AppError.unauthorized();

  // Dispatchers see the whole book of work by design.
  if (user.role !== 'driver') return null;

  const driverId = user.driverId;
  if (!driverId) throw AppError.forbidden('This driver token is not linked to a driver');

  const id = (req.params as unknown as { id?: string }).id;
  if (!id) throw AppError.badRequest('Missing consignment id');

  return { driverId, id };
}

/**
 * Resource-based authorization, as distinct from role-based.
 *
 * `requireMinRole` answers "what kind of caller are you?". It cannot answer "is
 * this particular order yours?" — and for a driver that is the question that
 * matters. Without this, any driver could mark any order delivered or upload
 * proof against someone else's job simply by changing the id in the URL.
 *
 * Console users (operator and above) are dispatchers: they legitimately act on
 * every order, so they pass straight through. A driver token must own the row.
 */
export const allowOperatorOrAssignedDriver = asyncHandler(
  async (req: Request, _res: Response, next: NextFunction) => {
    const asking = driverAsking(req);
    if (!asking) return next();

    const consignment = await prisma.consignment.findUnique({
      where: { id: asking.id },
      select: { driverId: true, status: true },
    });

    // A failed or cancelled order keeps its driver for the record only. Installed
    // apps do not know those statuses, so the job is closed to them altogether.
    if (
      !consignment ||
      consignment.driverId !== asking.driverId ||
      isClosedOff(consignment.status)
    ) {
      throw notYours();
    }

    return next();
  },
);

/**
 * For what a phone queued while offline and sends late: a proof, or a signature
 * on the paperwork. By then dispatch may have given the job to someone else or
 * closed it off, and refusing would make the phone delete the only copy.
 *
 * So the driver passes who has the order now, whatever its status, or who really
 * had it, which its tracking history says. Only for sending: the services decide
 * whether what arrives counts or is kept as history. Never put this on a read,
 * or a previous driver could follow the order after losing it.
 */
export const allowOperatorOrDriverWhoHadIt = asyncHandler(
  async (req: Request, _res: Response, next: NextFunction) => {
    const asking = driverAsking(req);
    if (!asking) return next();

    const { id, driverId } = asking;
    const consignment = await prisma.consignment.findFirst({
      where: { id, OR: [{ driverId }, { trackingEvents: { some: { driverId } } }] },
      select: { id: true },
    });

    if (!consignment) throw notYours();

    return next();
  },
);
