import { describe, it, expect } from 'vitest';
import {
  SCAN_METHODS,
  normaliseScan,
  matchScan,
  pieceCount,
  pieceCode,
  type ScanKeys,
} from '../src/utils/scanMatch.js';
import {
  pieceCount as renderPieceCount,
  pieceCode as renderPieceCode,
} from '../src/modules/documents/documents.render.js';

const KEYS: ScanKeys = {
  orderNo: 'DRZ-20261215-0007',
  pieces: 3,
  clientReference: 'DZ-99812',
  itemCodes: ['SKU-A1', null, '', 'sku b2'],
};

describe('SCAN_METHODS', () => {
  it('is SCANNED and KEYED', () => {
    expect(SCAN_METHODS).toEqual(['SCANNED', 'KEYED']);
  });
});

describe('normaliseScan', () => {
  it('trims, removes every whitespace character and upper-cases', () => {
    expect(normaliseScan('  drz-2026 1215-0007\t\n')).toBe('DRZ-20261215-0007');
  });

  it('returns an empty string for blank input', () => {
    expect(normaliseScan('')).toBe('');
    expect(normaliseScan('   \t ')).toBe('');
  });
});

describe('matchScan', () => {
  it('matches the docket barcode (the order number) as ORDER', () => {
    expect(matchScan('DRZ-20261215-0007', KEYS)).toEqual({ via: 'ORDER', piece: null });
  });

  it('matches a piece label as PIECE with its number', () => {
    expect(matchScan('DRZ-20261215-0007-001', KEYS)).toEqual({ via: 'PIECE', piece: 1 });
    expect(matchScan('DRZ-20261215-0007-003', KEYS)).toEqual({ via: 'PIECE', piece: 3 });
  });

  it('agrees with pieceCode for every piece', () => {
    for (let p = 1; p <= KEYS.pieces; p += 1) {
      expect(matchScan(pieceCode(KEYS.orderNo, p), KEYS)).toEqual({ via: 'PIECE', piece: p });
    }
  });

  it('refuses piece 000 and a piece above the count', () => {
    expect(matchScan('DRZ-20261215-0007-000', KEYS)).toBeNull();
    expect(matchScan('DRZ-20261215-0007-004', KEYS)).toBeNull();
  });

  it('requires exactly three digits after the order number', () => {
    expect(matchScan('DRZ-20261215-0007-01', KEYS)).toBeNull();
    expect(matchScan('DRZ-20261215-0007-0001', KEYS)).toBeNull();
    expect(matchScan('DRZ-20261215-0007-0A1', KEYS)).toBeNull();
  });

  it('matches the client reference as CLIENT_REF', () => {
    expect(matchScan('DZ-99812', KEYS)).toEqual({ via: 'CLIENT_REF', piece: null });
  });

  it('ignores a client reference equal to the order number (it is ORDER)', () => {
    const keys: ScanKeys = { ...KEYS, clientReference: 'drz-20261215-0007' };
    expect(matchScan('DRZ-20261215-0007', keys)).toEqual({ via: 'ORDER', piece: null });
  });

  it('ignores an empty or missing client reference', () => {
    expect(matchScan('', { ...KEYS, clientReference: '' })).toBeNull();
    expect(matchScan('DZ-99812', { ...KEYS, clientReference: null })).toBeNull();
    expect(matchScan('DZ-99812', { orderNo: KEYS.orderNo, pieces: 1 })).toBeNull();
  });

  it('matches any non-empty item code as ITEM_REF', () => {
    expect(matchScan('SKU-A1', KEYS)).toEqual({ via: 'ITEM_REF', piece: null });
    expect(matchScan('SKUB2', KEYS)).toEqual({ via: 'ITEM_REF', piece: null });
  });

  it('never matches an empty or whitespace-only code', () => {
    expect(matchScan('', KEYS)).toBeNull();
    expect(matchScan('   ', KEYS)).toBeNull();
    expect(matchScan(' \t\n', { ...KEYS, itemCodes: ['', null, '  '] })).toBeNull();
  });

  it('accepts lowercase and spaced input', () => {
    expect(matchScan('drz-20261215-0007', KEYS)).toEqual({ via: 'ORDER', piece: null });
    expect(matchScan(' drz-20261215-0007-002 ', KEYS)).toEqual({ via: 'PIECE', piece: 2 });
    expect(matchScan('dz-99812', KEYS)).toEqual({ via: 'CLIENT_REF', piece: null });
    expect(matchScan('sku-a1', KEYS)).toEqual({ via: 'ITEM_REF', piece: null });
  });

  it('rejects another order’s codes', () => {
    expect(matchScan('DRZ-20261215-0008', KEYS)).toBeNull();
    expect(matchScan('DRZ-20261215-0008-001', KEYS)).toBeNull();
    expect(matchScan('SKU-ZZ', KEYS)).toBeNull();
  });

  it('works with no client reference or item codes at all', () => {
    const keys: ScanKeys = { orderNo: 'TCS-20261215-0001', pieces: 1 };
    expect(matchScan('TCS-20261215-0001', keys)).toEqual({ via: 'ORDER', piece: null });
    expect(matchScan('TCS-20261215-0001-001', keys)).toEqual({ via: 'PIECE', piece: 1 });
    expect(matchScan('TCS-20261215-0001-002', keys)).toBeNull();
  });
});

describe('pieceCount', () => {
  it('sums item quantities', () => {
    expect(pieceCount({ items: [{ qty: 2 }, { qty: 3 }] })).toBe(5);
  });

  it('gives an order with no items (or zero qty) one label', () => {
    expect(pieceCount({ items: [] })).toBe(1);
    expect(pieceCount({ items: [{ qty: 0 }] })).toBe(1);
  });

  it('caps at 100', () => {
    expect(pieceCount({ items: [{ qty: 100 }] })).toBe(100);
    expect(pieceCount({ items: [{ qty: 80 }, { qty: 70 }] })).toBe(100);
  });
});

describe('pieceCode', () => {
  it('pads the piece number to three digits', () => {
    expect(pieceCode('DRZ-20261215-0007', 1)).toBe('DRZ-20261215-0007-001');
    expect(pieceCode('DRZ-20261215-0007', 42)).toBe('DRZ-20261215-0007-042');
    expect(pieceCode('DRZ-20261215-0007', 100)).toBe('DRZ-20261215-0007-100');
  });
});

describe('documents.render re-exports', () => {
  it('are the same functions', () => {
    expect(renderPieceCount).toBe(pieceCount);
    expect(renderPieceCode).toBe(pieceCode);
  });
});
