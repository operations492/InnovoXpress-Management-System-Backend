import { ConsignmentStatus, type Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TEST_DOMAIN,
  api,
  authHeader,
  cleanConsignments,
  ensureConsoleUser,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { BUSINESS_TIME_ZONE } from '../src/utils/businessTime.js';
import { ORDER_BOARDS, boardDay, type OrderBoard } from '../src/utils/orderBoard.js';

/**
 * A click on a dashboard number opens `GET /api/consignments?board=…`: the list
 * must hold exactly the orders that were counted, on both sides of midnight.
 */
let ref: Reference;
let operator: string;
let clients: Array<{ key: string; id: string }>;
let drivers: Array<{ key: string; id: string }>;

/** Which side of the day's two limits a moment falls on, one millisecond either way. */
const EDGES = ['yesterday', 'first', 'last', 'tomorrow'] as const;
type Edge = (typeof EDGES)[number];
type Client = 'A' | 'B';

interface Planned {
  name: string;
  client: Client;
  status: ConsignmentStatus;
  due: Edge;
  delivered: Edge | null;
  driver: 'A' | 'B' | null;
  /** How long after logging the order was last changed. */
  touchedMs: number;
}

const OVER: ConsignmentStatus[] = ['DELIVERED', 'FAILED', 'CANCELLED'];
const isOver = (o: Planned) => OVER.includes(o.status);
const isToday = (e: Edge | null) => e === 'first' || e === 'last';

/** The dashboard's words, written out a second time on purpose: this is what the owner approved. */
const MEANS: Record<OrderBoard, (o: Planned) => boolean> = {
  active: (o) => !isOver(o),
  overdue: (o) => !isOver(o) && o.due === 'yesterday',
  'due-today': (o) => !isOver(o) && isToday(o.due),
  'not-due': (o) => !isOver(o) && o.due === 'tomorrow',
  'delivered-today': (o) => o.status === 'DELIVERED' && isToday(o.delivered),
  unassigned: (o) => o.status === 'UNASSIGNED',
  'unassigned-due': (o) => o.status === 'UNASSIGNED' && o.due !== 'tomorrow',
  failed: (o) => o.status === 'FAILED',
};

const planned: Planned[] = [];
const idOf = new Map<string, string>();
const nameOf = new Map<string, string>();

function plan(o: Omit<Planned, 'name' | 'driver' | 'touchedMs'>, more: Partial<Planned> = {}): void {
  planned.push({
    ...o,
    name: `${String(planned.length + 1).padStart(3, '0')} ${o.client} ${o.status} due ${o.due} delivered ${o.delivered ?? '-'}`,
    // Uneven, so no two totals agree by accident.
    driver: o.status === 'UNASSIGNED' ? null : planned.length % 3 === 0 ? 'B' : 'A',
    touchedMs: 0,
    ...more,
  });
}

beforeAll(async () => {
  ref = await seedReference();
  await cleanConsignments();
  operator = (await ensureConsoleUser({ email: `ops-board@${TEST_DOMAIN}`, name: 'Ops Board', role: 'operator' }))
    .token;
  clients = [
    { key: 'A', id: ref.clientId },
    { key: 'B', id: ref.otherClientId },
  ];
  drivers = [
    { key: 'A', id: ref.driverId },
    { key: 'B', id: ref.driverBId },
  ];

  for (const client of ['A', 'B'] as const) {
    for (const status of Object.values(ConsignmentStatus)) {
      // One status customer B has nothing in, so the two customers differ everywhere.
      if (client === 'B' && status === 'AT_PICKUP') continue;
      for (const due of EDGES) {
        if (status === 'DELIVERED') {
          for (const delivered of [...EDGES, null]) plan({ client, status, due, delivered });
        } else {
          plan({ client, status, due, delivered: null });
        }
      }
    }
    // Delivered today, then corrected: the delivered time stays behind.
    plan({ client, status: 'FAILED', due: 'first', delivered: 'first' });
    plan({ client, status: 'CANCELLED', due: 'first', delivered: 'first' });
    plan({ client, status: 'AT_DELIVERY', due: 'first', delivered: 'first' });
  }
  plan({ client: 'A', status: 'UNASSIGNED', due: 'yesterday', delivered: null });
  // Never had a driver, which is not the same as waiting for one.
  plan({ client: 'A', status: 'FAILED', due: 'yesterday', delivered: null }, { driver: null });
  // Both sides of the New tab's margin of one second.
  plan({ client: 'A', status: 'UNASSIGNED', due: 'last', delivered: null }, { touchedMs: 1_000 });
  plan({ client: 'A', status: 'UNASSIGNED', due: 'last', delivered: null }, { touchedMs: 1_001 });

  const today = boardDay();
  const at: Record<Edge, Date> = {
    yesterday: new Date(today.start.getTime() - 1),
    first: today.start,
    last: new Date(today.end.getTime() - 1),
    tomorrow: today.end,
  };
  const logged = new Date(today.start.getTime() - 2 * 86_400_000);
  const idFor = (list: typeof clients, key: string | null) => list.find((x) => x.key === key)?.id ?? null;

  const data: Prisma.ConsignmentCreateManyInput[] = planned.map((o, i) => ({
    orderNo: `TCA-BOARD-${String(i + 1).padStart(4, '0')}`,
    clientId: idFor(clients, o.client)!,
    driverId: idFor(drivers, o.driver),
    status: o.status,
    senderName: 'Dock',
    senderLine1: '1 Dock Rd',
    senderCity: 'Toronto',
    receiverName: 'House',
    receiverLine1: '2 House St',
    receiverCity: 'Toronto',
    pickupAfter: logged,
    pickupBefore: logged,
    deliverAfter: logged,
    deliverBefore: at[o.due],
    deliveredAt: o.delivered && at[o.delivered],
    createdAt: logged,
    updatedAt: new Date(logged.getTime() + o.touchedMs),
  }));
  const rows = await prisma.consignment.createManyAndReturn({ data, select: { id: true, orderNo: true } });
  const ids = new Map(rows.map((r) => [r.orderNo, r.id]));
  planned.forEach((o, i) => {
    const id = ids.get(data[i]!.orderNo)!;
    idOf.set(o.name, id);
    nameOf.set(id, o.name);
  });

  await prisma.trackingEvent.createMany({
    data: planned
      .filter((o) => o.status === 'FAILED')
      .map((o, i) => ({
        consignmentId: idOf.get(o.name)!,
        toStatus: ConsignmentStatus.FAILED,
        recordedAt: new Date(today.start.getTime() + i * 1_000),
      })),
  });
}, 60_000);

afterAll(async () => {
  await cleanConsignments();
});

interface ListRow {
  id: string;
  isNew: boolean;
}

/** The whole list behind a link. `meta.total` is checked against the rows on every call. */
async function list(params: Record<string, string>): Promise<ListRow[]> {
  const res = await api
    .get('/api/consignments')
    .set(authHeader(operator))
    .query({ ...params, pageSize: '500' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const rows = res.body.data as ListRow[];
  expect(res.body.meta.total).toBe(rows.length);
  return rows;
}

const names = async (params: Record<string, string>) =>
  (await list(params)).map((r) => nameOf.get(r.id) ?? r.id).sort();
const expected = (test: (o: Planned) => boolean) =>
  planned
    .filter(test)
    .map((o) => o.name)
    .sort();

describe('GET /api/consignments?board=…', () => {
  it('has orders on both sides of every limit', () => {
    for (const board of ORDER_BOARDS) {
      const n = expected(MEANS[board]).length;
      expect(n, board).toBeGreaterThan(0);
      expect(n, board).toBeLessThan(planned.length);
    }
  });

  it('lists everything when no board is asked for', async () => {
    expect(await names({})).toEqual(expected(() => true));
  });

  it.each(ORDER_BOARDS)('%s: exactly its orders', async (board) => {
    expect(await names({ board })).toEqual(expected(MEANS[board]));
  });

  it.each(ORDER_BOARDS)('%s: narrowed by a customer, by a driver, and by both', async (board) => {
    for (const c of clients) {
      const mine = (o: Planned) => MEANS[board](o) && o.client === c.key;
      expect(await names({ board, clientId: c.id })).toEqual(expected(mine));
      for (const d of drivers) {
        expect(await names({ board, clientId: c.id, driverId: d.id })).toEqual(
          expected((o) => mine(o) && o.driver === d.key),
        );
      }
    }
    for (const d of drivers) {
      expect(await names({ board, driverId: d.id })).toEqual(
        expected((o) => MEANS[board](o) && o.driver === d.key),
      );
    }
  });

  it.each(ORDER_BOARDS)('%s: a status narrows it and never replaces it', async (board) => {
    for (const status of Object.values(ConsignmentStatus)) {
      expect(await names({ board, status }), status).toEqual(
        expected((o) => MEANS[board](o) && o.status === status),
      );
    }
  });

  it('keeps the filters that were there before it', async () => {
    // `unassigned` uses the same AND, so one could have overwritten the other.
    expect(await names({ board: 'overdue', unassigned: 'true' })).toEqual(
      expected((o) => o.status === 'UNASSIGNED' && o.due === 'yesterday'),
    );
    expect(await names({ board: 'failed', unassigned: 'true' })).toEqual([]);
    expect(await names({ board: 'due-today', q: 'TCA-BOARD-000' })).toEqual(
      expected((o) => MEANS['due-today'](o) && planned.indexOf(o) < 9),
    );
  });

  it('counts the whole board, not the page', async () => {
    const res = await api
      .get('/api/consignments')
      .set(authHeader(operator))
      .query({ board: 'active', pageSize: '5', page: '2' });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(5);
    expect(res.body.meta.total).toBe(expected(MEANS.active).length);
  });

  it('refuses a board it does not know', async () => {
    for (const board of ['late', '', 'Overdue', 'overdue,failed']) {
      const res = await api.get('/api/consignments').set(authHeader(operator)).query({ board });
      expect(res.status, `"${board}"`).toBe(400);
    }
  });
});

describe.runIf(BUSINESS_TIME_ZONE === 'America/Toronto')('the limits of a day', () => {
  const limits = (day: string) => {
    const d = boardDay(day);
    return [d.start.toISOString(), d.end.toISOString()];
  };

  it('are midnight in the business, also when the clocks change', () => {
    expect(limits('2026-12-30')).toEqual(['2026-12-30T05:00:00.000Z', '2026-12-31T05:00:00.000Z']);
    // 23 hours, then 25.
    expect(limits('2026-03-08')).toEqual(['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z']);
    expect(limits('2026-11-01')).toEqual(['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
  });
});

/** The parts of the dashboard's answer that open a list. */
interface Dashboard {
  day: string;
  byStatus: Record<string, number>;
  fresh: number;
  customers: Array<{ id: string; overdue: number; today: number; later: number; delivered: number }>;
  drivers: Array<{ id: string; open: number }>;
  history: Array<{ day: string; completed: number }>;
  failed: Array<{ id: string }>;
  unassigned: { customers: Array<{ id: string; orders: number }>; rows: Array<{ id: string; clientId: string }> };
}

/** Every number on the dashboard against the list its click opens. */
async function compare(): Promise<Dashboard> {
  const res = await api.get('/api/dashboard').set(authHeader(operator));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const d = res.body as Dashboard;
  const count = async (params: Record<string, string>) => (await list(params)).length;

  const shown = { active: 0, overdue: 0, 'due-today': 0, 'not-due': 0, 'delivered-today': 0 };
  for (const { id: clientId } of clients) {
    const c = d.customers.find((x) => x.id === clientId);
    const numbers = {
      active: (c?.overdue ?? 0) + (c?.today ?? 0) + (c?.later ?? 0),
      overdue: c?.overdue ?? 0,
      'due-today': c?.today ?? 0,
      'not-due': c?.later ?? 0,
      'delivered-today': c?.delivered ?? 0,
    };
    for (const board of Object.keys(numbers) as Array<keyof typeof numbers>) {
      expect(numbers[board], `${board} of one customer`).toBe(await count({ board, clientId }));
      shown[board] += numbers[board];
    }
    expect(d.unassigned.customers.find((x) => x.id === clientId)?.orders ?? 0, 'unassigned-due of one customer').toBe(
      await count({ board: 'unassigned-due', clientId }),
    );
  }
  // The totals row and the Task Overview card are these sums.
  expect(d.customers).toHaveLength(clients.length);
  for (const board of Object.keys(shown) as Array<keyof typeof shown>) {
    expect(shown[board], `${board} in total`).toBe(await count({ board }));
  }

  const due = (await list({ board: 'unassigned-due' })).map((r) => r.id);
  expect(d.unassigned.customers.reduce((n, c) => n + c.orders, 0)).toBe(due.length);
  // Fewer than the card's limit of 25 per customer, so it shows every one of them.
  expect(d.unassigned.rows.map((r) => r.id).sort()).toEqual([...due].sort());

  for (const status of Object.values(ConsignmentStatus)) {
    expect(d.byStatus[status] ?? 0, status).toBe(await count({ board: 'active', status }));
  }
  expect(Object.values(d.byStatus)).not.toContain(0);

  for (const { id: driverId } of drivers) {
    expect(d.drivers.find((x) => x.id === driverId)?.open ?? 0, 'open orders of one driver').toBe(
      await count({ board: 'active', driverId }),
    );
  }

  expect(d.fresh).toBe((await list({ board: 'unassigned' })).filter((r) => r.isNew).length);
  expect(d.history.at(-1)).toMatchObject({ day: d.day, completed: shown['delivered-today'] });

  const failed = (await list({ board: 'failed' })).map((r) => r.id);
  expect(d.failed).toHaveLength(Math.min(10, failed.length));
  expect(failed).toEqual(expect.arrayContaining(d.failed.map((f) => f.id)));

  return d;
}

describe('the dashboard and the list a click opens', () => {
  it('count the same orders, for every number', async () => {
    const d = await compare();

    // And both are right, not merely equal.
    const of = (client: Client, board: OrderBoard) =>
      expected((o) => o.client === client && MEANS[board](o)).length;
    for (const c of clients) {
      const key = c.key as Client;
      expect(d.customers.find((x) => x.id === c.id)).toMatchObject({
        overdue: of(key, 'overdue'),
        today: of(key, 'due-today'),
        later: of(key, 'not-due'),
        delivered: of(key, 'delivered-today'),
      });
    }
    expect(d.fresh).toBe(expected((o) => o.status === 'UNASSIGNED' && o.touchedMs <= 1_000).length);
  });

  it('still do after orders were delivered, failed and opened again', async () => {
    const change = async (ids: string[], status: ConsignmentStatus) => {
      const res = await api
        .post('/api/consignments/override-status')
        .set(authHeader(operator))
        .send({ consignmentIds: ids, status, reason: 'Board test' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.failed).toEqual([]);
    };
    const pick = (status: ConsignmentStatus, n: number) =>
      planned
        .filter((o) => o.status === status && o.delivered === null)
        .slice(0, n)
        .map((o) => idOf.get(o.name)!);

    const before = await compare();
    const moved = pick('AT_DELIVERY', 3);

    await change(moved, 'DELIVERED');
    const delivered = await compare();
    expect(delivered.history.at(-1)!.completed).toBe(before.history.at(-1)!.completed + 3);

    // The delivered time may stay on the first one; it is not a delivery of today any more.
    await change(moved.slice(0, 1), 'FAILED');
    await change(moved.slice(1, 2), 'AT_DELIVERY');
    const corrected = await compare();
    expect(corrected.history.at(-1)!.completed).toBe(before.history.at(-1)!.completed + 1);
    expect(corrected.byStatus.AT_DELIVERY).toBe(before.byStatus.AT_DELIVERY! - 2);
  }, 60_000);
});
