/*
 * Customer codes for the operator quick-create. Pure: no database, no Express.
 *
 * A code prefixes every order number the client is ever given, so it follows
 * the same 2-6 letters-or-digits rule an admin's hand-picked code does. The
 * service reads every existing code that shares the first two characters in
 * one query and lets `pickCode` walk the candidates against that set.
 */

/** The walk-in customer. Never offered in search, never generated. */
export const WALK_IN_CODE = 'WLK';

/** The walk-in row's name. That row is created on first use (upsert by code), and `clients.name` is unique, so a
 *  customer given this name before the row exists would make every later walk-in save fail. */
export const WALK_IN_NAME = 'Walk-in';

/** True for the walk-in's name in any case, surrounding space ignored. */
export function isWalkInName(name: string): boolean {
  return name.trim().toLowerCase() === WALK_IN_NAME.toLowerCase();
}

/** Never auto-generated. WLK = walk-in. The rest are owned by seed scripts that delete or overwrite rows by client code or
 *  by order-number prefix (`{code}-…`): prisma/seedGta.ts (GTA), prisma/seedBuildings.ts (BLD),
 *  prisma/seedInvoiceDemo.ts (IXD, its --clean deletes the client and its orders/invoices/cards),
 *  prisma/seedCouriers.ts (PURO, CNPR, LOOM, GLSC, DYRS, ICSC, MANI, CARD — upsert by code + deleteMany by code).
 *  Add a code here whenever a seed gains one. */
export const RESERVED_CODES = ['WLK', 'GTA', 'BLD', 'IXD', 'PURO', 'CNPR', 'LOOM', 'GLSC', 'DYRS', 'ICSC', 'MANI', 'CARD'];

const RESERVED = new Set(RESERVED_CODES);

/** The last suffix tried: base9999 is still 6 characters once the base is cut to 2. */
const MAX_SUFFIX = 9999;

/** Digits only, so "+1 (416) 555-0140" and "4165550140" compare equal. */
export function phoneDigits(raw: string): string {
  return raw.replace(/\D/g, '');
}

/**
 * Initials for a name of two or more words (at most 4), else the first three
 * characters of the one word. Padded with X to two characters, so a name with
 * no Latin letters or digits at all still yields a valid code (`XX`).
 *
 *   John Smith → JS · Acme → ACM · A → AX · Big Blue Box Co Ltd → BBBC
 */
export function codeBase(name: string): string {
  const words = name
    .normalize('NFKD')
    // Strip the accents NFKD split off, so Hélène stays one word (HT, not HLNT).
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const base = words.length >= 2 ? words.map((w) => w[0]).join('').slice(0, 4) : words.join('').slice(0, 3);
  return base.padEnd(2, 'X');
}

/** First free code for `base`: base, base2, base3 … base9999 (each `base.slice(0, 6 - suffix.length) + suffix`),
 *  skipping RESERVED_CODES and every code in `taken` (compared upper-case). null when all are taken. */
export function pickCode(base: string, taken: ReadonlySet<string>): string | null {
  const used = new Set([...taken].map((c) => c.toUpperCase()));
  const stem = base.toUpperCase();
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const suffix = n === 1 ? '' : String(n);
    const candidate = stem.slice(0, 6 - suffix.length) + suffix;
    if (!RESERVED.has(candidate) && !used.has(candidate)) return candidate;
  }
  return null;
}
