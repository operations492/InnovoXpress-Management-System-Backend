import { inflateSync } from 'node:zlib';
import bwipjs from 'bwip-js';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { env } from '../src/config/env.js';
import {
  TEST_DOMAIN,
  api,
  authHeader,
  ensureConsoleUser,
  getDriverToken,
  getToken,
  prisma,
  seedReference,
  type Reference,
} from './helpers/api.js';
import { buildConsignment } from './helpers/factory.js';
import { MAX_LABEL_ORDERS } from '../src/schemas/documents.schema.js';

let ref: Reference;
let admin: string;
let operator: string;
let driverToken: string;
const createdIds: string[] = [];

beforeAll(async () => {
  ref = await seedReference();
  admin = await getToken();
  operator = (
    await ensureConsoleUser({ email: `ops-doc@${TEST_DOMAIN}`, name: 'Ops DOC', role: 'operator' })
  ).token;
  driverToken = await getDriverToken(ref.driverId);
});

afterAll(async () => {
  // Only what this suite made — no truncation, so it is safe against a shared db.
  if (createdIds.length) {
    await prisma.consignment.deleteMany({ where: { id: { in: createdIds } } });
  }
});

const asAdmin = () => authHeader(admin);
const asOperator = () => authHeader(operator);
const asDriver = () => authHeader(driverToken);

/**
 * pdfkit compresses content streams but not the page tree, so the catalog's
 * `/Count` is a reliable page count without pulling in a PDF parser.
 */
function pageCount(body: Buffer): number {
  const m = /\/Count (\d+)/.exec(body.toString('latin1'));
  return m ? Number(m[1]) : 0;
}

function isPdf(body: Buffer): boolean {
  return body.subarray(0, 5).toString('ascii') === '%PDF-';
}

/**
 * Everything the PDF prints, one entry per line of type. pdfkit compresses each page
 * and writes the words as hex between kerning numbers.
 */
function printed(body: Buffer): string[] {
  const lines: string[] = [];
  for (const m of body.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
    let page: string;
    try {
      page = inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1');
    } catch {
      continue; // a picture, not a page
    }
    for (const run of page.matchAll(/\[([^\]]*)\] TJ/g)) {
      const hex = [...run[1]!.matchAll(/<([0-9a-f]*)>/g)].map((h) => h[1]).join('');
      lines.push(Buffer.from(hex, 'hex').toString('latin1'));
    }
  }
  return lines;
}

/** The fixture carries two item lines, qty 1 and qty 2 — three pieces in total. */
const FIXTURE_PIECES = 3;

async function order(overrides: Record<string, unknown> = {}, clientId = ref.clientId) {
  const created = await api
    .post('/api/consignments')
    .set(asAdmin())
    .send(buildConsignment(clientId, overrides));
  if (created.status !== 201) {
    throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const id = created.body.id as string;
  createdIds.push(id);
  return id;
}

describe('printing labels', () => {
  it('returns one 4x6 label per piece', async () => {
    const id = await order();

    const res = await api
      .get(`/api/consignments/${id}/label.pdf`)
      .set(asOperator())
      .responseType('blob');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain('-labels.pdf');
    expect(isPdf(res.body as Buffer)).toBe(true);
    expect(pageCount(res.body as Buffer)).toBe(FIXTURE_PIECES);
  });

  it('holds the logo once, however many labels there are', async () => {
    const id = await order();
    const res = await api
      .get(`/api/consignments/${id}/label.pdf`)
      .set(asOperator())
      .responseType('blob');

    // 385 pixels wide, and stored as its colours and its transparency.
    const logo = (res.body as Buffer).toString('latin1').match(/\/Width 385\b/g);
    expect(logo).toHaveLength(2);
  });

  it('is never cached — a reprint after an edit must show the edit', async () => {
    const id = await order();

    const res = await api.get(`/api/consignments/${id}/label.pdf`).set(asOperator());
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe("printing a route's labels", () => {
  const routeIds: string[] = [];

  afterAll(async () => {
    await prisma.route.deleteMany({ where: { id: { in: routeIds } } });
  });

  async function routeOf(ids: string[]): Promise<string> {
    const route = await prisma.route.create({
      data: {
        driverId: ref.driverId,
        startLat: 43.6,
        startLng: -79.6,
        stops: {
          create: ids.map((consignmentId, i) => ({
            consignmentId,
            seq: i + 1,
            plannedLat: 43.7,
            plannedLng: -79.4,
          })),
        },
      },
    });
    routeIds.push(route.id);
    return route.id;
  }

  const routeLabels = (query: Record<string, string>, as = asOperator()) =>
    api.get('/api/consignments/labels.pdf').query(query).set(as).responseType('blob');

  /** The orders as they come off the printer: the number under each first piece's barcode. */
  const printedOrders = (body: Buffer) =>
    printed(body).flatMap((line) => /^(.+)-001$/.exec(line)?.[1] ?? []);

  it('prints every order of the route, in visiting order', async () => {
    const [a, b, c] = [await order(), await order(), await order()];
    const rows = await prisma.consignment.findMany({
      where: { id: { in: [a, b, c] } },
      select: { id: true, orderNo: true },
    });
    const orderNo = (id: string) => rows.find((r) => r.id === id)!.orderNo;

    const res = await routeLabels({ routeId: await routeOf([c, a, b]) });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(pageCount(res.body as Buffer)).toBe(3 * FIXTURE_PIECES);
    expect(printedOrders(res.body as Buffer)).toEqual([c, a, b].map(orderNo));
  });

  it('prints a route with more orders than an id list may hold', async () => {
    const like = await prisma.consignment.findUniqueOrThrow({ where: { id: await order() } });
    const ids = Array.from({ length: MAX_LABEL_ORDERS + 25 }, (_, i) => `big-route-${i}`);
    // Without items, so each prints the one label an empty order gets.
    await prisma.consignment.createMany({
      data: ids.map((id) => ({ ...like, id, orderNo: id.toUpperCase(), clientReference: null })),
    });
    createdIds.push(...ids);

    const res = await routeLabels({ routeId: await routeOf(ids) });

    expect(res.status).toBe(200);
    expect(printedOrders(res.body as Buffer)).toEqual(ids.map((id) => id.toUpperCase()));
  });

  it('is a 404 for a route that does not exist or has no stops', async () => {
    expect((await routeLabels({ routeId: 'nope' })).status).toBe(404);
    expect((await routeLabels({ routeId: await routeOf([]) })).status).toBe(404);
  });

  it('needs one of the two, never both', async () => {
    const id = await order();
    expect((await routeLabels({})).status).toBe(400);
    expect((await routeLabels({ ids: id, routeId: await routeOf([id]) })).status).toBe(400);
  });

  it('refuses a driver, even for his own route', async () => {
    const routeId = await routeOf([await order()]);
    expect((await routeLabels({ routeId }, asDriver())).status).toBe(403);
  });
});

describe('printing the docket', () => {
  it('returns one A4 sheet carrying both copies', async () => {
    const id = await order();

    const res = await api
      .get(`/api/consignments/${id}/docket.pdf`)
      .set(asOperator())
      .responseType('blob');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain('-docket.pdf');
    expect(isPdf(res.body as Buffer)).toBe(true);
    // Two copies on one sheet, not two pages — the operator cuts it in half.
    expect(pageCount(res.body as Buffer)).toBe(1);
  });
});

describe('which number is printed', () => {
  /** What every barcode of the last print holds, in the order they were drawn. */
  const bars = vi.spyOn(bwipjs, 'toBuffer');
  const barTexts = () => bars.mock.calls.map(([options]) => options.text);
  const today = env.LABELS_USE_EXTERNAL_ID;

  beforeEach(() => {
    env.LABELS_USE_EXTERNAL_ID = 'true';
  });
  afterEach(() => {
    env.LABELS_USE_EXTERNAL_ID = today;
  });
  afterAll(() => {
    bars.mockRestore();
  });

  async function print(path: string): Promise<string[]> {
    bars.mockClear();
    const res = await api
      .get(`/api/consignments/${path}`)
      .set(asOperator())
      .responseType('blob');
    if (res.status !== 200) throw new Error(`print failed: ${res.status} ${String(res.body)}`);
    return printed(res.body as Buffer);
  }

  const ourNumber = async (id: string) =>
    (await prisma.consignment.findUniqueOrThrow({ where: { id }, select: { orderNo: true } }))
      .orderNo;

  const pieces = (number: string) =>
    Array.from({ length: FIXTURE_PIECES }, (_, i) => `${number}-00${i + 1}`);

  it('is told to the console at sign-in', async () => {
    const told = async () =>
      (await api.get('/api/auth/me').set(asOperator())).body.labelsUseExternalId;
    expect(await told()).toBe(true);
    env.LABELS_USE_EXTERNAL_ID = 'false';
    expect(await told()).toBe(false);
  });

  describe('while LABELS_USE_EXTERNAL_ID is off', () => {
    beforeEach(() => {
      env.LABELS_USE_EXTERNAL_ID = today;
    });

    it('is off unless someone switches it on', () => {
      expect(today).toBe('false');
    });

    it('is ours on labels and docket, External ID or not', async () => {
      const id = await order({ clientReference: 'OFF-1001' });
      const ours = await ourNumber(id);

      const label = await print(`${id}/label.pdf`);
      expect(barTexts()).toEqual(pieces(ours));
      // No blank margin of its own: the bars print exactly as wide as they always did.
      for (const [options] of bars.mock.calls) expect(options).not.toHaveProperty('paddingwidth');
      expect(label).toContain(`CN: ${ours}`);
      expect(label).not.toContain('OFF-1001');

      const docket = await print(`${id}/docket.pdf`);
      expect(barTexts()).toEqual([ours]);
      expect(docket).toContain(ours);
      expect(docket).not.toContain(`CN: ${ours}`);
    });
  });

  it('is the External ID on every piece label, with ours beside it', async () => {
    const id = await order({ clientReference: 'PO-1001' });
    const lines = await print(`${id}/label.pdf`);

    expect(barTexts()).toEqual(pieces('PO-1001'));
    for (const text of pieces('PO-1001')) expect(lines).toContain(text);
    expect(lines).toContain('PO-1001');
    expect(lines).toContain(`CN: ${await ourNumber(id)}`);
  });

  it('is the bare External ID on the docket, with ours beside it on both copies', async () => {
    const id = await order({ clientReference: 'PO-1002' });
    const ours = await ourNumber(id);
    const lines = await print(`${id}/docket.pdf`);

    expect(barTexts()).toEqual(['PO-1002']);
    // Beside the bars and as the Sender Reference, on each of the two copies.
    expect(lines.filter((l) => l === 'PO-1002')).toHaveLength(4);
    expect(lines.filter((l) => l === `CN: ${ours}`)).toHaveLength(2);
  });

  it('is ours, once, for an order without an External ID', async () => {
    const id = await order();
    const ours = await ourNumber(id);

    const lines = await print(`${id}/label.pdf`);
    expect(barTexts()).toEqual(pieces(ours));
    expect(lines.filter((l) => l === `CN: ${ours}`)).toHaveLength(FIXTURE_PIECES);
    expect(lines).not.toContain(ours);

    await print(`${id}/docket.pdf`);
    expect(barTexts()).toEqual([ours]);
  });

  it.each([
    ['longer than 28 characters', 'L'.repeat(29)],
    ['holding a character bars have no pattern for', '\u00c9-100'],
  ])('is ours in the bars for an External ID %s, which still prints as text', async (_, ref) => {
    const id = await order({ clientReference: ref });
    const ours = await ourNumber(id);

    const label = await print(`${id}/label.pdf`);
    expect(barTexts()).toEqual(pieces(ours));
    expect(label).toContain(ref);
    expect(label).toContain(`CN: ${ours}`);

    const docket = await print(`${id}/docket.pdf`);
    expect(barTexts()).toEqual([ours]);
    expect(docket).toContain(ref);
    expect(docket).toContain(`CN: ${ours}`);
  });

  it('takes an External ID of exactly 28 characters', async () => {
    const id = await order({ clientReference: 'M'.repeat(28) });
    await print(`${id}/docket.pdf`);
    expect(barTexts()).toEqual(['M'.repeat(28)]);
  });

  it('is ours while another open order of any company has the same External ID', async () => {
    const id = await order({ clientReference: 'DUP-2001' });
    const other = await order({ clientReference: ' dup- 2001 ' }, ref.otherClientId);
    const ours = await ourNumber(id);

    const label = await print(`${id}/label.pdf`);
    expect(barTexts()).toEqual(pieces(ours));
    expect(label).toContain('DUP-2001');
    await print(`${id}/docket.pdf`);
    expect(barTexts()).toEqual([ours]);
    await print(`${other}/docket.pdf`);
    expect(barTexts()).toEqual([await ourNumber(other)]);

    // Finished or called off, the other order's parcels are not on the road any more.
    for (const status of ['DELIVERED', 'FAILED', 'CANCELLED'] as const) {
      await prisma.consignment.update({
        where: { id: other },
        data: { status, driverId: ref.driverId },
      });
      await print(`${id}/docket.pdf`);
      expect(barTexts(), status).toEqual(['DUP-2001']);
    }
  });

  it('is decided order by order on the labels of a route', async () => {
    const items = [{ description: 'Box', qty: 1 }];
    const withId = await order({ clientReference: 'RT-1', items });
    const without = await order({ items });
    const twinA = await order({ clientReference: 'RT-TWIN', items });
    const twinB = await order({ clientReference: 'rt-twin', items }, ref.otherClientId);
    const all = [twinB, withId, without, twinA];

    await print(`labels.pdf?ids=${all.join(',')}`);
    expect(barTexts()).toEqual([
      `${await ourNumber(twinB)}-001`,
      'RT-1-001',
      `${await ourNumber(without)}-001`,
      `${await ourNumber(twinA)}-001`,
    ]);
  });
});

describe('who may print', () => {
  it('is operator+ — a driver cannot pull the paperwork', async () => {
    const id = await order();

    const label = await api.get(`/api/consignments/${id}/label.pdf`).set(asDriver());
    const docket = await api.get(`/api/consignments/${id}/docket.pdf`).set(asDriver());

    expect(label.status).toBe(403);
    expect(docket.status).toBe(403);
  });

  it('requires a token', async () => {
    const id = await order();

    const res = await api.get(`/api/consignments/${id}/label.pdf`);
    expect(res.status).toBe(401);
  });

  it('is 404 for an order that does not exist', async () => {
    const res = await api
      .get('/api/consignments/ckzzzzzzzzzzzzzzzzzzzzzzz/label.pdf')
      .set(asOperator());

    expect(res.status).toBe(404);
  });
});
