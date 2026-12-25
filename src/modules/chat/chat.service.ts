import { AppError } from '../../utils/httpError.js';
import { mainNumber } from '../../utils/orderNumber.js';
import { sendPush } from '../../utils/push.js';
import type { AuthUser } from '../../types/auth.js';
import * as orderRepo from './chat.order.repository.js';
import * as orderChat from './chat.order.service.js';
import * as repo from './chat.repository.js';
import * as storage from './chat.storage.js';
import type {
  AddMembersInput,
  CreateDirectInput,
  CreateSpaceInput,
  DirectoryQuery,
  ListMessagesQuery,
  MarkReadInput,
  SendAttachmentInput,
  SendMessageInput,
  UpdateSpaceInput,
} from '../../schemas/chat.schema.js';

/*
 * Business rules for chat. Never imports prisma — see chat.repository.ts.
 *
 * One rule is worth stating up front: whenever a participant is rejected,
 * the reason is never disclosed. "No such user", "deactivated" and "that is
 * a driver" all return the same 404, so an id cannot be probed for its role.
 *
 * The driver rule in one line: **dispatch opens conversations, drivers reply to
 * them.** A driver can read, send, attach and mark read in any thread they are a
 * member of, and can do nothing else — no directory, no starting a thread, no
 * spaces. The chat of an order he holds is the exception: it belongs to the job, so he
 * may write there first (chat.order.service.ts).
 */

const UNKNOWN_PARTICIPANT = 'User not found';

/* ------------------------------------------------------------------ */
/* dto                                                                 */
/* ------------------------------------------------------------------ */

function toParticipantDto(user: repo.ChatParticipantRow) {
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

/**
 * MUST stay structurally identical to the broadcast payload built in
 * prisma/sql/chat.sql — the client parses both with one function. `createdAt`
 * is a Date here, which res.json renders as an ISO-8601 string with
 * milliseconds and a Z, matching the trigger's to_char mask exactly.
 * tests/chatRealtime.test.ts asserts the two are equal.
 */
function toMessageDto(message: repo.ChatMessageRow) {
  // A CHECK constraint guarantees these five columns are all set or all null,
  // but narrowing them explicitly keeps the DTO honest without assertions.
  const attachment =
    message.attachmentName !== null &&
    message.attachmentMime !== null &&
    message.attachmentBytes !== null &&
    message.attachmentIsImage !== null
      ? {
          name: message.attachmentName,
          mime: message.attachmentMime,
          bytes: message.attachmentBytes,
          isImage: message.attachmentIsImage,
        }
      : null;

  return {
    id: message.id,
    conversationId: message.conversationId,
    senderId: message.senderId,
    type: message.type,
    body: message.body,
    clientMessageId: message.clientMessageId,
    createdAt: message.createdAt,
    // No URL here on purpose: a signed link expires, and this shape has to
    // stay byte-identical to the broadcast payload.
    attachment,
  };
}

function toMemberDto(member: repo.ChatMemberWithUser) {
  return {
    userId: member.userId,
    role: member.role,
    joinedAt: member.joinedAt,
    user: toParticipantDto(member.user),
  };
}

/// A DIRECT conversation stores no name — it is labelled with whoever the
/// viewer is talking to, which differs per viewer.
function labelFor(
  type: string,
  storedName: string | null,
  counterpart: repo.ChatParticipantRow | null,
): string {
  if (type !== 'DIRECT') return storedName ?? 'Untitled space';
  return counterpart?.name ?? 'Unknown user';
}

function toConversationDto(
  row: repo.ChatConversationRow,
  members: repo.ChatMemberWithUser[],
  viewerId: string,
) {
  const counterpart =
    row.type === 'DIRECT' ? (members.find((m) => m.userId !== viewerId)?.user ?? null) : null;

  return {
    id: row.id,
    type: row.type,
    name: labelFor(row.type, row.name, counterpart),
    description: row.description,
    counterpart: counterpart ? toParticipantDto(counterpart) : null,
    memberCount: members.length,
    members: members.map(toMemberDto),
    createdById: row.createdById,
    lastMessageAt: row.lastMessageAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function withMembers(row: repo.ChatConversationRow, viewerId: string) {
  const members = await repo.listMembers(row.id);
  return toConversationDto(row, members, viewerId);
}

/* ------------------------------------------------------------------ */
/* cursors                                                             */
/* ------------------------------------------------------------------ */

function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, 'utf8').toString('base64url');
}

/// Opaque to the client and never passed to Prisma unvalidated.
function decodeCursor(raw: string): { createdAt: Date; id: string } {
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const separator = decoded.lastIndexOf('|');
  if (separator <= 0) throw AppError.badRequest('Invalid cursor');

  const createdAt = new Date(decoded.slice(0, separator));
  const id = decoded.slice(separator + 1);
  if (Number.isNaN(createdAt.getTime()) || !id) throw AppError.badRequest('Invalid cursor');

  return { createdAt, id };
}

/* ------------------------------------------------------------------ */
/* participants                                                        */
/* ------------------------------------------------------------------ */

/**
 * Who the caller may start a conversation with.
 *
 * **A driver gets an empty list.** They cannot open a conversation with anyone,
 * so there is nobody to show — see `openDirect` for why. Returning nothing is
 * better than returning a roster they would be refused on, which would read as a
 * bug rather than a rule.
 */
export async function listDirectory(viewerId: string, viewerRole: string, query: DirectoryQuery) {
  if (viewerRole === 'driver') return { data: [] };

  const rows = await repo.listDirectory({ excludeUserId: viewerId, q: query.q });
  return { data: rows.map(toParticipantDto) };
}

/**
 * Throws the uniform error unless every requested id is a real, active account
 * that is allowed in this KIND of conversation.
 *
 * `allowDrivers` is passed true only from `openDirect`. Spaces and
 * `addMembers` leave it false, so a driver cannot be dropped into a staff
 * conversation and start reading it from the moment they join.
 */
async function assertEligible(userIds: string[], allowDrivers = false): Promise<void> {
  if (userIds.length === 0) return;
  const eligible = await repo.findEligibleParticipants(userIds, allowDrivers);
  if (eligible.length !== userIds.length) throw AppError.notFound(UNKNOWN_PARTICIPANT);
}

/* ------------------------------------------------------------------ */
/* conversations                                                       */
/* ------------------------------------------------------------------ */

export async function listConversations(viewerId: string) {
  const rows = await repo.listConversationsForUser(viewerId);
  if (rows.length === 0) return { data: [], meta: { totalUnread: 0 } };

  // One extra query for every conversation at once, rather than one per row.
  const members = await repo.listMembersForConversations(rows.map((r) => r.id));
  const byConversation = new Map<string, typeof members>();
  for (const member of members) {
    const bucket = byConversation.get(member.conversationId);
    if (bucket) bucket.push(member);
    else byConversation.set(member.conversationId, [member]);
  }

  const data = rows.map((row) => {
    const conversationMembers = byConversation.get(row.id) ?? [];
    const counterpart =
      row.type === 'DIRECT'
        ? (conversationMembers.find((m) => m.userId !== viewerId)?.user ?? null)
        : null;

    return {
      id: row.id,
      type: row.type,
      name: labelFor(row.type, row.name, counterpart),
      description: row.description,
      counterpart: counterpart ? toParticipantDto(counterpart) : null,
      memberCount: conversationMembers.length,
      unreadCount: row.unreadCount,
      lastReadAt: row.lastReadAt,
      lastMessageAt: row.lastMessageAt,
      lastMessage: row.lastMessageId
        ? {
            id: row.lastMessageId,
            senderId: row.lastMessageSenderId,
            body: row.lastMessageBody,
            createdAt: row.lastMessageCreatedAt,
          }
        : null,
    };
  });

  // Returned here so the nav badge needs no second request.
  const totalUnread = data.reduce((sum, row) => sum + row.unreadCount, 0);
  return { data, meta: { totalUnread } };
}

export async function openDirect(
  viewerId: string,
  viewerRole: string,
  input: CreateDirectInput,
) {
  if (input.userId === viewerId) {
    throw AppError.badRequest('You cannot start a direct message with yourself');
  }
  /*
   * **Dispatch opens conversations. Drivers reply to them.**
   *
   * A driver cannot start a thread with anyone at all — not another driver, not
   * an operator. They can only speak in threads dispatch created, which makes
   * every driver conversation something the company deliberately opened rather
   * than something that appeared.
   *
   * This is a server rule, not a missing screen. Omitting the button from the
   * driver app would leave the endpoint reachable by anyone holding that token,
   * and a client that politely declines to ask is not authorization — the same
   * reason the console hides the Users tab AND the backend enforces it.
   *
   * `assertEligible` still runs for the staff path, so an operator cannot smuggle
   * a driver into a space by way of a DM id.
   */
  if (viewerRole === 'driver') {
    throw AppError.forbidden('Drivers cannot start conversations — dispatch opens them');
  }
  await assertEligible([input.userId], true);

  // Sorted in JS, never in SQL: a database sort would be collation-dependent
  // and could produce two different keys for one pair across environments.
  // Lowercased for the key only — the member rows keep the real ids.
  const directKey = [viewerId, input.userId]
    .map((id) => id.toLowerCase())
    .sort()
    .join(':');

  const { row, created } = await repo.getOrCreateDirect({
    directKey,
    createdById: viewerId,
    memberIds: [viewerId, input.userId],
  });

  return { conversation: await withMembers(row, viewerId), created };
}

export async function createSpace(viewerId: string, input: CreateSpaceInput) {
  const invited = [...new Set(input.userIds ?? [])].filter((id) => id !== viewerId);
  await assertEligible(invited);

  const row = await repo.createSpace({
    name: input.name,
    description: input.description,
    createdById: viewerId,
    memberIds: invited,
  });

  return withMembers(row, viewerId);
}

/**
 * The chat inside one order, made on first use by whoever opens it: any operator, or the
 * driver whose order it is.
 */
export async function openOrderChat(viewer: AuthUser, consignmentId: string) {
  orderChat.assertSwitchedOn();
  const isDriver = viewer.role === 'driver';
  // The words of middleware/ownership.ts: one answer for not his, closed and unknown.
  const notYours = () => AppError.forbidden('This consignment is not assigned to you');

  const order = await orderChat.findOrderNow(consignmentId);
  if (isDriver && !orderChat.isOpenTo(order, viewer.driverId)) throw notYours();

  const opened = order && (await orderRepo.openOrderThread(consignmentId, viewer.id));
  if (!opened) throw AppError.notFound('Consignment not found');
  const { row, created } = opened;

  let since: Date | null = null;
  if (isDriver) {
    const membership = await repo.findMembership(row.id, viewer.id);
    // Given to someone else while it was opening.
    if (!membership) throw notYours();
    since = membership.joinedAt;
  }

  const conversation = await getConversation(viewer.id, { conversation: row, since, order });
  return { conversation, created };
}

/** An order's chat is named by its order, and carries what the order says about it. */
export async function getConversation(
  viewerId: string,
  { conversation, since, order }: repo.ChatMembershipContext,
) {
  if (!order) return withMembers(conversation, viewerId);
  const [dto, block] = await Promise.all([
    withMembers(conversation, viewerId),
    orderChat.describeOrder(conversation.id, order, since),
  ]);
  return { ...dto, name: block.number, order: block };
}

/** The people of an order's chat follow the order; nobody edits them, or it, by hand. */
function refuseOnOrderChat(conversation: repo.ChatConversationRow): void {
  if (conversation.type === 'ORDER') {
    throw AppError.conflict('This chat belongs to an order and cannot be changed');
  }
}

export async function updateSpace(
  viewerId: string,
  conversation: repo.ChatConversationRow,
  input: UpdateSpaceInput,
) {
  refuseOnOrderChat(conversation);
  if (conversation.type === 'DIRECT') {
    throw AppError.conflict('A direct message cannot be renamed');
  }

  const row = await repo.updateConversation(conversation.id, {
    name: input.name,
    description: input.description,
  });
  return withMembers(row, viewerId);
}

/* ------------------------------------------------------------------ */
/* members                                                             */
/* ------------------------------------------------------------------ */

export async function addMembers(
  viewerId: string,
  conversation: repo.ChatConversationRow,
  input: AddMembersInput,
) {
  refuseOnOrderChat(conversation);
  // No CHECK constraint can express "a DIRECT conversation has exactly two
  // members", so it is enforced here. Without it a DM silently becomes a
  // group chat that still renders as a DM.
  if (conversation.type === 'DIRECT') {
    throw AppError.conflict('A direct message cannot take extra members');
  }

  const requested = [...new Set(input.userIds)];
  await assertEligible(requested);
  await repo.addMembers(conversation.id, requested);

  return withMembers(conversation, viewerId);
}

export async function removeMember(
  viewerId: string,
  conversation: repo.ChatConversationRow,
  targetUserId: string,
) {
  refuseOnOrderChat(conversation);
  if (conversation.type === 'DIRECT') {
    throw AppError.conflict('A direct message cannot lose members');
  }

  await repo.removeMember(conversation.id, targetUserId);
  return withMembers(conversation, viewerId);
}

/// Distinct from removeMember on purpose: "I left" and "you were removed"
/// will need different permission rules and different system messages, and
/// separating them now costs nothing.
export async function leave(viewerId: string, conversation: repo.ChatConversationRow) {
  refuseOnOrderChat(conversation);
  if (conversation.type === 'DIRECT') {
    throw AppError.conflict('You cannot leave a direct message');
  }

  await repo.removeMember(conversation.id, viewerId);
  // An emptied space is left in place rather than cascaded away; it is
  // history, and nothing in v1 needs to reclaim it.
  return { left: true };
}

/* ------------------------------------------------------------------ */
/* messages                                                            */
/* ------------------------------------------------------------------ */

export async function listMessages(
  { conversation, since, order }: repo.ChatMembershipContext,
  query: ListMessagesQuery,
) {
  const before = query.before ? decodeCursor(query.before) : undefined;
  const after = query.after ? decodeCursor(query.after) : undefined;

  const [rows, block] = await Promise.all([
    repo.listMessages({
      conversationId: conversation.id,
      limit: query.limit,
      before,
      after,
      since,
    }),
    order && orderChat.describeOrder(conversation.id, order, since),
  ]);

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const oldest = page[page.length - 1];

  return {
    data: page.map(toMessageDto),
    meta: {
      hasMore,
      // Pages backwards through history. Newest-first throughout, so the
      // client reverses for display.
      nextCursor: hasMore && oldest ? encodeCursor(oldest) : null,
      // An open thread learns here that its order was given away or closed off.
      ...(block && { order: block }),
    },
  };
}

/**
 * Buzz the phones of everyone in the thread who is not the sender.
 *
 * Realtime broadcast is the delivery mechanism for a client that is CONNECTED;
 * this is the one for a phone in a pocket, which is where a driver's phone
 * spends most of a shift. The two are not redundant — a socket that is not open
 * receives nothing, and there is no replay.
 *
 * Fire-and-forget, never awaited, and it swallows its own failures: the
 * message is already stored and already broadcast by the time this runs, so a
 * push failure must not turn a delivered message into a 500 for the sender, nor
 * end the process as a rejection nobody handles.
 *
 * Preview text is deliberately included. A notification reading "New message"
 * makes the driver open the app to find out whether it mattered, which is the
 * opposite of what a notification is for — and this is internal dispatch
 * traffic, on a work phone, not personal correspondence.
 */
async function notifyMessage(params: NewMessageNotice): Promise<void> {
  try {
    await pushMessage(params);
  } catch (err) {
    console.warn('[push] Could not tell anyone about a chat message:', err);
  }
}

interface NewMessageNotice {
  conversationId: string;
  order: orderChat.OrderNow | null;
  senderId: string;
  body: string;
  attachmentName?: string | null;
}

async function pushMessage(params: NewMessageNotice): Promise<void> {
  const { order, conversationId, senderId } = params;
  const recipients = order
    ? await orderRepo.findDriverPhone(order.driverId!, senderId)
    : (await repo.findPushRecipients(conversationId, senderId)).map((r) => r.user);
  if (recipients.length === 0) return;

  const [conversation, senders] = await Promise.all([
    repo.findConversationById(conversationId),
    // Drivers allowed: a driver replying to dispatch is the common direction,
    // and excluding them here would leave their messages titled "Someone".
    repo.findEligibleParticipants([senderId], true),
  ]);

  const senderName = senders[0]?.name ?? 'Dispatch';

  // A file with no caption still has to say something. The name is more use
  // than "sent an attachment" — it tells the driver whether to stop and look.
  const preview =
    params.body.trim() ||
    (params.attachmentName ? `📎 ${params.attachmentName}` : 'Sent an attachment');

  // In a DIRECT thread the sender IS the thread, so putting the name in the
  // title and the words in the body reads the way every messaging app does. A
  // space needs both, because the name alone does not say where it was said, and so
  // does an order, whose number tells the driver which job is meant.
  const place = order
    ? mainNumber(order)
    : conversation?.type === 'SPACE' && conversation.name;

  await sendPush(
    recipients
      .map((r) => r.pushToken)
      .filter((t): t is string => Boolean(t))
      .map((to) => ({
        to,
        title: place || senderName,
        body: place ? `${senderName}: ${preview}` : preview,
        data: {
          kind: 'chat-message',
          conversationId,
          // The same kind, so an app that does not know order chat still opens the thread.
          ...(order && { consignmentId: order.id }),
        },
      })),
    // Its own channel, so a driver who mutes chatter does not thereby mute
    // new work — the two arrive through different channels by design.
    'messages',
  );
}

/** Store a message where its kind of chat keeps the rules. */
function store(viewer: AuthUser, order: orderChat.OrderNow | null, message: repo.NewMessage) {
  return order
    ? orderChat.writeMessage(order, message, viewer.role === 'driver')
    : repo.createMessage(message);
}

export async function sendMessage(
  viewer: AuthUser,
  { conversation, order }: repo.ChatMembershipContext,
  input: SendMessageInput,
) {
  if (order) orderChat.assertOpen(order);
  const conversationId = conversation.id;
  const { row, created } = await store(viewer, order, {
    conversationId,
    senderId: viewer.id,
    body: input.body,
    clientMessageId: input.clientMessageId,
  });

  // Only on a genuine create. An idempotent replay — a phone retrying after a
  // lost response — must not buzz the room a second time.
  if (created) {
    void notifyMessage({ conversationId, order, senderId: viewer.id, body: input.body });
  }

  return { message: toMessageDto(row), created };
}

/**
 * Send a file, optionally with a caption.
 *
 * Storage first, then the row — the same ordering proof-of-delivery uses. The
 * reverse would allow a message pointing at a file that was never written,
 * which is the one failure this feature must not have. Every path that does
 * not end in a stored message deletes the object it just uploaded.
 */
export async function sendAttachment(
  viewer: AuthUser,
  { conversation, order }: repo.ChatMembershipContext,
  input: SendAttachmentInput,
  file: { buffer: Buffer; originalname?: string; mimetype?: string; size: number },
) {
  // Before the upload: a refused photo is never stored.
  if (order) orderChat.assertOpen(order);
  const conversationId = conversation.id;
  const stored = await storage.uploadAttachment({ conversationId, file });

  try {
    const { row, created } = await store(viewer, order, {
      conversationId,
      senderId: viewer.id,
      body: input.body?.trim() ?? '',
      clientMessageId: input.clientMessageId,
      attachment: stored,
    });

    // An idempotent replay keeps the ORIGINAL message and its original file;
    // the copy we just uploaded is an orphan.
    if (!created) await storage.removeAttachment(stored.path);
    else {
      void notifyMessage({
        conversationId,
        order,
        senderId: viewer.id,
        body: input.body ?? '',
        attachmentName: stored.name,
      });
    }

    return { message: toMessageDto(row), created };
  } catch (error) {
    await storage.removeAttachment(stored.path);
    throw error;
  }
}

/**
 * Mint a short-lived download link.
 *
 * The conversation is checked as well as the message, so a message id from
 * another thread cannot be used to reach a file — membership is verified by
 * the route guard on `:id`, and this makes the message genuinely belong to it.
 */
export async function getAttachment(
  { conversation, since }: repo.ChatMembershipContext,
  messageId: string,
) {
  const row = await repo.findAttachment(messageId);

  // One response for "no such message", "deleted", "no file", "belongs to another
  // conversation" and "from before your time" — the id must not reveal which.
  if (
    !row ||
    row.deletedAt !== null ||
    row.conversationId !== conversation.id ||
    (since !== null && row.createdAt < since) ||
    row.attachmentPath === null ||
    row.attachmentName === null ||
    row.attachmentIsImage === null
  ) {
    throw AppError.notFound('Attachment not found');
  }

  const links = await storage.signAttachment({
    path: row.attachmentPath,
    name: row.attachmentName,
    isImage: row.attachmentIsImage,
  });

  return {
    messageId: row.id,
    name: row.attachmentName,
    mime: row.attachmentMime,
    bytes: row.attachmentBytes,
    isImage: row.attachmentIsImage,
    ...links,
  };
}

export async function markRead(
  viewer: AuthUser,
  { conversation, since, order }: repo.ChatMembershipContext,
  input: MarkReadInput,
) {
  // Resolved from a message the client actually rendered rather than an
  // implicit now(), which would mark messages it has never shown.
  const message = await repo.findMessageInConversation(conversation.id, input.lastMessageId, since);
  if (!message) throw AppError.notFound('Message not found');

  if (order && viewer.role !== 'driver') {
    await orderRepo.markOrderReadByOperators(conversation.id, message.createdAt);
  } else {
    await repo.markRead(conversation.id, viewer.id, message.createdAt);
  }
  return { lastReadAt: message.createdAt };
}
