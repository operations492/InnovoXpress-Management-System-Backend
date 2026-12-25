/**
 * Which order does a scanned (or typed) code belong to?
 *
 * One answer for every place a driver scans a parcel — the route load scan,
 * the batch pickup, a delivery scan — so the phone and the server can never
 * disagree about whether a carton is the right one. Pure: no I/O, no Prisma.
 *
 * A code matches an order when it is:
 *   - ORDER       our docket barcode, the order number itself;
 *   - PIECE       our 4x6 label, `{orderNo}-{NNN}` with 1 <= NNN <= the order's pieces;
 *   - CLIENT_REF  the client's own tracking id (External ID), when it has one
 *                 and it is not simply the order number again;
 *   - PIECE       again, `{External ID}-{NNN}`, for labels printed with that number;
 *   - ITEM_REF    any item's Reference (`consignment_items.barcode`), or a code the
 *                 order had before dispatch edited it (`formerScanCodes`).
 *
 * Everything is compared after `normaliseScan`, so a lowercase keyboard entry
 * or a scanner that pads with spaces still matches.
 *
 * `pieceCount` and `pieceCode` live here (moved from the documents renderer,
 * which re-exports them) because the label printer and the scanner must agree
 * on exactly the same piece numbers.
 */

/** How the code reached us: read by the camera, or typed in by the driver. */
export const SCAN_METHODS = ['SCANNED', 'KEYED'] as const;
export type ScanMethod = (typeof SCAN_METHODS)[number];

/** Which of an order's codes the scan matched. */
export type ScanVia = 'PIECE' | 'ORDER' | 'CLIENT_REF' | 'ITEM_REF';

/** Everything about one order a scan can be matched against. */
export interface ScanKeys {
  orderNo: string;
  /** The order's label count — `pieceCount`. */
  pieces: number;
  clientReference?: string | null;
  itemCodes?: (string | null)[];
}

/** The fields `pieceCount` reads: any order with its items' quantities. */
export interface PieceCountSource {
  items: { qty: number }[];
}

/** Trim, drop every whitespace character, upper-case. */
export function normaliseScan(code: string): string {
  return String(code ?? '')
    .replace(/\s+/g, '')
    .toUpperCase();
}

const PIECE_SUFFIX = /^\d{3}$/;

/** The piece number when `code` is `{base}-{NNN}` with 1 <= NNN <= `pieces`, else null. */
function pieceOf(code: string, base: string, pieces: number): number | null {
  const prefix = `${base}-`;
  if (!code.startsWith(prefix)) return null;

  const suffix = code.slice(prefix.length);
  if (!PIECE_SUFFIX.test(suffix)) return null;

  const piece = Number(suffix);
  return piece >= 1 && piece <= pieces ? piece : null;
}

/**
 * Does `code` belong to the order described by `keys`? `null` when it does
 * not, or when the code is empty. `piece` is set only for a PIECE match.
 */
export function matchScan(
  code: string,
  keys: ScanKeys,
): { via: ScanVia; piece: number | null } | null {
  const c = normaliseScan(code);
  if (!c) return null;

  const orderNo = normaliseScan(keys.orderNo);
  if (orderNo) {
    if (c === orderNo) return { via: 'ORDER', piece: null };

    const piece = pieceOf(c, orderNo, keys.pieces);
    if (piece !== null) return { via: 'PIECE', piece };
  }

  const ref = keys.clientReference ? normaliseScan(keys.clientReference) : '';
  if (ref && ref !== orderNo) {
    if (c === ref) return { via: 'CLIENT_REF', piece: null };

    const piece = pieceOf(c, ref, keys.pieces);
    if (piece !== null) return { via: 'PIECE', piece };
  }

  for (const item of keys.itemCodes ?? []) {
    if (!item) continue;
    const itemCode = normaliseScan(item);
    if (itemCode && c === itemCode) return { via: 'ITEM_REF', piece: null };
  }

  return null;
}

/**
 * How many labels an order gets: one per unit of quantity, the way the reference
 * printed eight labels for a Total Qty of eight. An order with no items still
 * gets one, because something has to go on the carton.
 */
export function pieceCount(o: PieceCountSource): number {
  const qty = o.items.reduce((n, it) => n + it.qty, 0);
  // shortcut: capped at 100 pages, a pallet's worth. Raise it when someone ships
  // more than that in one consignment and actually wants 100+ labels.
  return Math.min(Math.max(qty, 1), 100);
}

/** The scannable id for one carton: the order's number, ours or the External ID, plus a piece suffix. */
export function pieceCode(number: string, piece: number): string {
  return `${number}-${String(piece).padStart(3, '0')}`;
}

/** An order as it is stored, with everything that is or was a code of it. */
export interface ScannableOrder {
  orderNo: string;
  clientReference: string | null;
  /** Codes an edit took away once the order had a driver: see `retiredScanCodes`. */
  formerScanCodes: string[];
  items: { barcode: string | null; qty: number }[];
}

/** The codes that belong to one stored order, in the shape `matchScan` reads. */
export function scanKeysOf(o: ScannableOrder): ScanKeys {
  return {
    orderNo: o.orderNo,
    pieces: pieceCount(o),
    clientReference: o.clientReference,
    itemCodes: [...o.items.map((i) => i.barcode), ...o.formerScanCodes],
  };
}

/**
 * The codes an edit takes away from an order. They stay on the parcel, and a phone
 * without signal may have scanned one already: refusing that proof with
 * SCAN_MISMATCH makes the app delete the only copy.
 */
export function retiredScanCodes(before: ScannableOrder, after: ScannableOrder): string[] {
  const now = scanKeysOf(after);
  const pieces = (number: string) =>
    Array.from({ length: pieceCount(before) }, (_, i) => pieceCode(number, i + 1));
  const codes = [
    before.clientReference,
    ...before.items.map((i) => i.barcode),
    ...pieces(before.orderNo),
    ...(before.clientReference ? pieces(before.clientReference) : []),
  ];
  return [...new Set(codes)].filter(
    (c): c is string => c !== null && normaliseScan(c) !== '' && !matchScan(c, now),
  );
}
