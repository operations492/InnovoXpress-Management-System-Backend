import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/httpError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import type { AuthUser } from '../../types/auth.js';
import * as orderChat from './chat.order.service.js';
import * as repo from './chat.repository.js';

/**
 * Resource-based authorization for chat, in the same spirit as
 * `middleware/ownership.ts`.
 *
 * `requireMinRole('operator')` answers "are you staff?". It cannot answer "is
 * this conversation yours?" — and that is the only question that matters
 * here. Without this guard any operator could read every private DM in the
 * company by changing the id in the URL.
 *
 * Unlike consignments, there is no "dispatchers see everything" exemption:
 * an admin is not a member of a DM they were not part of, and must not be
 * able to read it.
 *
 * The chat of an order is the one exception, because it is about a consignment.
 * Any operator may read and answer it, as they may act on the order itself. Its
 * driver is a member, but that is not enough: the order must be theirs right now
 * and on their phone.
 */
export const requireConversationMember = asyncHandler(
  async (req: Request, _res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user) throw AppError.unauthorized();

    const id = (req.params as unknown as { id?: string }).id;
    if (!id) throw AppError.badRequest('Missing conversation id');

    const found = await findThread(id, user);

    // Identical response whether the conversation does not exist or simply
    // is not theirs. A 404 for one and 403 for the other would let anyone
    // probe which conversation ids are real by watching the status code —
    // the same reasoning as allowOperatorOrAssignedDriver.
    const refused = () => AppError.forbidden('You are not a member of this conversation');
    if (!found) throw refused();

    const { conversation, joinedAt } = found;
    const { consignmentId } = conversation;
    let order: orderChat.OrderNow | null = null;
    let since: Date | null = null;

    if (consignmentId) {
      orderChat.assertSwitchedOn();
      order = await orderChat.findOrderNow(consignmentId);
      if (!order) throw refused();
      if (user.role === 'driver') {
        if (!joinedAt || !orderChat.isOpenTo(order, user.driverId)) throw refused();
        since = joinedAt;
      }
    }

    // Stashed so the controller does not re-query what the guard just read.
    req.chatMembership = { conversation, since, order };

    return next();
  },
);

/** The thread and when they were put in it (null: an operator, who is not in an order's chat). */
async function findThread(id: string, user: AuthUser) {
  const membership = await repo.findMembership(id, user.id);
  if (membership) return membership;
  if (user.role === 'driver') return null;
  const conversation = await repo.findOrderConversation(id);
  return conversation && { conversation, joinedAt: null };
}
