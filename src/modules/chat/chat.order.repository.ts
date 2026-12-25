import type { ConsignmentStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { isClosedOff } from '../../constants/statusFlow.js';
import {
  conversationSelect,
  messageData,
  messageSelect,
  savedEarlier,
  type NewMessage,
} from './chat.repository.js';

/*
 * The chat of one order.
 *
 * Its only member row is the driver's, so push, live delivery and "read" work for him as
 * in any chat. Operators are not listed: any of them may read and write, and what they
 * have read is one mark on the thread, shared by all.
 *
 * Rows are locked order first, then chat, everywhere. Opening and writing hold the order
 * FOR SHARE, which a driver change waits for, and take their time after it: a message is
 * always wholly before a change of driver or wholly after it.
 *
 * The consignments repository calls into this file, so it must not import that back.
 */

type Tx = Prisma.TransactionClient;

/** The order as its chat needs it. */
export interface OrderFacts {
  id: string;
  orderNo: string;
  clientReference: string | null;
  status: ConsignmentStatus;
  driverId: string | null;
  driverName: string | null;
  /** Whether that driver has an app login that works. */
  driverHasLogin: boolean;
}

export async function findOrderFacts(consignmentId: string): Promise<OrderFacts | null> {
  const [order] = await prisma.$queryRaw<OrderFacts[]>`
    SELECT c.id, c."orderNo", c."clientReference", c.status::text AS status, c."driverId",
           d.name AS "driverName", (u.id IS NOT NULL) AS "driverHasLogin"
    FROM consignments c
    LEFT JOIN drivers d ON d.id = c."driverId"
    LEFT JOIN users u   ON u."driverId" = d.id AND u.role = 'driver' AND u.active
    WHERE c.id = ${consignmentId}
  `;
  return order ?? null;
}

/** Everyone who wrote in the thread, as far back as this reader may see. */
export function findWriters(conversationId: string, since: Date | null) {
  return prisma.$queryRaw<{ id: string; name: string; role: string }[]>`
    SELECT u.id, u.name, u.role::text AS role
    FROM users u
    WHERE u.id IN (
      SELECT m."senderId" FROM chat_messages m
      WHERE m."conversationId" = ${conversationId} AND m.type = 'TEXT' AND m."deletedAt" IS NULL
        AND m."createdAt" >= COALESCE(${since}::timestamp(3), '-infinity'::timestamp)
    )
    ORDER BY u.name, u.id
  `;
}

/* ------------------------------------------------------ the driver's side */

/**
 * Make the driver's side of these orders' chats match the orders.
 *
 * Everything that writes `consignments.driverId` calls this in the same transaction,
 * right after the write: the old driver is out and the new one in with the change
 * itself, never a moment later.
 *
 * `joinedAt` is also where the new driver's view of the thread begins. The time is taken
 * here because by now the order is locked: a message that got in first is older than it,
 * one that waited is newer.
 *
 * `orders` says who had each one BEFORE: a change of driver adds the line that says so,
 * by `changedBy`. The chat's own member cannot tell, because a driver without a login is
 * not in it. A thread that is only opened or written in names its driver of now; that
 * lets in one who was given his login after the order.
 * Orders without a chat cost nothing: one statement, whatever the number of orders.
 */
export async function syncOrderChatDriversTx(
  tx: Tx,
  orders: readonly { id: string; driverId: string | null }[],
  changedBy?: string,
): Promise<void> {
  if (orders.length === 0) return;
  const at = new Date();
  const before = JSON.stringify(orders.map(({ id, driverId }) => ({ id, driverId })));
  await tx.$executeRaw`
    WITH chats AS (
      SELECT conv.id, old_d.id AS "oldDriver", old_d.name AS "oldName",
             d.id AS "newDriver", d.name AS "newName", u.id AS "newUser"
      FROM jsonb_to_recordset(${before}::jsonb) AS b(id text, "driverId" text)
      JOIN chat_conversations conv ON conv."consignmentId" = b.id
      JOIN consignments c          ON c.id = b.id
      LEFT JOIN drivers old_d      ON old_d.id = b."driverId"
      LEFT JOIN drivers d          ON d.id = c."driverId"
      LEFT JOIN users u            ON u."driverId" = d.id AND u.role = 'driver'
    ), leaves AS (
      DELETE FROM chat_members m USING chats v
      WHERE m."conversationId" = v.id AND m."userId" IS DISTINCT FROM v."newUser"
    ), joins AS (
      INSERT INTO chat_members ("conversationId", "userId", "joinedAt")
      SELECT v.id, v."newUser", ${at}::timestamp(3) FROM chats v WHERE v."newUser" IS NOT NULL
      ON CONFLICT DO NOTHING
    )
    INSERT INTO chat_messages (id, "conversationId", "senderId", type, body, "createdAt")
    SELECT gen_random_uuid()::text, v.id, ${changedBy ?? null}::text, 'SYSTEM',
           CASE WHEN v."newName" IS NULL THEN 'Driver removed: ' || v."oldName"
                WHEN v."oldName" IS NULL THEN 'Driver assigned: ' || v."newName"
                ELSE 'Driver changed: ' || v."oldName" || ' → ' || v."newName" END,
           ${at}::timestamp(3)
    FROM chats v
    WHERE v."oldDriver" IS DISTINCT FROM v."newDriver"
  `;
}

/** Hold an order as it is until the commit; a driver change waits for it. */
async function holdOrderTx(tx: Tx, consignmentId: string) {
  const [order] = await tx.$queryRaw<
    { id: string; status: ConsignmentStatus; driverId: string | null }[]
  >`
    SELECT id, status::text AS status, "driverId" FROM consignments
    WHERE id = ${consignmentId} FOR SHARE
  `;
  return order ?? null;
}

/**
 * The order's thread, made on first use. Null when there is no such order.
 *
 * Holding the order is what keeps a thread from being born with a driver who has just
 * lost it: that change would look for a thread, find none, and leave him in this one.
 */
export function openOrderThread(consignmentId: string, openedById: string) {
  return prisma.$transaction(
    async (tx) => {
      const order = await holdOrderTx(tx, consignmentId);
      if (!order) return null;

      // Two people opening it at once: the second insert waits for the first, then does nothing.
      const { count } = await tx.chatConversation.createMany({
        data: [{ type: 'ORDER', consignmentId, createdById: openedById }],
        skipDuplicates: true,
      });
      await syncOrderChatDriversTx(tx, [order]);
      const row = await tx.chatConversation.findUniqueOrThrow({
        where: { consignmentId },
        select: conversationSelect,
      });
      return { row, created: count === 1 };
    },
    // Prisma's 5s default is tight once the database is a region away.
    { timeout: 15_000 },
  );
}

/**
 * `createMessage` for an order's chat, with the driver it was written to or by. Null when
 * the order left him or was closed off meanwhile, and then nothing is stored.
 */
export async function createOrderMessage(
  params: NewMessage & { consignmentId: string; driverId: string },
) {
  try {
    const row = await prisma.$transaction(
      async (tx) => {
        const order = await holdOrderTx(tx, params.consignmentId);
        if (!order || order.driverId !== params.driverId || isClosedOff(order.status)) return null;
        await syncOrderChatDriversTx(tx, [order]);

        const now = new Date();
        const message = await tx.chatMessage.create({
          data: messageData(params, now),
          select: messageSelect,
        });
        await tx.chatConversation.update({
          where: { id: params.conversationId },
          data: { lastMessageAt: now },
          select: { id: true },
        });
        return message;
      },
      { timeout: 15_000 },
    );
    return row && { row, created: true };
  } catch (error) {
    return savedEarlier(error, params);
  }
}

/**
 * The phone of the driver a message was written to: nobody's when he wrote it himself.
 *
 * Asked of the driver, not of the thread's member. The order may have gone to the next
 * driver since the message was stored, and he may not read it.
 */
export function findDriverPhone(driverId: string, senderId: string) {
  return prisma.user.findMany({
    where: { driverId, id: { not: senderId }, role: 'driver', active: true, pushToken: { not: null } },
    select: { pushToken: true },
  });
}

/* ------------------------------------------------------------ read marks */

/** `markRead` for the operators' shared mark, with the same clamp. */
export function markOrderReadByOperators(conversationId: string, at: Date) {
  return prisma.chatConversation.updateMany({
    where: {
      id: conversationId,
      type: 'ORDER',
      OR: [{ opsLastReadAt: null }, { opsLastReadAt: { lt: at } }],
    },
    data: { opsLastReadAt: at },
  });
}

/** Driver messages no operator has read, per order. Orders with none are left out. */
export async function unreadForOperators(consignmentIds: string[]): Promise<Map<string, number>> {
  if (consignmentIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<{ id: string; n: number }[]>`
    SELECT conv."consignmentId" AS id, count(*)::int AS n
    FROM chat_conversations conv
    JOIN chat_messages m ON m."conversationId" = conv.id
    JOIN users u         ON u.id = m."senderId" AND u.role = 'driver'
    WHERE conv."consignmentId" = ANY(${consignmentIds}::text[])
      AND m.type = 'TEXT' AND m."deletedAt" IS NULL
      AND m."createdAt" > COALESCE(conv."opsLastReadAt", '-infinity'::timestamp)
    GROUP BY conv."consignmentId"
  `;
  return new Map(rows.map((r) => [r.id, r.n]));
}

/** The same for one driver: what operators wrote since he got the order and last looked. */
export async function unreadForDriver(
  consignmentIds: string[],
  driverId: string,
): Promise<Map<string, number>> {
  if (consignmentIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<{ id: string; n: number }[]>`
    SELECT conv."consignmentId" AS id, count(*)::int AS n
    FROM chat_conversations conv
    JOIN chat_members me ON me."conversationId" = conv.id
    JOIN users u         ON u.id = me."userId" AND u."driverId" = ${driverId}
    JOIN chat_messages m ON m."conversationId" = conv.id
    WHERE conv."consignmentId" = ANY(${consignmentIds}::text[])
      AND m."senderId" <> me."userId" AND m.type = 'TEXT' AND m."deletedAt" IS NULL
      AND m."createdAt" >= me."joinedAt"
      AND m."createdAt" > COALESCE(me."lastReadAt", '-infinity'::timestamp)
    GROUP BY conv."consignmentId"
  `;
  return new Map(rows.map((r) => [r.id, r.n]));
}
