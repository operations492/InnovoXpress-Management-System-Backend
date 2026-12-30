import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Prisma } from '@prisma/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  authHeader,
  cleanConsignments,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { buildConsignment } from './helpers/factory.js';
import app from '../src/app.js';
import { bulkAssignSchema, MAX_BULK_ASSIGN } from '../src/schemas/bulkAssign.schema.js';
import {
  bulkUnassignSchema,
  importConsignmentsSchema,
  pinsBulkSchema,
} from '../src/schemas/consignment.schema.js';
import { overrideStatusSchema } from '../src/schemas/overrideStatus.schema.js';
import { generateOrderNos } from '../src/utils/orderNo.js';

/*
 * The Excel import saves its rows in blocks. What matters: an imported order is the
 * same as a typed one, one bad row stops nobody else, and sending the same rows again
 * after a lost answer never makes a second order.
 */

const DOCK = { lat: 43.6532, lng: -79.3832 };
const HOUSE = { lat: 43.65321098765432, lng: -79.38318234567891 };

type Body = Record<string, unknown>;
interface ImportAnswer {
  created: { index: number; id: string; orderNo: string }[];
  failed: { index: number; code: string; message: string }[];
  counts: { requested: number; created: number; failed: number };
}

let ref: Reference;
let operator: string;
let driver: string;
/** Rows an order may not use, or may use although they are retired. */
let retiredClientId: string;
let retiredLevelId: string;
let retiredFreightId: string;
let retiredServiceId: string;
let automaticServiceId: string;
let serviceIds: string[];

beforeAll(async () => {
  ref = await seedReference();
  operator = await getToken();
  driver = await getDriverToken(ref.driverId);

  retiredClientId = (
    await prisma.client.create({ data: { name: 'Gone Ltd', code: 'GON', active: false } })
  ).id;
  retiredLevelId = (await prisma.serviceLevel.create({ data: { name: 'Pigeon', active: false } })).id;
  retiredFreightId = (await prisma.freightItem.create({ data: { name: 'Crate', active: false } })).id;
  retiredServiceId = (
    await prisma.additionalService.create({ data: { name: 'Gift wrap', active: false } })
  ).id;
  automaticServiceId = (
    await prisma.additionalService.findFirstOrThrow({ where: { trigger: 'AFTER_HOURS' } })
  ).id;
  serviceIds = (
    await prisma.additionalService.findMany({
      where: { active: true, trigger: 'MANUAL' },
      orderBy: { sortOrder: 'asc' },
      take: 2,
    })
  ).map((s) => s.id);
});

beforeEach(async () => {
  await cleanConsignments();
  await clearFeed();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ helpers */

const row = (over: Body = {}): Body => buildConsignment(ref.clientId, over);
const receiver = (over: Body = {}): Body => ({ ...(row().receiver as Body), ...over });
const sender = (over: Body = {}): Body => ({ ...(row().sender as Body), ...over });
const keysFor = (rows: unknown[], id: string = randomUUID()) => rows.map((_, i) => `${id}:${i + 2}`);

const post = (path: string, body: Body, token = operator) =>
  api.post(`/api/consignments${path}`).set(authHeader(token)).send(body);

async function send(rows: unknown[], keys?: string[]): Promise<ImportAnswer> {
  const res = await post('/import', { rows, ...(keys ? { keys } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ImportAnswer;
}

/** The sequence at the end of an order number. */
const seqOf = (orderNo: string) => Number(orderNo.slice(-4));
const stored = (where: Prisma.ConsignmentWhereInput = {}) =>
  prisma.consignment.findMany({ where, orderBy: { orderNo: 'asc' } });

const feed = async () =>
  (
    await prisma.$queryRaw<{ payload: { id: string; op: string; ids?: string[] } }[]>`
      select payload from realtime.messages where topic = 'dispatch:tasks' order by inserted_at`
  ).map((r) => r.payload);
const clearFeed = () =>
  prisma.$executeRaw`delete from realtime.messages where topic = 'dispatch:tasks'`;

interface Tap {
  /** Runs before a statement is sent. A promise holds the statement back. */
  before?: (text: string) => void | Promise<unknown>;
  /** Runs after it has been executed, before the backend hears the answer. */
  after?: (text: string) => void | Promise<unknown>;
}

/** Stands between the backend and Postgres, for every statement. */
function tap({ before, after }: Tap) {
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  return vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: unknown,
    ...args: unknown[]
  ) {
    const first = args[0] as string | { text?: string };
    const text = typeof first === 'string' ? first : (first?.text ?? '');
    const run = async () => {
      await before?.(text);
    };
    const last = args.at(-1);
    if (typeof last === 'function') {
      // The pool's own style, outside a transaction. Without an answer to return.
      const done = last as (err: unknown, res?: unknown) => void;
      args[args.length - 1] = (err: unknown, res?: unknown) =>
        void Promise.resolve(err ? undefined : after?.(text)).then(() => done(err, res), done);
      void run().then(() => query.apply(this, args), done);
      return undefined;
    }
    return run()
      .then(() => query.apply(this, args))
      .then(async (res) => {
        await after?.(text);
        return res;
      });
  } as never);
}

/** Every statement sent while `work` runs, connection set-up left out. */
async function statementsOf(work: () => Promise<unknown>): Promise<string[]> {
  const sent: string[] = [];
  const spy = tap({
    before: (text) => {
      if (!text.startsWith('SET extra_float_digits')) sent.push(text);
    },
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return sent;
}

/** Holds back the first statement that matches until `until` is done. */
function holdFirst(match: RegExp, until: () => Promise<unknown>) {
  let held = false;
  return tap({
    before: (text) => {
      if (held || !match.test(text)) return;
      held = true;
      return until();
    },
  });
}

const INSERT_ORDERS = /INSERT INTO "public"\."consignments"/i;

/* ================================================== an imported order is an order */

describe('an imported order', () => {
  /** What may differ between two orders with the same body. */
  const VARIES = ['id', 'orderNo', 'clientReference', 'importKey', 'createdAt', 'updatedAt'];
  const bare = (o: object) =>
    Object.fromEntries(Object.entries(o).filter(([k]) => !VARIES.includes(k)));

  it('is stored exactly like a typed one, with its items, services and history', async () => {
    const body = row({
      priority: 'HIGH',
      serviceLevelId: ref.serviceLevelId,
      freightItemId: retiredFreightId,
      // Twice the same box is one charge.
      additionalServiceIds: [...serviceIds, serviceIds[0]],
      items: [
        { barcode: 'A1', description: 'First', qty: 3, weightLb: 1.125, lengthIn: 10, widthIn: 7, heightIn: 5 },
        { description: 'Second' },
        { description: 'Third', qty: 2, weightLb: 0 },
      ],
      clientReference: '   ',
    });
    const typed = await post('/', body);
    expect(typed.status).toBe(201);
    const { created, failed, counts } = await send([body], keysFor([body]));

    expect(failed).toEqual([]);
    expect(counts).toEqual({ requested: 1, created: 1, failed: 0 });
    const [a, b] = await Promise.all(
      [typed.body.id as string, created[0].id].map((id) =>
        prisma.consignment.findUniqueOrThrow({
          where: { id },
          include: { items: { orderBy: { id: 'asc' } }, services: true, trackingEvents: true },
        }),
      ),
    );
    // Left blank, the order number is the reference.
    expect(b.clientReference).toBe(b.orderNo);
    expect(a.importKey).toBeNull();

    const { items: itemsA, services: servicesA, trackingEvents: eventsA, ...orderA } = a;
    const { items: itemsB, services: servicesB, trackingEvents: eventsB, ...orderB } = b;
    expect(bare(orderB)).toEqual(bare(orderA));
    const item = ({ id, consignmentId, createdAt, updatedAt, ...rest }: (typeof itemsA)[number]) =>
      JSON.parse(JSON.stringify(rest));
    expect(itemsB.map(item)).toEqual(itemsA.map(item));
    expect(itemsB.map((i) => i.description)).toEqual(['First', 'Second', 'Third']);
    expect(servicesB.map((s) => s.additionalServiceId).sort()).toEqual([...serviceIds].sort());
    expect(servicesA).toHaveLength(servicesB.length);
    const event = ({ id, consignmentId, recordedAt, ...rest }: (typeof eventsA)[number]) => rest;
    expect(eventsB.map(event)).toEqual(eventsA.map(event));

    // The key is the import's own business.
    const seen = await api.get(`/api/consignments/${b.id}`).set(authHeader(operator));
    expect(seen.body.items.map((i: { description: string }) => i.description)).toEqual([
      'First',
      'Second',
      'Third',
    ]);
    expect(JSON.stringify(seen.body)).not.toContain('importKey');
  });

  it('gets its billable distance afterwards when it has both pins', async () => {
    const pinned = row({ sender: sender(DOCK), receiver: receiver({ lat: 43.7001, lng: -79.4163 }) });
    const { created } = await send([pinned, row()], keysFor([1, 2]));

    await vi.waitFor(async () => {
      const [first] = await stored({ id: created[0].id });
      expect(first.billableDistanceM).toBeGreaterThan(0);
    });
  });
});

/* ======================================================== one bad row, one refusal */

describe('bad rows', () => {
  it('are refused in the words of the single create, and the rest get numbers in sheet order', async () => {
    expect((await post('/', row({ clientReference: 'TAKEN' }))).status).toBe(201);

    /** Refusals that need the database, asked of the single create too. */
    const refused: Body[] = [
      row({ clientId: 'nobody' }),
      row({ clientId: retiredClientId }),
      row({ serviceLevelId: 'nothing' }),
      row({ serviceLevelId: retiredLevelId }),
      row({ freightItemId: 'nothing' }),
      row({ additionalServiceIds: [serviceIds[0], 'nothing'] }),
      row({ additionalServiceIds: [retiredServiceId] }),
      row({ additionalServiceIds: [automaticServiceId] }),
      row({ clientReference: ' TAKEN ' }),
      // Two faults: the first one in the single create's order is the one named.
      row({ serviceLevelId: retiredLevelId, clientReference: 'TAKEN' }),
    ];
    const typed: { code: string; message: string }[] = [];
    for (const body of refused) typed.push((await post('/', body)).body.error);
    await prisma.orderCounter.deleteMany();
    await prisma.consignment.updateMany({ data: { orderNo: 'OLD-1' } });

    // good, bad, good, bad ... and two that do not even parse.
    const rows: Body[] = refused.flatMap((bad) => [row(), bad]);
    rows.push(row({ receiver: receiver({ name: '' }) }), row(), { nonsense: true }, row());
    const { created, failed, counts } = await send(rows, keysFor(rows));

    expect(counts).toEqual({ requested: 24, created: 12, failed: 12 });
    expect(failed.slice(0, 10).map(({ index, ...error }) => error)).toEqual(
      typed.map(({ code, message }) => ({ code, message })),
    );
    expect(failed.map((f) => f.index)).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 20, 22]);
    expect(failed[10]).toEqual({
      index: 20,
      code: 'BAD_REQUEST',
      message: 'receiver.name: Receiver name is required',
    });
    expect(failed[11].code).toBe('BAD_REQUEST');

    expect(created.map((c) => c.index)).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 21, 23]);
    expect(created.map((c) => seqOf(c.orderNo))).toEqual(created.map((_, i) => i + 1));
    expect(await prisma.consignment.count()).toBe(13);
  });

  it('a hidden character the database cannot store is named, in any text, and stops no other row', async () => {
    const rows = [
      row(),
      // Read with all the others in one query: unrefused, it takes them down with it.
      row({ clientReference: 'PO-1\u0000' }),
      row({ receiver: receiver({ name: 'Sana\u0000' }) }),
      row({ clientReference: 'PO-1' }),
    ];
    const { created, failed } = await send(rows, keysFor(rows));

    expect(created.map((c) => c.index)).toEqual([0, 3]);
    const message = 'Has a hidden character that cannot be saved. Clear it and type it again';
    expect(failed).toEqual([
      { index: 1, code: 'BAD_REQUEST', message: `clientReference: ${message}` },
      { index: 2, code: 'BAD_REQUEST', message: `receiver.name: ${message}` },
    ]);
  });

  it('an External ID twice in the sheet: the second is refused, unless the first was bad itself', async () => {
    const rows = [
      row({ clientReference: 'X1' }),
      row({ clientReference: 'X1' }),
      row({ clientReference: 'X2', serviceLevelId: retiredLevelId }),
      row({ clientReference: 'X2' }),
      // Unique within a customer only.
      buildConsignment(ref.otherClientId, { clientReference: 'X1' }),
    ];
    const { created, failed } = await send(rows, keysFor(rows));

    expect(created.map((c) => c.index)).toEqual([0, 3, 4]);
    expect(failed).toEqual([
      {
        index: 1,
        code: 'CONFLICT',
        message: 'Reference "X1" is already used by another Test Client A order',
      },
      { index: 2, code: 'BAD_REQUEST', message: 'Service level "Pigeon" is no longer offered' },
    ]);
  });

  it('two customers in one request each get their own run of numbers', async () => {
    const rows = [0, 1, 0, 1, 0].map((other) =>
      buildConsignment(other ? ref.otherClientId : ref.clientId),
    );
    const { created } = await send(rows, keysFor(rows));

    expect(created.map((c) => `${c.orderNo.slice(0, 3)}${seqOf(c.orderNo)}`)).toEqual([
      'TCA1',
      'TCB1',
      'TCA2',
      'TCB2',
      'TCA3',
    ]);
  });

  it('the envelope: one different key per row, or none', async () => {
    const parse = (keys?: unknown) => importConsignmentsSchema.safeParse({ rows: [{}, {}], keys }).success;
    expect(parse()).toBe(true);
    expect(parse(['aaaaaaaa:1', 'aaaaaaaa:2'])).toBe(true);
    expect(parse(['aaaaaaaa:1'])).toBe(false);
    expect(parse(['aaaaaaaa:1', ' aaaaaaaa:1 '])).toBe(false);
    expect(parse(['aaaaaaaa:1', 'short'])).toBe(false);

    expect((await post('/import', { rows: [row(), row()], keys: ['aaaaaaaa:1'] })).status).toBe(400);
    expect((await post('/import', { rows: [row()] }, driver)).status).toBe(403);
    expect(await prisma.consignment.count()).toBe(0);
  });
});

/* ======================================================== sending it again */

describe('sending the same rows again', () => {
  it('500 rows, 5 of them bad, one block cut after it was saved and sent again: 495 orders', async () => {
    const importId = randomUUID();
    const bad = new Map<number, Body>([
      [7, row({ serviceLevelId: 'nothing' })],
      [133, row({ receiver: receiver({ name: '' }) })],
      [250, row({ clientReference: 'REF-201' })],
      [251, row({ clientId: retiredClientId })],
      [499, row({ pickupBefore: '2020-01-01T00:00:00.000Z' })],
    ]);
    const rows = Array.from(
      { length: 500 },
      // Every other row brings its own External ID, as half of the files do.
      (_, i) => bad.get(i) ?? row(i % 2 ? { clientReference: `REF-${i}` } : {}),
    );
    const keys = keysFor(rows, importId);

    const server: Server = app.listen(0);
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/consignments/import`;
    const request = (from: number, signal?: AbortSignal) =>
      fetch(url, {
        method: 'POST',
        headers: { ...authHeader(operator), 'content-type': 'application/json' },
        body: JSON.stringify({ rows: rows.slice(from, from + 100), keys: keys.slice(from, from + 100) }),
        signal,
      });

    const answers: ImportAnswer[] = [];
    try {
      for (let from = 0; from < rows.length; from += 100) {
        if (from === 200) {
          // The line drops at the very moment the block is saved.
          const line = new AbortController();
          const spy = tap({
            after: (text) => {
              if (/^COMMIT/i.test(text)) line.abort();
            },
          });
          await expect(request(from, line.signal)).rejects.toThrow();
          spy.mockRestore();
          expect(await prisma.consignment.count()).toBe(198 + 98);
        }
        const res = await request(from);
        expect(res.status).toBe(200);
        answers.push((await res.json()) as ImportAnswer);
      }
    } finally {
      server.close();
      server.closeAllConnections();
    }

    expect(answers.map((a) => a.counts)).toEqual([
      { requested: 100, created: 99, failed: 1 },
      { requested: 100, created: 99, failed: 1 },
      { requested: 100, created: 98, failed: 2 },
      { requested: 100, created: 100, failed: 0 },
      { requested: 100, created: 99, failed: 1 },
    ]);
    const failed = answers.flatMap((a, block) => a.failed.map((f) => block * 100 + f.index));
    expect(failed).toEqual([...bad.keys()]);

    const saved = await stored();
    expect(saved).toHaveLength(495);
    // The number each row was answered with is the number it has, and they follow the sheet.
    const named = answers.flatMap((a, block) =>
      a.created.map((c) => ({ key: keys[block * 100 + c.index], id: c.id, orderNo: c.orderNo })),
    );
    expect(saved.map(({ importKey, id, orderNo }) => ({ key: importKey, id, orderNo }))).toEqual(named);
    expect(saved.map((o) => seqOf(o.orderNo))).toEqual(saved.map((_, i) => i + 1));
    expect(await prisma.item.count()).toBe(990);
    expect(await prisma.trackingEvent.count()).toBe(495);
  });

  it('answers a saved row with the order it made, whatever the row says now', async () => {
    const rows = [row({ clientReference: 'R1' }), row(), row()];
    const keys = keysFor(rows);
    const first = await send(rows.slice(0, 2), keys.slice(0, 2));

    // One was edited into something that can not be saved, one is new.
    const again = await send([rows[0], { nonsense: true }, rows[2]], keys);

    expect(again.failed).toEqual([]);
    expect(again.created.slice(0, 2)).toEqual(first.created);
    expect(await prisma.consignment.count()).toBe(3);
  });

  it('a new file with the same rows makes new orders', async () => {
    const rows = [row(), row()];
    await send(rows, keysFor(rows));
    await send(rows, keysFor(rows));
    expect(await prisma.consignment.count()).toBe(4);
  });

  it('the answer to the COMMIT is lost: the orders are found, not made twice', async () => {
    const rows = Array.from({ length: 10 }, () => row());
    let lost = false;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const spy = tap({
      after: (text) => {
        if (lost || !/^COMMIT/i.test(text)) return;
        lost = true;
        throw new Error('Connection terminated unexpectedly');
      },
    });
    // Without keys, as a console opened before this shipped sends it.
    const { created, failed } = await send(rows);
    spy.mockRestore();

    expect(lost).toBe(true);
    expect(failed).toEqual([]);
    expect(created.map((c) => c.index)).toEqual(rows.map((_, i) => i));
    expect((await stored()).map((o) => o.id)).toEqual(created.map((c) => c.id));
  });
});

/* ======================================================== at the same time */

describe('two at the same moment', () => {
  it('the same request twice makes one set of orders, and both answers name it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rows = Array.from({ length: 40 }, (_, i) => row(i % 2 ? { clientReference: `T-${i}` } : {}));
    const keys = keysFor(rows);

    const [a, b] = await Promise.all([send(rows, keys), send(rows, keys)]);

    expect(a.failed).toEqual([]);
    expect(b.failed).toEqual([]);
    expect(a.created).toEqual(b.created);
    expect(await prisma.consignment.count()).toBe(40);
  });

  it.each([
    // Its own order holds the External ID by then, so that is no clash.
    ['the look at the External IDs', /"clientReference" (IN|=)/],
    ['the insert', INSERT_ORDERS],
  ])('a copy that is saved between the look at the keys and %s', async (_, moment) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rows = Array.from({ length: 5 }, (_row, i) => row({ clientReference: `T-${i}` }));
    const keys = keysFor(rows);
    let copy: ImportAnswer | undefined;
    const spy = holdFirst(moment, async () => {
      copy = await send(rows, keys);
    });
    const slow = await send(rows, keys);
    spy.mockRestore();

    expect(copy?.created).toHaveLength(5);
    expect(slow.failed).toEqual([]);
    expect(slow.created).toEqual(copy?.created);
    expect(await prisma.consignment.count()).toBe(5);
  });

  it('the same request twice, both saving row by row', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rows = Array.from({ length: 12 }, () => row());
    rows[5] = row({ receiver: receiver({ name: 'bad\u0000name' }) });
    const keys = keysFor(rows);

    const answers = await Promise.all([send(rows, keys), send(rows, keys)]);

    for (const { created, failed } of answers) {
      expect(failed.map((f) => f.index)).toEqual([5]);
      expect(created).toEqual(answers[0].created);
    }
    expect(await prisma.consignment.count()).toBe(11);
  });

  it('two different files: each gets one unbroken run of numbers, in its own order', async () => {
    const files = [1, 2, 3].map(() => Array.from({ length: 50 }, () => row()));
    const answers = await Promise.all(files.map((rows) => send(rows, keysFor(rows))));

    for (const { created } of answers) {
      const first = seqOf(created[0].orderNo);
      expect(created.map((c) => seqOf(c.orderNo))).toEqual(created.map((_, i) => first + i));
    }
    const all = answers.flatMap((a) => a.created.map((c) => seqOf(c.orderNo)));
    expect(new Set(all)).toEqual(new Set(Array.from({ length: 150 }, (_, i) => i + 1)));
  });

  it('reserves runs of numbers that never overlap', async () => {
    const { clientId, clientCode } = ref;
    const runs = await Promise.all(
      [3, 1, 40, 7, 100, 2].map((count) => generateOrderNos(prisma, { clientId, clientCode, count })),
    );
    for (const run of runs) {
      expect(run.map(seqOf)).toEqual(run.map((_, i) => seqOf(run[0]) + i));
    }
    expect(new Set(runs.flat()).size).toBe(153);
    // The next typed order goes on from there.
    expect(seqOf((await post('/', row())).body.orderNo)).toBe(154);
  });
});

/* ======================================================== a block that fails */

describe('a block that cannot be saved', () => {
  it('goes row by row: only the row Postgres refuses is lost, and numbers still follow the sheet', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rows = Array.from({ length: 20 }, () => row());
    // A quantity the schema accepts and Postgres does not.
    rows[8] = row({ items: [{ description: 'Box', qty: 3_000_000_000 }] });

    // Without keys: the server makes its own.
    const { created, failed } = await send(rows);

    expect(failed).toEqual([{ index: 8, code: 'INTERNAL', message: 'Could not create this order' }]);
    expect(created).toHaveLength(19);
    const saved = await stored();
    expect(saved.map((o) => o.id)).toEqual(created.map((c) => c.id));
    expect(new Set(saved.map((o) => o.importKey)).size).toBe(19);
    expect(await prisma.item.count()).toBe(38);
  });

  it('an External ID taken by someone else just before the insert is that row\'s refusal only', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rows = [row(), row({ clientReference: 'LATE' }), row()];
    const spy = holdFirst(INSERT_ORDERS, async () => {
      expect((await post('/', row({ clientReference: 'LATE' }))).status).toBe(201);
    });
    const { created, failed } = await send(rows, keysFor(rows));
    spy.mockRestore();

    expect(created.map((c) => c.index)).toEqual([0, 2]);
    expect(failed).toEqual([
      {
        index: 1,
        code: 'CONFLICT',
        message: 'Reference "LATE" is already used by another Test Client A order',
      },
    ]);
    expect(await prisma.consignment.count()).toBe(3);
  });

  it('leaves nothing behind when the database goes away, and the same request works later', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rows = [row(), row()];
    const keys = keysFor(rows);
    let down = false;
    const spy = tap({
      before: (text) => {
        down ||= INSERT_ORDERS.test(text);
        if (down) throw new Error('Connection terminated unexpectedly');
      },
    });
    const res = await post('/import', { rows, keys });
    spy.mockRestore();

    expect(res.status).toBe(500);
    expect(await prisma.consignment.count()).toBe(0);
    expect((await send(rows, keys)).counts.created).toBe(2);
  });
});

/* ======================================================== how much it costs */

describe('the cost of a big file', () => {
  it('500 orders with 1,000 items: a fixed number of statements per request, whatever its size', async () => {
    const file = (n: number) => Array.from({ length: n }, () => row({ additionalServiceIds: serviceIds }));
    const small = file(2);
    await send(small, keysFor(small)); // connections and plans
    const forTwo = await statementsOf(() => send(small, keysFor(small)));
    await cleanConsignments();

    const rows = file(500);
    const keys = keysFor(rows);
    const t0 = performance.now();
    const sent = await statementsOf(async () => {
      for (let i = 0; i < 500; i += 100) await send(rows.slice(i, i + 100), keys.slice(i, i + 100));
    });
    // The owner's target, over a network. Here there is none: about half a second.
    expect(performance.now() - t0).toBeLessThan(10_000);

    expect(await prisma.consignment.count()).toBe(500);
    expect(await prisma.item.count()).toBe(1000);
    expect(await prisma.consignmentService.count()).toBe(1000);
    expect(sent.length).toBe(forTwo.length * 5);
    expect(forTwo.length).toBeLessThanOrEqual(12);
  });

  it('one block is one signal for its orders and one for their items', async () => {
    const rows = Array.from({ length: 100 }, () => row());
    const { created } = await send(rows, keysFor(rows));

    const ids = created.map((c) => c.id).sort();
    expect(await feed()).toEqual([
      { id: ids[0], op: 'upsert', ids },
      { id: ids[0], op: 'upsert', ids },
    ]);
  });
});

/* ======================================================== pins found later */

describe('pins-bulk', () => {
  async function orders(...bodies: Body[]): Promise<string[]> {
    const { created } = await send(bodies, keysFor(bodies));
    expect(created).toHaveLength(bodies.length);
    await clearFeed();
    return created.map((c) => c.id);
  }
  const one = (id: string) => prisma.consignment.findUniqueOrThrow({ where: { id } });

  it('fills the pin, the empty province and postcode, and then measures the distance', async () => {
    const from = { sender: sender(DOCK) };
    const [empty, typed] = await orders(
      row({ ...from, receiver: receiver({ province: undefined, postcode: '' }) }),
      row({ ...from, receiver: receiver({ province: 'QC', postcode: 'H2X 1Y4' }) }),
    );
    const before = await one(empty);

    const res = await post('/pins-bulk', {
      pins: [empty, typed].map((id) => ({ id, pin: HOUSE, province: 'ON', postcode: 'L5B 1M2' })),
    });

    expect(res.status).toBe(200);
    expect(res.body.skipped).toEqual([]);
    expect([...res.body.updated].sort()).toEqual([empty, typed].sort());
    const after = await one(empty);
    // All 17 digits, or the distance is measured and then not stored.
    expect(after).toMatchObject({
      receiverLat: HOUSE.lat,
      receiverLng: HOUSE.lng,
      receiverProvince: 'ON',
      receiverPostcode: 'L5B 1M2',
      senderPostcode: before.senderPostcode,
    });
    // Still new to the operators: nobody changed it, the import only finished.
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(after.lastUpdatedByUserId).toBe(before.createdByUserId);
    expect(await one(typed)).toMatchObject({
      receiverLat: HOUSE.lat,
      receiverProvince: 'QC',
      receiverPostcode: 'H2X 1Y4',
    });

    await vi.waitFor(async () => {
      expect((await one(empty)).billableDistanceM).toBeGreaterThanOrEqual(0);
      expect((await one(typed)).billableDistanceM).not.toBeNull();
    });
    expect((await one(empty)).updatedAt).toEqual(before.updatedAt);
    // The pins are one signal, and a measured distance is none.
    const feedNow = await feed();
    expect(feedNow).toHaveLength(1);
    expect([...(feedNow[0].ids ?? [])].sort()).toEqual([empty, typed].sort());
  });

  it('never replaces a pin, and names those orders and unknown ones as skipped', async () => {
    const [pinned, waiting] = await orders(
      row({ receiver: receiver({ lat: 43.9, lng: -79.1, postcode: undefined }) }),
      row(),
    );
    const res = await post('/pins-bulk', {
      pins: [pinned, 'nobody', waiting].map((id) => ({ id, pin: HOUSE, postcode: 'L5B 1M2' })),
    });

    expect(res.body).toEqual({ updated: [waiting], skipped: [pinned, 'nobody'] });
    expect(await one(pinned)).toMatchObject({
      receiverLat: 43.9,
      receiverLng: -79.1,
      receiverPostcode: null,
    });
    // Saving the same block again changes nothing.
    expect((await post('/pins-bulk', { pins: [{ id: waiting, pin: DOCK }] })).body).toEqual({
      updated: [],
      skipped: [waiting],
    });
    expect((await one(waiting)).receiverLat).toBe(HOUSE.lat);
  });

  it('a pin a person sets while the request waits for the order stands', async () => {
    const [id] = await orders(row());
    let request: Promise<{ body: unknown }> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.consignment.update({ where: { id }, data: { receiverLat: 43.9, receiverLng: -79.1 } });
      request = Promise.resolve(post('/pins-bulk', { pins: [{ id, pin: HOUSE }] }));
      // Long enough for the request to be waiting on the row.
      await new Promise((r) => setTimeout(r, 400));
    });

    expect((await request!).body).toEqual({ updated: [], skipped: [id] });
    expect((await one(id)).receiverLat).toBe(43.9);
  });

  it('is an error, never a 200, when the pins could not be saved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const [id] = await orders(row());
    const spy = tap({
      before: (text) => {
        if (/UPDATE consignments/.test(text)) throw new Error('Connection terminated unexpectedly');
      },
    });
    const res = await post('/pins-bulk', { pins: [{ id, pin: HOUSE }] });
    spy.mockRestore();

    expect(res.status).toBe(500);
    expect((await one(id)).receiverLat).toBeNull();
  });

  it('takes 1 to 200 real pins from an operator', async () => {
    const pins = (n: number, pin: unknown = HOUSE) =>
      pinsBulkSchema.safeParse({ pins: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, pin })) }).success;
    expect(pins(0)).toBe(false);
    expect(pins(200)).toBe(true);
    expect(pins(201)).toBe(false);
    expect(pins(1, { lat: 0, lng: 0 })).toBe(false);
    expect(pins(1, { lat: '43.6', lng: -79 })).toBe(false);

    const body = { pins: [{ id: 'c1', pin: HOUSE }] };
    expect((await post('/pins-bulk', body, driver)).status).toBe(403);
    expect((await post('/pins-bulk', { ...body, extra: 1 })).status).toBe(400);
  });
});

/* ======================================================== seeing and moving 500 */

describe('the list of a big import', () => {
  const list = (query: string) =>
    api.get(`/api/consignments?${query}`).set(authHeader(operator));

  it('gives 500 rows at a time, and no more', async () => {
    expect((await list('pageSize=500')).status).toBe(200);
    expect((await list('pageSize=501')).status).toBe(400);
  });

  it('orders of one block, which share one created time, come in number order without repeats', async () => {
    const rows = Array.from({ length: 30 }, () => row());
    const { created } = await send(rows, keysFor(rows));
    const numbers = created.map((c) => c.orderNo);
    expect(new Set((await stored()).map((o) => o.createdAt.getTime())).size).toBe(1);

    for (const sort of ['createdAt', 'status', 'orderNo']) {
      for (const order of ['asc', 'desc']) {
        const pages = await Promise.all(
          [1, 2, 3].map((page) => list(`sort=${sort}&order=${order}&pageSize=10&page=${page}`)),
        );
        const seen = pages.flatMap((p) => p.body.data.map((o: { orderNo: string }) => o.orderNo));
        expect(seen, `${sort} ${order}`).toEqual(order === 'asc' ? numbers : [...numbers].reverse());
      }
    }
  });

  it('bulk assign and unassign take 500 orders, a correction still 200', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
    expect(MAX_BULK_ASSIGN).toBe(500);
    for (const [n, ok] of [[500, true], [501, false]] as const) {
      expect(bulkAssignSchema.safeParse({ consignmentIds: ids(n), driverId: 'd' }).success).toBe(ok);
      expect(bulkUnassignSchema.safeParse({ consignmentIds: ids(n) }).success).toBe(ok);
    }
    const correction = { status: 'CANCELLED', reason: 'Customer closed' };
    expect(overrideStatusSchema.safeParse({ ...correction, consignmentIds: ids(200) }).success).toBe(true);
    expect(overrideStatusSchema.safeParse({ ...correction, consignmentIds: ids(201) }).success).toBe(false);
  });

  it('assigns and takes back a whole import of 500 in one step each', async () => {
    const rows = Array.from({ length: 500 }, () => row());
    const ids: string[] = [];
    for (let i = 0; i < 500; i += 200) {
      const part = rows.slice(i, i + 200);
      ids.push(...(await send(part, keysFor(part))).created.map((c) => c.id));
    }
    await clearFeed();

    const given = await post('/assign-bulk', { consignmentIds: ids, driverId: ref.driverId });
    expect(given.body.counts).toEqual({ requested: 500, assigned: 500, failed: 0 });
    const back = await post('/unassign-bulk', { consignmentIds: ids });
    expect(back.body.counts).toEqual({ requested: 500, unassigned: 500, failed: 0 });
    expect(await feed()).toHaveLength(2);
  });
});
