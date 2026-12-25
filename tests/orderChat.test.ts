import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsignmentStatus, Prisma } from '@prisma/client';
import pg from 'pg';
import {
  api,
  authHeader,
  cleanChat,
  cleanConsignments,
  ensureConsoleUser,
  getDriverToken,
  prisma,
  seedReference,
  TEST_DOMAIN,
  type Reference,
} from './helpers/api.js';
import { env } from '../src/config/env.js';
import { supabase } from '../src/config/supabase.js';
import { resetSendRateLimits } from '../src/modules/chat/chat.rateLimit.js';
import { syncOrderChatDriversTx } from '../src/modules/chat/chat.order.repository.js';
import { sendPush, type PushMessage } from '../src/utils/push.js';

// The call is what we check; no test may reach a real push service.
vi.mock('../src/utils/push.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/push.js')>()),
  sendPush: vi.fn(async () => undefined),
}));

/*
 * The chat inside one order: dispatch on one side, whoever has the order now on the
 * other. The rule that matters most is who may read what after the order changes hands,
 * so every request that can change a driver has a test of its own here.
 */

const HOUR = 3_600_000;
const START = { lat: 43.6, lng: -79.6, label: 'Depot' };
const ALI_PHONE = 'ExponentPushToken[chat-ali]';
const BILAL_PHONE = 'ExponentPushToken[chat-bilal]';

interface Person {
  id: string;
  token: string;
  /** Drivers only. */
  driverId?: string;
}

let ref: Reference;
let ahmed: Person;
let sara: Person;
let ali: Person & { driverId: string };
let bilal: Person & { driverId: string };

async function driverPerson(driverId: string, name: string, pushToken: string) {
  await prisma.driver.update({ where: { id: driverId }, data: { name } });
  const { id } = await prisma.user.update({ where: { driverId }, data: { name, pushToken } });
  return { id, driverId, token: await getDriverToken(driverId) };
}

beforeAll(async () => {
  ref = await seedReference();
  ahmed = await ensureConsoleUser({ email: `oc-ahmed@${TEST_DOMAIN}`, name: 'Ahmed' });
  sara = await ensureConsoleUser({ email: `oc-sara@${TEST_DOMAIN}`, name: 'Sara' });
  ali = await driverPerson(ref.driverId, 'Ali', ALI_PHONE);
  bilal = await driverPerson(ref.driverBId, 'Bilal', BILAL_PHONE);
});

beforeEach(async () => {
  await settle();
  env.ORDER_CHAT_ENABLED = 'true';
  await cleanChat();
  await prisma.route.deleteMany({});
  await cleanConsignments();
  await prisma.$executeRaw`DELETE FROM realtime.messages`;
  await prisma.driver.updateMany({ data: { active: true, onShift: true } });
  resetSendRateLimits();
  vi.mocked(sendPush).mockClear();
});

afterAll(() => {
  env.ORDER_CHAT_ENABLED = 'false';
});

/* ------------------------------------------------------------- helpers */

/** Pushes run detached from the request; give their lookups time to finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

let n = 0;

async function order(
  driverId: string | null,
  status: ConsignmentStatus = driverId ? 'ASSIGNED' : 'UNASSIGNED',
  data: Partial<Prisma.ConsignmentCreateManyInput> = {},
): Promise<string> {
  n += 1;
  const now = Date.now();
  const id = `oc-${String(n).padStart(4, '0')}`;
  await prisma.consignment.create({
    data: {
      id,
      orderNo: `OCH-${String(n).padStart(4, '0')}`,
      clientId: ref.clientId,
      driverId,
      status,
      assignedAt: driverId ? new Date(now - HOUR) : null,
      senderName: 'Depot',
      senderLine1: '1 Kennedy Rd',
      senderCity: 'Mississauga',
      receiverName: 'Sana',
      receiverLine1: '2 Main St',
      receiverCity: 'Toronto',
      receiverLat: 43.6 + (n % 40) * 0.0125,
      receiverLng: -79.6,
      pickupAfter: new Date(now - HOUR),
      pickupBefore: new Date(now + 2 * HOUR),
      deliverAfter: new Date(now),
      deliverBefore: new Date(now + 40 * HOUR),
      ...data,
    },
  });
  return id;
}

const as = (who: Person) => authHeader(who.token);
const chat = (conversationId: string) => `/api/chat/conversations/${conversationId}`;

const open = (orderId: string, who: Person) =>
  api.post(`/api/consignments/${orderId}/chat`).set(as(who));

/** The thread's id, opened by dispatch. */
async function threadOf(orderId: string): Promise<string> {
  const res = await open(orderId, ahmed);
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body.id;
}

const write = (conversationId: string, who: Person, body: string, clientMessageId = uuid()) =>
  api.post(`${chat(conversationId)}/messages`).set(as(who)).send({ body, clientMessageId });

const uuid = () => crypto.randomUUID();

async function say(conversationId: string, who: Person, body: string) {
  const res = await write(conversationId, who, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

const pngBuffer = () =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 7),
  ]);

const photo = (conversationId: string, who: Person) =>
  api
    .post(`${chat(conversationId)}/attachments`)
    .set(as(who))
    .field('clientMessageId', uuid())
    .attach('file', pngBuffer(), { filename: 'gate.png', contentType: 'image/png' });

const page = (conversationId: string, who: Person) =>
  api.get(`${chat(conversationId)}/messages`).set(as(who));

/** What this person reads in the thread, oldest first. */
async function reads(conversationId: string, who: Person): Promise<string[]> {
  const res = await page(conversationId, who);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.map((m: { body: string }) => m.body).reverse();
}

const read = (conversationId: string, who: Person, lastMessageId: string) =>
  api.post(`${chat(conversationId)}/read`).set(as(who)).send({ lastMessageId });

const members = async (conversationId: string) =>
  (await prisma.chatMember.findMany({ where: { conversationId } })).map((m) => m.userId);

const lines = async (conversationId: string) =>
  (
    await prisma.chatMessage.findMany({
      where: { conversationId, type: 'SYSTEM' },
      orderBy: { createdAt: 'asc' },
    })
  ).map((m) => m.body);

const pushes = async (): Promise<PushMessage[]> => {
  await settle();
  return vi
    .mocked(sendPush)
    .mock.calls.flatMap(([batch]) => batch)
    .filter((m) => m.data?.kind === 'chat-message');
};

/** What dispatch heard about order chats, and that nothing but the id travelled. */
async function signals(): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ topic: string; private: boolean; payload: object }[]>`
    SELECT topic, private, payload FROM realtime.messages
    WHERE event = 'order.chat.changed' ORDER BY inserted_at
  `;
  return rows.map(({ topic, private: isPrivate, payload }) => {
    // realtime.send stamps an id of its own only when the payload has none.
    const { id, op, ...rest } = payload as { id: string; op: string };
    expect({ topic, isPrivate, rest }).toEqual({
      topic: 'dispatch:tasks',
      isPrivate: true,
      rest: {},
    });
    return `${id}:${op}`;
  });
}

const listed = async (orderId: string, who: Person) => {
  const res = await api.get('/api/consignments?pageSize=100').set(as(who));
  return res.body.data.find((r: { id: string }) => r.id === orderId);
};
const job = async (orderId: string, who: Person) => {
  const res = await api
    .get('/api/drivers/me/consignments')
    .set(as(who))
    .set('X-App-Version', '1.2.0');
  return res.body.data.find((r: { id: string }) => r.id === orderId);
};
const detail = async (orderId: string, who: Person) => {
  const res = await api.get(`/api/consignments/${orderId}`).set(as(who));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { id: string; chatUnread?: number };
};

const assign = (orderId: string, driverId: string) =>
  api.post(`/api/consignments/${orderId}/assign`).set(as(ahmed)).send({ driverId });

interface PlannedRoute {
  id: string;
  version: number;
}

/** Plan this order for a driver, with one more that nobody chats on: a route needs two. */
async function plan(driverId: string, orderId: string | null, onto?: PlannedRoute) {
  const consignmentIds = [orderId ?? (await order(null)), await order(null)];
  const res = await api
    .post('/api/routes/plan')
    .set(as(ahmed))
    .send({
      driverId,
      consignmentIds,
      // Agreed to beforehand, as the console asks: it may be someone else's.
      moveIds: orderId ? [orderId] : [],
      clientKey: `oc-${(n += 1)}`,
      ...(onto ? { routeId: onto.id, version: onto.version } : { start: START }),
    });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body as PlannedRoute;
}

const sendRoute = async (routeId: string) => {
  const res = await api.post(`/api/routes/${routeId}/send`).set(as(ahmed));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

const cancelRoute = (route: PlannedRoute, body: object) =>
  api
    .delete(`/api/routes/${route.id}`)
    .set(as(ahmed))
    .send({ version: route.version, ...body });

/* ------------------------------------------------------------- the switch */

describe('while the switch is off', () => {
  it('refuses to open a chat for both sides, and nothing else mentions it', async () => {
    env.ORDER_CHAT_ENABLED = 'false';
    const id = await order(ali.driverId);

    for (const who of [ahmed, ali]) {
      const res = await open(id, who);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ORDER_CHAT_OFF');
      expect((await api.get('/api/auth/me').set(as(who))).body.orderChat).toBe(false);
      expect(await detail(id, who)).not.toHaveProperty('chatUnread');
    }
    expect(await listed(id, ahmed)).not.toHaveProperty('chatUnread');
    expect(await job(id, ali)).not.toHaveProperty('chatUnread');
    expect(await prisma.chatConversation.count()).toBe(0);
  });

  it('closes chats opened before, but still keeps them with the right driver', async () => {
    const id = await order(ali.driverId);
    const thread = await threadOf(id);
    env.ORDER_CHAT_ENABLED = 'false';

    for (const who of [ahmed, ali]) {
      expect((await page(thread, who)).body.error.code).toBe('ORDER_CHAT_OFF');
      expect((await write(thread, who, 'hello?')).body.error.code).toBe('ORDER_CHAT_OFF');
    }

    expect((await assign(id, bilal.driverId)).status).toBe(200);
    expect(await members(thread)).toEqual([bilal.id]);
  });

  it('says so in /me once it is on, and every count is there', async () => {
    const id = await order(ali.driverId);
    expect((await api.get('/api/auth/me').set(as(ali))).body.orderChat).toBe(true);
    expect((await listed(id, ahmed)).chatUnread).toBe(0);
    expect((await job(id, ali)).chatUnread).toBe(0);
    expect((await detail(id, ahmed)).chatUnread).toBe(0);
    expect((await detail(id, ali)).chatUnread).toBe(0);
  });
});

/* ---------------------------------------------------------------- opening */

describe('opening the chat of an order', () => {
  it('makes one thread for everybody, named by the main number', async () => {
    const id = await order(ali.driverId, 'ASSIGNED', { clientReference: ' EXT-77 ' });

    const first = await open(id, ahmed);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      type: 'ORDER',
      name: 'EXT-77',
      counterpart: null,
      members: [{ userId: ali.id }],
      order: {
        consignmentId: id,
        number: 'EXT-77',
        driver: { id: ali.driverId, name: 'Ali' },
        closed: null,
        people: [],
      },
    });

    for (const who of [ahmed, sara, ali]) {
      const again = await open(id, who);
      expect(again.status).toBe(200);
      expect(again.body.id).toBe(first.body.id);
    }
    expect((await api.get(chat(first.body.id)).set(as(sara))).body).toMatchObject({
      name: 'EXT-77',
      order: { number: 'EXT-77' },
    });
  });

  it('makes one thread when several people open it at the same moment', async () => {
    const id = await order(ali.driverId);
    const all = await Promise.all([open(id, ahmed), open(id, ali), open(id, sara)]);

    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(await members(all[0].body.id)).toEqual([ali.id]);
  });

  it('lets the driver be the first to write', async () => {
    const id = await order(ali.driverId);
    const res = await open(id, ali);
    expect(res.status).toBe(201);
    await say(res.body.id, ali, 'The gate is closed');
    expect(await reads(res.body.id, ahmed)).toEqual(['The gate is closed']);
  });

  it('answers a driver the same for an order that is not his and one that does not exist', async () => {
    const id = await order(bilal.driverId);
    const [notHis, unknown] = [await open(id, ali), await open('no-such-order', ali)];
    expect(notHis.status).toBe(403);
    expect(unknown.status).toBe(403);
    expect(unknown.body).toEqual(notHis.body);
    expect((await open('no-such-order', ahmed)).status).toBe(404);
  });

  it.each([
    ['FAILED', /Failed/],
    ['CANCELLED', /Cancelled/],
  ] as const)('is closed for the driver of a %s order, and says why', async (status, words) => {
    const id = await order(ali.driverId, status);
    expect((await open(id, ali)).status).toBe(403);
    const { body } = await open(id, ahmed);
    expect(body.order.closed.code).toBe(status);
    expect(body.order.closed.message).toMatch(words);
  });

  it('is closed while nobody has the order, and while its driver cannot sign in', async () => {
    const free = await open(await order(null), ahmed);
    expect(free.body.order).toMatchObject({
      driver: null,
      closed: { code: 'NO_DRIVER', message: 'Assign a driver to chat' },
    });
    expect(free.body.members).toEqual([]);

    const carl = await prisma.driver.create({ data: { name: 'Carl', code: `oc-carl-${uuid()}` } });
    const { body } = await open(await order(carl.id), ahmed);
    expect(body.order.closed.code).toBe('NO_LOGIN');
    expect(body.order.closed.message).toContain('Carl');
  });

  it('is closed until the route is Sent, then opens', async () => {
    const id = await order(ali.driverId);
    const route = await plan(ali.driverId, id);

    expect((await open(id, ali)).status).toBe(403);
    expect((await open(id, ahmed)).body.order.closed.code).toBe('NOT_SENT');

    await sendRoute(route.id);
    expect((await open(id, ali)).status).toBe(200);
    expect((await open(id, ahmed)).body.order.closed).toBeNull();
  });

  it('stays open after delivery', async () => {
    const id = await order(ali.driverId, 'DELIVERED');
    const thread = await threadOf(id);
    await say(thread, ahmed, 'Did they sign?');
    await say(thread, ali, 'Yes');
    expect(await reads(thread, ali)).toEqual(['Did they sign?', 'Yes']);
  });
});

/* ---------------------------------------------------------------- writing */

describe('writing', () => {
  it('lets every operator and the driver talk, and names them all', async () => {
    const id = await order(ali.driverId);
    const thread = await threadOf(id);
    await say(thread, ahmed, 'Where are you?');
    await say(thread, ali, 'At the gate');
    await say(thread, sara, 'Go to dock 4');

    const all = ['Where are you?', 'At the gate', 'Go to dock 4'];
    for (const who of [ahmed, sara, ali]) expect(await reads(thread, who)).toEqual(all);

    const { meta } = (await page(thread, ali)).body;
    expect(meta.order.people).toEqual([
      { id: ahmed.id, name: 'Ahmed', role: 'operator' },
      { id: ali.id, name: 'Ali', role: 'driver' },
      { id: sara.id, name: 'Sara', role: 'operator' },
    ]);
  });

  it('pushes to the driver with the number first, and to nobody when he writes', async () => {
    const id = await order(ali.driverId, 'ASSIGNED', { clientReference: 'EXT-9' });
    const thread = await threadOf(id);

    await say(thread, ahmed, 'where are you?');
    expect(await pushes()).toEqual([
      {
        to: ALI_PHONE,
        title: 'EXT-9',
        body: 'Ahmed: where are you?',
        data: { kind: 'chat-message', conversationId: thread, consignmentId: id },
      },
    ]);

    vi.mocked(sendPush).mockClear();
    await say(thread, ali, 'outside');
    expect(await pushes()).toEqual([]);
  });

  it('answers a repeated send with the first message, and pushes once', async () => {
    const thread = await threadOf(await order(ali.driverId));
    const key = uuid();
    const [first, again] = [
      await write(thread, ahmed, 'dock 4', key),
      await write(thread, ahmed, 'dock 4', key),
    ];
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toEqual(first.body);
    expect(await pushes()).toHaveLength(1);
  });

  it('survives a push that fails', async () => {
    const lost: unknown[] = [];
    const onLost = (reason: unknown) => lost.push(reason);
    process.on('unhandledRejection', onLost);
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(sendPush).mockRejectedValueOnce(new Error('push service down'));

    await say(await threadOf(await order(ali.driverId)), ahmed, 'hello');
    await settle();

    process.off('unhandledRejection', onLost);
    quiet.mockRestore();
    expect(lost).toEqual([]);
  });

  it('is refused while the driver side is closed, in the words of the box, and stores nothing', async () => {
    const upload = vi.spyOn(supabase.storage, 'from');
    const cases = [
      [await order(null), 'NO_DRIVER'],
      [await order(ali.driverId, 'CANCELLED'), 'CANCELLED'],
      [await order(ali.driverId, 'FAILED'), 'FAILED'],
    ] as const;
    const waiting = await order(ali.driverId);
    await plan(ali.driverId, waiting);

    for (const [id, code] of [...cases, [waiting, 'NOT_SENT'] as const]) {
      const opened = (await open(id, ahmed)).body;
      for (const res of [await write(opened.id, ahmed, 'hello'), await photo(opened.id, ahmed)]) {
        expect(res.status, code).toBe(409);
        expect(res.body.error).toMatchObject({
          code: 'CHAT_CLOSED',
          message: opened.order.closed.message,
          details: { reason: code },
        });
      }
    }
    expect(upload).not.toHaveBeenCalled();
    upload.mockRestore();
    expect(await prisma.chatMessage.count({ where: { type: 'TEXT' } })).toBe(0);
    expect(await pushes()).toEqual([]);
  });

  it('carries photos like any other chat', async () => {
    const thread = await threadOf(await order(ali.driverId));
    const sent = await photo(thread, ali);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const link = await api
      .get(`${chat(thread)}/messages/${sent.body.id}/attachment`)
      .set(as(sara));
    expect(link.status).toBe(200);
    expect(link.body.name).toBe('gate.png');
  });
});

/* ------------------------------------------- every path that changes a driver */

/**
 * A thread Ali and dispatch have written in, on an order that is his. Then `change` runs,
 * and this says what must be true whichever request it was.
 */
async function afterChange(
  orderId: string,
  change: (orderId: string) => Promise<unknown>,
  expected: { to: Person | null; line: string },
) {
  const thread = await threadOf(orderId);
  await say(thread, ahmed, 'For Ali only');
  const picture = (await photo(thread, ali)).body.id as string;
  const before = await reads(thread, ahmed);

  await change(orderId);

  // The old driver is out at once, on every door.
  for (const res of [
    await page(thread, ali),
    await write(thread, ali, 'still here'),
    await open(orderId, ali),
    await api.get(`${chat(thread)}/messages/${picture}/attachment`).set(as(ali)),
  ]) {
    expect(res.status).toBe(403);
  }

  expect(await lines(thread)).toEqual([expected.line]);
  expect(await members(thread)).toEqual(expected.to ? [expected.to.id] : []);
  expect(await reads(thread, ahmed)).toEqual([...before, expected.line]);

  if (expected.to) {
    // The new driver reads from the line onward: no older words, photos or names.
    const res = await page(thread, expected.to);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.map((m: { body: string }) => m.body)).toEqual([expected.line]);
    expect(res.body.meta.order.people).toEqual([]);
    expect(
      (await api.get(`${chat(thread)}/messages/${picture}/attachment`).set(as(expected.to))).status,
    ).toBe(404);
    expect((await read(thread, expected.to, picture)).status).toBe(404);
    await say(thread, ahmed, 'For the new driver');
    expect(await reads(thread, expected.to)).toEqual([expected.line, 'For the new driver']);
  }
  return thread;
}

const ok = async (request: PromiseLike<{ status: number; body: unknown }>) => {
  const res = await request;
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
};
const post = (path: string, body: object) => ok(api.post(path).set(as(ahmed)).send(body));

const CHANGED = 'Driver changed: Ali → Bilal';
const REMOVED = 'Driver removed: Ali';

describe('every path that changes the driver moves the chat with it', () => {
  it('assign, over a driver who had it', async () => {
    await afterChange(await order(ali.driverId), (id) => ok(assign(id, bilal.driverId)), {
      to: bilal,
      line: CHANGED,
    });
  });

  it('unassign, and an assign from the queue later', async () => {
    const id = await order(ali.driverId);
    const thread = await afterChange(
      id,
      () => ok(api.delete(`/api/consignments/${id}/assign`).set(as(ahmed))),
      { to: null, line: REMOVED },
    );

    await ok(assign(id, bilal.driverId));
    expect(await lines(thread)).toEqual([REMOVED, 'Driver assigned: Bilal']);
    expect(await reads(thread, bilal)).toEqual(['Driver assigned: Bilal']);
    expect((await page(thread, ali)).status).toBe(403);
  });

  it('bulk assign', async () => {
    const others = [await order(ali.driverId), await order(null)];
    await afterChange(
      await order(ali.driverId),
      (id) =>
        post('/api/consignments/assign-bulk', {
          consignmentIds: [id, ...others],
          driverId: bilal.driverId,
        }),
      { to: bilal, line: CHANGED },
    );
    // An order nobody chatted on gets no thread from a new driver.
    expect(await prisma.chatConversation.count()).toBe(1);
  });

  it('bulk unassign', async () => {
    await afterChange(
      await order(ali.driverId),
      (id) => post('/api/consignments/unassign-bulk', { consignmentIds: [id] }),
      { to: null, line: REMOVED },
    );
  });

  it('Change status, with another driver on a job already begun', async () => {
    await afterChange(
      await order(ali.driverId, 'EN_ROUTE_TO_DELIVERY', { pickedUpAt: new Date() }),
      (id) =>
        post('/api/consignments/override-status', {
          consignmentIds: [id],
          status: 'EN_ROUTE_TO_DELIVERY',
          reason: 'Van broke down',
          driverId: bilal.driverId,
          driverForAll: true,
        }),
      { to: bilal, line: CHANGED },
    );
  });

  it('Change status, back to Unassigned', async () => {
    await afterChange(
      await order(ali.driverId, 'AT_PICKUP'),
      (id) =>
        post('/api/consignments/override-status', {
          consignmentIds: [id],
          status: 'UNASSIGNED',
          reason: 'Wrong driver',
        }),
      { to: null, line: REMOVED },
    );
  });

  it.each(['withdraw', 'retract'] as const)(
    'Ops Log: a cancellation keeps him, and %s takes him off',
    async (close) => {
      const admin = await ensureConsoleUser({
        email: `oc-admin@${TEST_DOMAIN}`,
        name: 'Admin',
        role: 'admin',
      });
      const id = await order(ali.driverId);
      const notes = `/api/consignments/${id}/notes`;

      await afterChange(
        id,
        async () => {
          await post(notes, {
            kind: 'CANCELLATION',
            body: 'No longer needed',
            contactName: 'Sana',
            contactChannel: 'PHONE',
          });
          const [thread] = await prisma.chatConversation.findMany();
          expect(await members(thread.id)).toEqual([ali.id]);
          expect(await lines(thread.id)).toEqual([]);

          const note = await prisma.consignmentNote.findFirstOrThrow({ where: { consignmentId: id } });
          await ok(
            api.post(`${notes}/${note.id}/${close}`).set(as(admin)).send({ reason: 'They want it' }),
          );
        },
        { to: null, line: REMOVED },
      );
    },
  );

  it('planning a new route, where he sees the chat only once it is Sent', async () => {
    const id = await order(ali.driverId, 'EN_ROUTE_TO_PICKUP');
    await afterChange(
      id,
      async () => {
        const route = await plan(bilal.driverId, id);
        const thread = await prisma.chatConversation.findFirstOrThrow();
        expect(await members(thread.id)).toEqual([bilal.id]);
        expect((await page(thread.id, bilal)).status).toBe(403);
        await sendRoute(route.id);
      },
      { to: bilal, line: CHANGED },
    );
  });

  it('adding it to a route he already has', async () => {
    const route = await plan(bilal.driverId, null);
    await afterChange(
      await order(ali.driverId),
      async (id) => {
        await plan(bilal.driverId, id, route);
        await sendRoute(route.id);
      },
      { to: bilal, line: CHANGED },
    );
  });

  it('cancelling a route, its orders back to the queue', async () => {
    const id = await order(ali.driverId);
    const route = await plan(ali.driverId, id);
    await sendRoute(route.id);
    await afterChange(id, () => ok(cancelRoute(route, { orders: 'unassign' })), {
      to: null,
      line: REMOVED,
    });
  });
});

describe('a driver without an app login', () => {
  const carlPerson = async () =>
    (await prisma.driver.create({ data: { name: 'Carl', code: `oc-carl-${uuid()}`, onShift: true } }))
      .id;
  const unassign = (id: string) => api.delete(`/api/consignments/${id}/assign`).set(as(ahmed));

  it('is named when he gets the order and when he loses it, though he is never in the chat', async () => {
    const carl = await carlPerson();
    const id = await order(ali.driverId);
    const thread = await threadOf(id);

    await ok(assign(id, carl));
    expect(await members(thread)).toEqual([]);
    await ok(assign(id, bilal.driverId));
    expect(await members(thread)).toEqual([bilal.id]);
    await post('/api/consignments/assign-bulk', { consignmentIds: [id], driverId: carl });
    await ok(unassign(id));
    await ok(assign(id, carl));
    await post('/api/consignments/override-status', {
      consignmentIds: [id],
      status: 'UNASSIGNED',
      reason: 'Wrong driver',
    });

    expect(await lines(thread)).toEqual([
      'Driver changed: Ali → Carl',
      'Driver changed: Carl → Bilal',
      'Driver changed: Bilal → Carl',
      'Driver removed: Carl',
      'Driver assigned: Carl',
      'Driver removed: Carl',
    ]);
  });
});

describe('what does not change the driver leaves the chat alone', () => {
  it('status steps, and a job begun that moves to another route of the same driver', async () => {
    const id = await order(ali.driverId);
    await sendRoute((await plan(ali.driverId, id)).id);
    const thread = await threadOf(id);
    await say(thread, ahmed, 'Gate code 12');

    await ok(
      api
        .post('/api/consignments/status-bulk')
        .set(as(ali))
        .send({ consignmentIds: [id], status: 'EN_ROUTE_TO_PICKUP' }),
    );
    expect(await reads(thread, ali)).toEqual(['Gate code 12']);

    // Given to him again: it starts over at Assigned.
    await sendRoute((await plan(ali.driverId, id)).id);
    expect((await prisma.consignment.findUniqueOrThrow({ where: { id } })).status).toBe('ASSIGNED');
    expect(await reads(thread, ali)).toEqual(['Gate code 12']);
  });

  it('cancelling a route with its orders keeps him, closed, until he gets it back', async () => {
    const id = await order(ali.driverId);
    const route = await plan(ali.driverId, id);
    await sendRoute(route.id);
    const thread = await threadOf(id);
    await say(thread, ahmed, 'Gate code 12');

    await ok(cancelRoute(route, { orders: 'cancel', reason: 'Customer closed' }));
    expect(await members(thread)).toEqual([ali.id]);
    expect((await page(thread, ali)).status).toBe(403);
    expect(await lines(thread)).toEqual([]);

    await post('/api/consignments/override-status', {
      consignmentIds: [id],
      status: 'ASSIGNED',
      reason: 'They opened after all',
    });
    expect(await reads(thread, ali)).toEqual(['Gate code 12']);
  });

  it('gives a driver who gets the order a second time only what is said from then on', async () => {
    const id = await order(ali.driverId);
    const thread = await threadOf(id);
    await say(thread, ali, 'First time');
    await ok(assign(id, bilal.driverId));
    await say(thread, bilal, 'Bilal here');
    await ok(assign(id, ali.driverId));

    expect(await reads(thread, ali)).toEqual(['Driver changed: Bilal → Ali']);
    expect(await reads(thread, sara)).toEqual([
      'First time',
      CHANGED,
      'Bilal here',
      'Driver changed: Bilal → Ali',
    ]);
  });

  it('seats a driver whose login came after the order, on the next open or message', async () => {
    const id = await order(ali.driverId);
    await prisma.user.update({ where: { id: ali.id }, data: { driverId: null } });
    const thread = await threadOf(id);
    expect(await members(thread)).toEqual([]);

    await prisma.user.update({ where: { id: ali.id }, data: { driverId: ali.driverId } });
    await say(thread, ahmed, 'Can you see this?');
    expect(await members(thread)).toEqual([ali.id]);
    expect(await reads(thread, ali)).toEqual(['Can you see this?']);

    await prisma.chatMember.deleteMany({});
    expect((await open(id, ali)).status).toBe(200);
    expect(await members(thread)).toEqual([ali.id]);
    expect(await lines(thread)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ races */

describe('a driver change at the same moment', () => {
  /** Hold the order as a reassignment does, and finish it when told. */
  async function swapInProgress(orderId: string) {
    let finish = () => {};
    const go = new Promise<void>((resolve) => (finish = resolve));
    let locked = () => {};
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await tx.consignment.update({ where: { id: orderId }, data: { driverId: bilal.driverId } });
        await syncOrderChatDriversTx(tx, [{ id: orderId, driverId: ali.driverId }], ahmed.id);
        locked();
        await go;
      },
      { timeout: 15_000 },
    );
    await holding;
    return async () => {
      finish();
      await done;
    };
  }
  /** Whether a request is still waiting after a moment. */
  const waits = async (request: Promise<unknown>) =>
    Promise.race([request.then(() => false), settle().then(() => true)]);

  it('refuses the old driver, whose message would have reached the new one', async () => {
    const id = await order(ali.driverId);
    const thread = await threadOf(id);
    const finish = await swapInProgress(id);
    const late = write(thread, ali, 'Private to dispatch').then((r) => r);
    expect(await waits(late)).toBe(true);
    await finish();

    expect((await late).status).toBe(403);
    expect(await reads(thread, bilal)).toEqual([CHANGED]);
  });

  it('refuses the operator, who was writing to the old driver', async () => {
    const id = await order(ali.driverId);
    const thread = await threadOf(id);
    const finish = await swapInProgress(id);
    const late = write(thread, ahmed, 'Ali, call me').then((r) => r);
    expect(await waits(late)).toBe(true);
    await finish();

    expect((await late).status).toBe(409);
    expect(await reads(thread, bilal)).toEqual([CHANGED]);
    expect(await pushes()).toEqual([]);
  });

  it('pushes a stored message to the driver it was written to, never to the next one', async () => {
    const id = await order(ali.driverId);
    const thread = await threadOf(id);
    let release = () => {};
    const changed = new Promise<void>((resolve) => (release = resolve));
    // The phone is looked up after the message is stored. Here the order moves first.
    const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      const sent = args[0] as string | { text?: string };
      const text = typeof sent === 'string' ? sent : (sent?.text ?? '');
      if (!text.includes('"pushToken"')) return query.apply(this, args);
      const late = changed.then(() => query.apply(this, args));
      return typeof args.at(-1) === 'function' ? undefined : late;
    } as never);

    await say(thread, ahmed, 'Ali, call me');
    await say(thread, ali, 'Private to dispatch');
    await ok(assign(id, bilal.driverId));
    release();
    const sent = await pushes();
    spy.mockRestore();

    expect(sent.map((m) => [m.to, m.body])).toEqual([[ALI_PHONE, 'Ahmed: Ali, call me']]);
  });

  it('never makes a thread with a driver who has just lost the order', async () => {
    const id = await order(ali.driverId);
    const finish = await swapInProgress(id);
    const opened = open(id, ahmed).then((r) => r);
    expect(await waits(opened)).toBe(true);
    await finish();
    expect(await members((await opened).body.id)).toEqual([bilal.id]);
  });
});

/* ----------------------------------------------------------------- unread */

describe('unread counts', () => {
  it('counts driver messages for dispatch, and one operator reading clears it for all', async () => {
    const id = await order(ali.driverId);
    const quiet = await order(ali.driverId);
    const thread = await threadOf(id);
    await say(thread, ahmed, 'one of ours');
    const first = await say(thread, ali, 'one');
    const last = await say(thread, ali, 'two');

    expect((await listed(id, sara)).chatUnread).toBe(2);
    expect((await listed(quiet, sara)).chatUnread).toBe(0);
    expect((await detail(id, sara)).chatUnread).toBe(2);

    expect((await read(thread, ahmed, last.id)).status).toBe(200);
    expect((await listed(id, sara)).chatUnread).toBe(0);
    // A slow tab cannot move the mark back.
    await read(thread, sara, first.id);
    expect((await detail(id, sara)).chatUnread).toBe(0);
  });

  it('counts dispatch messages for the driver, never lines, and from his own time on', async () => {
    const id = await order(ali.driverId);
    const thread = await threadOf(id);
    await say(thread, ahmed, 'to Ali');
    await say(thread, ali, 'my own');
    expect((await job(id, ali)).chatUnread).toBe(1);
    expect((await detail(id, ali)).chatUnread).toBe(1);

    await ok(assign(id, bilal.driverId));
    expect((await job(id, bilal)).chatUnread).toBe(0);
    // What Ali wrote still waits for an answer; the line itself is nobody's message.
    expect((await listed(id, ahmed)).chatUnread).toBe(1);

    const last = await say(thread, sara, 'to Bilal');
    expect((await job(id, bilal)).chatUnread).toBe(1);
    await read(thread, bilal, last.id);
    expect((await job(id, bilal)).chatUnread).toBe(0);
    expect((await listed(id, ahmed)).chatUnread).toBe(1);
  });

  it('counts delivered jobs too, on the paged list', async () => {
    const id = await order(ali.driverId, 'DELIVERED', { deliveredAt: new Date() });
    await say(await threadOf(id), ahmed, 'Did they sign?');
    const res = await api
      .get('/api/drivers/me/consignments?scope=delivered&page=1&pageSize=20')
      .set(as(ali));
    expect(res.body.data).toMatchObject([{ id, chatUnread: 1 }]);
  });
});

/* ----------------------------------------------------- the ordinary Chat page */

describe('the Chat page', () => {
  it('leaves order chats out, with their unread messages', async () => {
    const thread = await threadOf(await order(ali.driverId));
    await say(thread, ahmed, 'to the driver');
    await say(thread, ali, 'to dispatch');
    const direct = await api
      .post('/api/chat/conversations/direct')
      .set(as(ahmed))
      .send({ userId: ali.id });

    for (const who of [ali, ahmed]) {
      const { body } = await api.get('/api/chat/conversations').set(as(who));
      expect(body.data.map((c: { id: string }) => c.id)).toEqual([direct.body.id]);
      expect(body.meta.totalUnread).toBe(0);
    }
  });

  it('cannot rename an order chat or change who is in it', async () => {
    const thread = await threadOf(await order(ali.driverId));
    for (const res of [
      await api.patch(chat(thread)).set(as(ahmed)).send({ name: 'Mine' }),
      await api.post(`${chat(thread)}/members`).set(as(ahmed)).send({ userIds: [sara.id] }),
      await api.delete(`${chat(thread)}/members/${ali.id}`).set(as(ahmed)),
      await api.post(`${chat(thread)}/leave`).set(as(ahmed)),
      await api.post(`${chat(thread)}/leave`).set(as(ali)),
    ]) {
      expect(res.status).toBe(409);
    }
    expect(await members(thread)).toEqual([ali.id]);
  });

  it('still keeps an operator out of a direct message that is not theirs', async () => {
    const direct = await api
      .post('/api/chat/conversations/direct')
      .set(as(ahmed))
      .send({ userId: ali.id });
    expect((await page(direct.body.id, sara)).status).toBe(403);
    expect((await page(direct.body.id, ahmed)).body.meta).not.toHaveProperty('order');
  });
});

/* ---------------------------------------------------------------- signals */

describe('the signal to dispatch', () => {
  it('says which order and who wrote, and once when it is read', async () => {
    const id = await order(ali.driverId);
    const thread = await threadOf(id);
    expect(await signals()).toEqual([]);

    await say(thread, ahmed, 'hello');
    const last = await say(thread, ali, 'hi');
    await read(thread, ahmed, last.id);
    await read(thread, sara, last.id);
    await ok(assign(id, bilal.driverId));

    expect(await signals()).toEqual([`${id}:staff`, `${id}:driver`, `${id}:read`, `${id}:staff`]);
  });

  it('sends nothing for the ordinary chats, or when a driver reads', async () => {
    const direct = await api
      .post('/api/chat/conversations/direct')
      .set(as(ahmed))
      .send({ userId: ali.id });
    await say(direct.body.id, ahmed, 'hello');
    await say(direct.body.id, ali, 'hi');
    const thread = await threadOf(await order(ali.driverId));
    const message = await say(thread, ahmed, 'hello');
    await prisma.$executeRaw`DELETE FROM realtime.messages`;
    await read(thread, ali, message.id);
    expect(await signals()).toEqual([]);
  });

  it('reaches the driver as the same message the API answers with', async () => {
    const thread = await threadOf(await order(ali.driverId));
    const message = await say(thread, ahmed, 'hello');
    const rows = await prisma.$queryRaw<{ topic: string; payload: object }[]>`
      SELECT topic, payload FROM realtime.messages WHERE event = 'chat.message.created'
    `;
    expect(rows).toEqual([{ topic: `chat:${ali.id}:inbox`, payload: message }]);
  });
});

it('goes with its order when the order is deleted', async () => {
  const id = await order(ali.driverId);
  await say(await threadOf(id), ahmed, 'hello');
  await prisma.consignment.delete({ where: { id } });
  expect(await prisma.chatConversation.count()).toBe(0);
  expect(await prisma.chatMessage.count()).toBe(0);
  expect(await prisma.chatMember.count()).toBe(0);
});
