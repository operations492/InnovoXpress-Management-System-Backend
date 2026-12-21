/**
 * Pure: the Zod schema for a client's signature-template boxes. No database.
 */
import { describe, expect, it } from 'vitest';
import {
  putTemplateSchema,
  signatureFieldsSchema,
  templateKindParamSchema,
} from '../src/schemas/signatureTemplate.schema.js';

const box = {
  leg: 'PICKUP',
  field: 'SIGNATURE',
  page: 0,
  x: 0.1,
  y: 0.8,
  w: 0.3,
  h: 0.08,
};

const ok = (fields: unknown) => signatureFieldsSchema.safeParse(fields).success;

describe('signatureFieldsSchema', () => {
  it('accepts an empty list and a valid box', () => {
    expect(ok([])).toBe(true);
    expect(ok([box, { ...box, leg: 'DELIVERY', field: 'DATE', page: 2 }])).toBe(true);
  });

  it('accepts every leg and field kind', () => {
    for (const leg of ['PICKUP', 'DELIVERY'])
      for (const field of ['SIGNATURE', 'NAME', 'DATE', 'TIME']) expect(ok([{ ...box, leg, field }])).toBe(true);
  });

  it('rejects unknown leg / field values and unknown keys', () => {
    expect(ok([{ ...box, leg: 'pickup' }])).toBe(false);
    expect(ok([{ ...box, field: 'INITIALS' }])).toBe(false);
    expect(ok([{ ...box, colour: 'red' }])).toBe(false);
  });

  it('bounds the page to an integer 0..199', () => {
    expect(ok([{ ...box, page: 199 }])).toBe(true);
    expect(ok([{ ...box, page: 200 }])).toBe(false);
    expect(ok([{ ...box, page: -1 }])).toBe(false);
    expect(ok([{ ...box, page: 1.5 }])).toBe(false);
  });

  it('keeps x/y in [0,1] and w/h in [0.005,1]', () => {
    expect(ok([{ ...box, x: 0, y: 0 }])).toBe(true);
    expect(ok([{ ...box, x: -0.01 }])).toBe(false);
    expect(ok([{ ...box, y: 1.01 }])).toBe(false);
    expect(ok([{ ...box, w: 0.005 }])).toBe(true);
    expect(ok([{ ...box, w: 0.004 }])).toBe(false);
    expect(ok([{ ...box, h: 0 }])).toBe(false);
    expect(ok([{ ...box, h: 1.1, y: 0 }])).toBe(false);
  });

  it('refuses a box that runs off the page, with a small rounding tolerance', () => {
    expect(ok([{ ...box, x: 0.7, w: 0.3 }])).toBe(true);
    expect(ok([{ ...box, x: 0.7, w: 0.3005 }])).toBe(true);
    expect(ok([{ ...box, x: 0.8, w: 0.3 }])).toBe(false);
    expect(ok([{ ...box, y: 0.95, h: 0.08 }])).toBe(false);
  });

  it('caps the list at 24 boxes', () => {
    expect(ok(Array.from({ length: 24 }, () => box))).toBe(true);
    expect(ok(Array.from({ length: 25 }, () => box))).toBe(false);
  });

  it('rejects a non-array and non-numeric coordinates', () => {
    expect(ok({})).toBe(false);
    expect(ok([{ ...box, x: '0.1' }])).toBe(false);
  });
});

describe('putTemplateSchema', () => {
  it('takes fields and an optional sampleFromDocumentId, nothing else', () => {
    expect(putTemplateSchema.safeParse({ fields: [box] }).success).toBe(true);
    expect(putTemplateSchema.safeParse({ fields: [], sampleFromDocumentId: 'doc1' }).success).toBe(true);
    expect(putTemplateSchema.safeParse({ fields: [], samplePath: 'x' }).success).toBe(false);
    expect(putTemplateSchema.safeParse({}).success).toBe(false);
  });
});

describe('templateKindParamSchema', () => {
  it('accepts the order-document slugs only', () => {
    expect(templateKindParamSchema.safeParse({ clientId: 'c1', kind: 'release-letter' }).success).toBe(true);
    expect(templateKindParamSchema.safeParse({ clientId: 'c1', kind: 'bill-of-lading' }).success).toBe(true);
    expect(templateKindParamSchema.safeParse({ clientId: 'c1', kind: 'RELEASE_LETTER' }).success).toBe(false);
  });
});
