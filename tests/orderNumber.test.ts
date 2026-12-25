import { describe, it, expect } from 'vitest';
import { BARCODE_MAX, fitsBarcode, hasExternalId, mainNumber } from '../src/utils/orderNumber.js';

const OURS = 'DRZ-20261215-0007';
const order = (clientReference: string | null) => ({ orderNo: OURS, clientReference });

describe('mainNumber', () => {
  it('is the External ID when the order has one', () => {
    expect(hasExternalId(order('PO-1001'))).toBe(true);
    expect(mainNumber(order('PO-1001'))).toBe('PO-1001');
  });

  it('is trimmed', () => {
    expect(mainNumber(order('  PO-1001 '))).toBe('PO-1001');
  });

  it.each([null, '', '   '])('is our own number when the External ID is %j', (ref) => {
    expect(hasExternalId(order(ref))).toBe(false);
    expect(mainNumber(order(ref))).toBe(OURS);
  });

  // When nobody typed one, our own number is stored in that column.
  it.each([OURS, OURS.toLowerCase(), ` ${OURS} `, 'DRZ-20261215- 0007'])(
    'treats %j as our own number, not as an External ID',
    (ref) => {
      expect(hasExternalId(order(ref))).toBe(false);
      expect(mainNumber(order(ref))).toBe(OURS);
    },
  );
});

describe('fitsBarcode', () => {
  it('holds up to 28 characters', () => {
    expect(BARCODE_MAX).toBe(28);
    expect(fitsBarcode('A'.repeat(28))).toBe(true);
    expect(fitsBarcode(`  ${'A'.repeat(28)}  `)).toBe(true);
    expect(fitsBarcode('A'.repeat(29))).toBe(false);
  });

  it.each(['PO-1001 / A#7', 'po_1.2'])('takes plain keyboard characters: %s', (ref) => {
    expect(fitsBarcode(ref)).toBe(true);
  });

  it.each(['\u00c9-100', 'PO\t1', '\u6771\u4eac', '', '   '])('refuses %j', (ref) => {
    expect(fitsBarcode(ref)).toBe(false);
  });
});
