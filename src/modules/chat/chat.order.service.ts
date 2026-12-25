import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';
import { mainNumber } from '../../utils/orderNumber.js';
import { hiddenFromDriver } from '../routes/routes.service.js';
import * as repo from './chat.order.repository.js';
import type { NewMessage } from './chat.repository.js';

/*
 * What makes an order's chat different from any other: it follows its order. Dispatch
 * may always read it. The driver may use it only while the order is his and on his phone,
 * and while he may not, dispatch cannot write either: nobody would read it.
 */

export interface ClosedChat {
  code: 'FAILED' | 'CANCELLED' | 'NO_DRIVER' | 'NO_LOGIN' | 'NOT_SENT';
  /** The words shown in place of the message box. */
  message: string;
}

/** The order as it is now, and why its driver cannot be written to, if he cannot. */
export type OrderNow = repo.OrderFacts & { closed: ClosedChat | null };

/** The order's part of the answer: the same on opening and on every page of messages. */
export interface OrderChatBlock {
  consignmentId: string;
  number: string;
  driver: { id: string; name: string } | null;
  closed: ClosedChat | null;
  /** Names for the bubbles. Operators and earlier drivers are not members. */
  people: { id: string; name: string; role: string }[];
}

const isOn = () => env.ORDER_CHAT_ENABLED === 'true';

/** One switch for both sides: with only one held back, the other would write to nobody. */
export function assertSwitchedOn(): void {
  if (!isOn()) throw new AppError(409, 'ORDER_CHAT_OFF', 'Order chat is not switched on yet');
}

async function closedReason(order: repo.OrderFacts): Promise<ClosedChat | null> {
  if (order.status === 'FAILED') {
    return { code: 'FAILED', message: 'This order is Failed, so the driver cannot see it' };
  }
  if (order.status === 'CANCELLED') {
    return { code: 'CANCELLED', message: 'This order is Cancelled, so the driver cannot see it' };
  }
  if (!order.driverId) return { code: 'NO_DRIVER', message: 'Assign a driver to chat' };
  if (!order.driverHasLogin) {
    return { code: 'NO_LOGIN', message: `${order.driverName} has no working app login` };
  }
  // Only an order that is not started can still be waiting for Send. `true`: every app
  // that has order chat lists all of its routes.
  if (
    order.status === 'ASSIGNED' &&
    (await hiddenFromDriver(order.driverId, true)).includes(order.id)
  ) {
    return {
      code: 'NOT_SENT',
      message: 'The driver cannot see this order until its route is sent',
    };
  }
  return null;
}

export async function findOrderNow(consignmentId: string): Promise<OrderNow | null> {
  const order = await repo.findOrderFacts(consignmentId);
  return order && { ...order, closed: await closedReason(order) };
}

/** The one rule for a driver, on opening and on every request after it. */
export function isOpenTo(order: OrderNow | null, driverId: string | null): order is OrderNow {
  return order !== null && driverId !== null && order.driverId === driverId && !order.closed;
}

export async function describeOrder(
  conversationId: string,
  order: OrderNow,
  since: Date | null,
): Promise<OrderChatBlock> {
  return {
    consignmentId: order.id,
    number: mainNumber(order),
    driver: order.driverId ? { id: order.driverId, name: order.driverName ?? '' } : null,
    closed: order.closed,
    people: await repo.findWriters(conversationId, since),
  };
}

/** Before an upload too, so that a refused photo is never stored. */
export function assertOpen(order: OrderNow): void {
  if (!order.closed) return;
  const { code, message } = order.closed;
  throw new AppError(409, 'CHAT_CLOSED', message, { reason: code });
}

/** Store a message to or from the driver `order` was read with, if he still has it. */
export async function writeMessage(order: OrderNow, message: NewMessage, byDriver: boolean) {
  const { id: consignmentId, driverId } = order;
  const saved = driverId && (await repo.createOrderMessage({ ...message, consignmentId, driverId }));
  if (saved) return saved;
  throw byDriver
    ? AppError.forbidden('You are not a member of this conversation')
    : AppError.conflict('The order changed while you were writing, please retry');
}

/**
 * `chatUnread` for the rows of a list: what the person asking has not read, in one query.
 * `driverId` is the driver asking, null for dispatch. While the switch is off no row gets
 * the field, which is how the console knows not to show chat at all.
 */
export async function chatUnreadOf(
  consignmentIds: string[],
  driverId: string | null,
): Promise<(consignmentId: string) => { chatUnread?: number }> {
  if (!isOn()) return () => ({});
  const unread = await (driverId === null
    ? repo.unreadForOperators(consignmentIds)
    : repo.unreadForDriver(consignmentIds, driverId));
  return (id) => ({ chatUnread: unread.get(id) ?? 0 });
}
