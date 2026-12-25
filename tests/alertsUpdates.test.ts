import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  api,
  authHeader,
  cleanChat,
  cleanConsignments,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { buildConsignment } from './helpers/factory.js';
import { PNG_1X1 } from './helpers/files.js';
import { env } from '../src/config/env.js';
import { updates } from '../src/modules/alerts/alerts.service.js';
import { groupProofs, type OrderMessageDto, type ProofRow } from '../src/modules/alerts/alerts.updates.js';

// Writing in a chat pushes to the other side; no test may reach a real push service.
vi.mock('../src/utils/push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => undefined),
}));

/* ============================================== pickups and deliveries: pure */

// Minutes count from here.
const START = new Date('2026-12-12T15:00:00.000Z').getTime();
const at = (min: number) => new Date(START + min * 60_000);

const ALI = { id: 'd1', name: 'Ali' };
const BILAL = { id: 'd2', name: 'Bilal' };

const proof = (id: string, min: number, p: Partial<ProofRow> = {}): ProofRow => ({
  id,
  leg: 'DELIVERY',
  batchId: null,
  capturedAt: at(min),
  driver: ALI,
  order: { id: `o${id}`, orderNo: `TCA-${id}`, clientName: 'Daraz' },
  ...p,
});

/** [proof ids of the group, ...] newest group first. */
const groups = (rows: ProofRow[]) => groupProofs(rows).map((g) => g.orders.map((o) => o.proofId).join(' '));

describe('groupProofs', () => {
  it('carries what the message needs', () => {
    expect(groupProofs([proof('1', 0), proof('2', 1)])).toEqual([
      {
        id: '1',
        kind: 'DELIVERY_COMPLETED',
        at: at(1).toISOString(),
        driver: ALI,
        orders: [
          { id: 'o1', orderNo: 'TCA-1', clientName: 'Daraz', proofId: '1' },
          { id: 'o2', orderNo: 'TCA-2', clientName: 'Daraz', proofId: '2' },
        ],
      },
    ]);
    expect(groupProofs([])).toEqual([]);
  });

  it('counts 3 minutes from the first proof, not from the one before', () => {
    expect(groups([proof('1', 0), proof('2', 2), proof('3', 3), proof('4', 3.1), proof('5', 6)])).toEqual([
      '4 5',
      '1 2 3',
    ]);
  });

  it('keeps drivers and legs apart', () => {
    expect(
      groups([proof('1', 0), proof('2', 0.1, { driver: BILAL }), proof('3', 0.2, { leg: 'PICKUP' }), proof('4', 0.3)]),
    ).toEqual(['1 4', '3', '2']);
  });

  it('one signature for many orders is one group, whatever the time and whatever else happened', () => {
    const batch = { leg: 'PICKUP' as const, batchId: '6f1c0f0e-0000-4000-8000-000000000001' };
    const found = groupProofs([proof('1', 0, batch), proof('2', 1, { leg: 'PICKUP' }), proof('3', 9, batch)]);
    expect(found.map((g) => [g.id, g.kind, g.orders.length])).toEqual([
      [batch.batchId, 'PICKUP_COMPLETED', 2],
      ['2', 'PICKUP_COMPLETED', 1],
    ]);
  });

  it('a late proof can regroup the others; only its own proofId is new', () => {
    const before = [proof('2', 2), proof('4', 4)];
    expect(groups(before)).toEqual(['2 4']);
    // Taken at minute 0, received last.
    expect(groups([proof('1', 0), ...before])).toEqual(['4', '1 2']);
  });
});

/* ======================================= order chats, against the database */

describe('messages of GET /api/alerts/updates', () => {
  let ref: Reference;
  let operator: string;
  let ali: string;
  let bilal: string;

  beforeAll(async () => {
    ref = await seedReference();
    operator = await getToken();
    await prisma.driver.update({ where: { id: ref.driverId }, data: { name: 'Ali' } });
    await prisma.driver.update({ where: { id: ref.driverBId }, data: { name: 'Bilal' } });
    ali = await getDriverToken(ref.driverId);
    bilal = await getDriverToken(ref.driverBId);
  });

  beforeEach(async () => {
    env.ORDER_CHAT_ENABLED = 'true';
    await cleanChat();
    await cleanConsignments();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    env.ORDER_CHAT_ENABLED = 'false';
  });

  interface Chat {
    orderId: string;
    orderNo: string;
    /** The conversation. */
    id: string;
  }

  async function ok<T>(request: PromiseLike<{ status: number; body: unknown }>): Promise<T> {
    const res = await request;
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    return res.body as T;
  }

  const assign = (orderId: string, driverId: string) =>
    ok(api.post(`/api/consignments/${orderId}/assign`).set(authHeader(operator)).send({ driverId }));

  /** An order of Ali's with its chat open and nothing written in it yet. */
  async function chat(clientReference?: string): Promise<Chat> {
    const order = await ok<{ id: string; orderNo: string }>(
      api
        .post('/api/consignments')
        .set(authHeader(operator))
        .send(buildConsignment(ref.clientId, clientReference ? { clientReference } : {})),
    );
    await assign(order.id, ref.driverId);
    const { id } = await ok<{ id: string }>(
      api.post(`/api/consignments/${order.id}/chat`).set(authHeader(operator)),
    );
    return { orderId: order.id, orderNo: order.orderNo, id };
  }

  const say = (c: Chat, token: string, body: string) =>
    ok<{ id: string; createdAt: string }>(
      api
        .post(`/api/chat/conversations/${c.id}/messages`)
        .set(authHeader(token))
        .send({ body, clientMessageId: randomUUID() }),
    );

  const read = (c: Chat, lastMessageId: string) =>
    ok(api.post(`/api/chat/conversations/${c.id}/read`).set(authHeader(operator)).send({ lastMessageId }));

  const messages = async () =>
    (await ok<{ data: { messages: OrderMessageDto[] } }>(
      api.get('/api/alerts/updates').set(authHeader(operator)),
    )).data.messages;

  /** The badge on the order's row, which has to agree. */
  async function badge(c: Chat): Promise<number> {
    const { data } = await ok<{ data: { id: string; chatUnread: number }[] }>(
      api.get('/api/consignments?pageSize=100').set(authHeader(operator)),
    );
    return data.find((r) => r.id === c.orderId)!.chatUnread;
  }

  it('says which order, who wrote, how many and when the last one came', async () => {
    const c = await chat('EXT-77');
    const other = await chat();
    await say(c, operator, 'Use the back door');
    await say(c, ali, 'At the gate');
    const photo = await ok<{ createdAt: string }>(
      api
        .post(`/api/chat/conversations/${c.id}/attachments`)
        .set(authHeader(ali))
        .field('clientMessageId', randomUUID())
        .attach('file', PNG_1X1, { filename: 'gate.png', contentType: 'image/png' }),
    );
    // Neither of these is a message from the driver.
    await say(c, operator, 'On it');
    await say(other, operator, 'Call when you are near');

    expect(await messages()).toEqual([
      {
        consignmentId: c.orderId,
        orderNo: c.orderNo,
        clientReference: 'EXT-77',
        driverName: 'Ali',
        unread: 2,
        lastMessageAt: photo.createdAt,
      },
    ]);
    expect(await badge(c)).toBe(2);
  });

  it('is empty while order chat is switched off, whatever was written before', async () => {
    await say(await chat(), ali, 'At the gate');
    env.ORDER_CHAT_ENABLED = 'false';
    expect(await messages()).toEqual([]);
  });

  it('goes once an operator has read it, and counts from there', async () => {
    const c = await chat();
    await say(c, ali, 'At the gate');
    const second = await say(c, ali, 'Nobody here');
    await read(c, second.id);
    expect(await messages()).toEqual([]);

    const third = await say(c, ali, 'Leaving in five');
    expect(await messages()).toMatchObject([
      { orderNo: c.orderNo, unread: 1, lastMessageAt: third.createdAt },
    ]);
    expect(await badge(c)).toBe(1);
  });

  it('lists the newest first, and names who wrote last as the roster does', async () => {
    const first = await chat();
    const second = await chat();
    await say(first, ali, 'At the gate');
    await say(second, ali, 'Dog in the yard');
    expect((await messages()).map((m) => m.orderNo)).toEqual([second.orderNo, first.orderNo]);

    await assign(first.orderId, ref.driverBId);
    // The change of driver wrote a line in the chat. It is nobody's message.
    expect((await messages()).map((m) => [m.orderNo, m.driverName, m.unread])).toEqual([
      [second.orderNo, 'Ali', 1],
      [first.orderNo, 'Ali', 1],
    ]);

    await say(first, bilal, 'On my way');
    await prisma.driver.update({ where: { id: ref.driverBId }, data: { name: 'Bilal Khan' } });
    expect((await messages()).map((m) => [m.orderNo, m.driverName, m.unread])).toEqual([
      [first.orderNo, 'Bilal Khan', 2],
      [second.orderNo, 'Ali', 1],
    ]);
  });

  it('is about today: an older chat comes back with its next message, and all of them count', async () => {
    const stale = await chat();
    const answered = await chat();
    const both = await chat();
    const early = await chat();
    // 23:30 on 9 June in Toronto, already 10 June in UTC. The day began at 04:00 UTC.
    const now = new Date('2026-06-10T03:30:00.000Z');
    const lastNight = new Date('2026-06-09T03:59:59.999Z');
    const today = new Date('2026-06-09T04:00:00.000Z');

    async function place(c: Chat, token: string, at: Date) {
      const { id } = await say(c, token, 'Hello');
      await prisma.chatMessage.update({ where: { id }, data: { createdAt: at } });
      await prisma.chatConversation.update({ where: { id: c.id }, data: { lastMessageAt: at } });
    }
    await place(stale, ali, lastNight);
    await place(answered, ali, lastNight);
    await place(answered, operator, now);
    await place(both, ali, lastNight);
    await place(both, ali, now);
    await place(early, ali, today);
    expect(await badge(both)).toBe(2);

    vi.useFakeTimers({ toFake: ['Date'], now });
    expect((await updates()).data.messages.map((m) => [m.orderNo, m.unread, m.lastMessageAt])).toEqual([
      [both.orderNo, 2, now.toISOString()],
      [early.orderNo, 1, today.toISOString()],
    ]);
  });
});
