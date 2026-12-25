import { normaliseScan } from './scanMatch.js';

/**
 * Which number names an order.
 *
 * Some companies send their own number (External ID, `clientReference`). When an
 * order has one, that is the number people see, print and scan, and ours stands
 * behind it. When none was typed the create path stores our own number in that
 * column, so "has one" means filled AND different from ours, compared the way a
 * scanner compares them.
 *
 * The one place this is decided here; the console and the driver app
 * (`features/tasks/orderNumber.ts`) carry the same rule. Our number stays the key
 * for invoices, quotes, file names, alerts and the POD report.
 */
export interface OrderNumbers {
  orderNo: string;
  /** Required on purpose: a query that forgets to select it does not compile. */
  clientReference: string | null;
}

export function hasExternalId(o: OrderNumbers): boolean {
  const ref = normaliseScan(o.clientReference ?? '');
  return ref !== '' && ref !== normaliseScan(o.orderNo);
}

/** The number an order goes by: its External ID when it has one, else ours. */
export function mainNumber(o: OrderNumbers): string {
  return hasExternalId(o) ? o.clientReference!.trim() : o.orderNo;
}

/** The longest External ID a label's barcode can hold and still be read by a phone. */
export const BARCODE_MAX = 28;

/** Can a barcode carry this External ID? Plain keyboard characters only, and not too long. */
export function fitsBarcode(externalId: string): boolean {
  const ref = externalId.trim();
  return ref.length <= BARCODE_MAX && /^[\x20-\x7e]+$/.test(ref);
}
