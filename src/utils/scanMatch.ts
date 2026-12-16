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
 *   - ITEM_REF    any item's Reference (`consignment_items.barcode`).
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

    const prefix = `${orderNo}-`;
    if (c.startsWith(prefix)) {
      const suffix = c.slice(prefix.length);
      if (PIECE_SUFFIX.test(suffix)) {
        const piece = Number(suffix);
        if (piece >= 1 && piece <= keys.pieces) return { via: 'PIECE', piece };
      }
    }
  }

  const ref = keys.clientReference ? normaliseScan(keys.clientReference) : '';
  if (ref && ref !== orderNo && c === ref) return { via: 'CLIENT_REF', piece: null };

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

/** The scannable id for one carton: the order number plus a piece suffix. */
export function pieceCode(orderNo: string, piece: number): string {
  return `${orderNo}-${String(piece).padStart(3, '0')}`;
}
