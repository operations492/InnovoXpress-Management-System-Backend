/**
 * Generated customer codes for the operator quick-create (spec §4.11). Pure —
 * no database, no server.
 */
import { describe, expect, it, vi } from 'vitest';

// quickCreateClient is exercised against a stubbed repository: no database.
vi.mock('../src/modules/clients/clients.repository.js', () => ({
  findByPhoneTail: vi.fn(async () => null),
  findByName: vi.fn(async () => null),
  findCodesStartingWith: vi.fn(async () => []),
  create: vi.fn(async (data: Record<string, unknown>) => ({ id: 'new', ...data })),
  isCodeConflict: vi.fn(() => false),
}));

import * as repo from '../src/modules/clients/clients.repository.js';
import { quickCreateClient } from '../src/modules/clients/clients.service.js';
import {
  RESERVED_CODES,
  WALK_IN_NAME,
  codeBase,
  isWalkInName,
  phoneDigits,
  pickCode,
} from '../src/modules/clients/clientCode.js';

const NONE: ReadonlySet<string> = new Set();
const CODE_RULE = /^[A-Za-z0-9]{2,6}$/;

/** Every candidate pickCode would try for `base`, in order: base, base2 … base9999. */
function candidates(base: string): string[] {
  const out: string[] = [];
  for (let n = 1; n <= 9999; n++) {
    const suffix = n === 1 ? '' : String(n);
    out.push(base.slice(0, 6 - suffix.length) + suffix);
  }
  return out;
}

/** A name to its generated code, given what is already taken. */
const codeFor = (name: string, taken: ReadonlySet<string> = NONE) => pickCode(codeBase(name), taken);

describe('codeBase', () => {
  it.each([
    ['John Smith', 'JS'],
    ['Acme', 'ACM'],
    ['A', 'AX'],
    ['Big Blue Box Co Ltd', 'BBBC'],
    ['W L K', 'WLK'],
    ['Gta', 'GTA'],
    ['Ink Xpress Delivery', 'IXD'],
    ['Mike And Nancy Inc', 'MANI'],
  ])('%s → %s', (name, base) => {
    expect(codeBase(name)).toBe(base);
  });

  it('ignores punctuation and spacing between words', () => {
    expect(codeBase('  john   smith  ')).toBe('JS');
    expect(codeBase('O’Brien-Smith & Sons')).toBe('OBSS');
  });

  it('gives XX for a name with no Latin letters or digits', () => {
    expect(codeBase('محمد علی')).toBe('XX');
    expect(codeBase('李明')).toBe('XX');
    expect(codeBase('!!!')).toBe('XX');
  });
});

describe('pickCode', () => {
  it('takes the base when it is free, then base2, base3 …', () => {
    expect(codeFor('John Smith')).toBe('JS');
    expect(codeFor('John Smith', new Set(['JS']))).toBe('JS2');
    expect(codeFor('John Smith', new Set(['JS', 'JS2']))).toBe('JS3');
    expect(codeFor('Acme')).toBe('ACM');
  });

  it('compares taken codes upper-case', () => {
    expect(pickCode('JS', new Set(['js', 'Js2']))).toBe('JS3');
  });

  it('cuts the base so a longer suffix still fits six characters', () => {
    const taken = new Set(['BBBC', ...Array.from({ length: 98 }, (_, i) => `BBBC${i + 2}`)]);
    expect(taken.has('BBBC99')).toBe(true);
    expect(codeFor('Big Blue Box Co Ltd', taken)).toBe('BBB100');

    const all = candidates('BBBC');
    expect(all[98]).toBe('BBBC99');
    expect(all[99]).toBe('BBB100');
    expect(all[999]).toBe('BB1000');
    expect(all[9998]).toBe('BB9999');
  });

  it.each([
    ['W L K', 'WLK2'],
    ['Gta', 'GTA2'],
    ['Ink Xpress Delivery', 'IXD2'],
    ['Mike And Nancy Inc', 'MANI2'],
  ])('skips a seed-owned code: %s → %s', (name, code) => {
    expect(codeFor(name)).toBe(code);
  });

  it('never returns a reserved code', () => {
    for (const reserved of RESERVED_CODES) {
      const picked = pickCode(reserved, NONE);
      expect(picked).not.toBeNull();
      expect(RESERVED_CODES).not.toContain(picked);
    }
    // Reserved and taken are both skipped: GTA (reserved), GTA2 (taken) → GTA3.
    expect(pickCode('GTA', new Set(['GTA2']))).toBe('GTA3');
  });

  it('has no 30-candidate cap: the 31st "J S" gets JS31', () => {
    const taken = new Set(['JS', ...Array.from({ length: 29 }, (_, i) => `JS${i + 2}`)]);
    expect(taken.size).toBe(30);
    expect(taken.has('JS30')).toBe(true);
    expect(codeFor('J S', taken)).toBe('JS31');
  });

  it('reaches JS9999 for the 10 000th two-initial name', () => {
    const taken = new Set(candidates('JS').slice(0, 9998));
    expect(pickCode('JS', taken)).toBe('JS9999');
  });

  it('gives a non-Latin name XX, then XX2', () => {
    expect(codeFor('李明')).toBe('XX');
    expect(codeFor('محمد علی', new Set(['XX']))).toBe('XX2');
  });

  it('returns null when base … base9999 are all taken', () => {
    expect(pickCode('JS', new Set(candidates('JS')))).toBeNull();
    expect(pickCode('BBBC', new Set(candidates('BBBC')))).toBeNull();
  });

  it('only ever returns a valid code of at most six characters', () => {
    const names = ['John Smith', 'Acme', 'A', 'Big Blue Box Co Ltd', 'W L K', 'Gta', '李明', 'Zed 9 Logistics Inc Ltd'];
    for (const name of names) {
      const base = codeBase(name);
      const all = candidates(base);
      // Free, then with the first 9, 99, 999 and 9998 candidates taken.
      for (const takenCount of [0, 9, 99, 999, 9998]) {
        const code = pickCode(base, new Set(all.slice(0, takenCount)));
        expect(code).not.toBeNull();
        expect(code!.length).toBeLessThanOrEqual(6);
        expect(code).toMatch(CODE_RULE);
      }
    }
  });
});

describe('phoneDigits', () => {
  it('keeps digits only', () => {
    expect(phoneDigits('+1 (416) 555-0140')).toBe('14165550140');
    expect(phoneDigits('416.555.0140 ext 12')).toBe('416555014012');
    expect(phoneDigits('no digits')).toBe('');
  });

  it('gives the last ten digits a country code cannot hide', () => {
    expect(phoneDigits('+1 416 555 0140').slice(-10)).toBe(phoneDigits('(416) 555-0140').slice(-10));
  });
  it('keeps accented names as whole words', () => {
    expect(codeBase('Hélène Tremblay')).toBe('HT');
    expect(codeBase('Café Côté')).toBe('CC');
  });
});

describe('isWalkInName', () => {
  it('matches the walk-in name in any case, spaces ignored', () => {
    expect(isWalkInName(WALK_IN_NAME)).toBe(true);
    expect(isWalkInName('  WALK-IN ')).toBe(true);
    expect(isWalkInName('walk-in')).toBe(true);
  });

  it('leaves other names alone', () => {
    expect(isWalkInName('Walk-in Brampton')).toBe(false);
    expect(isWalkInName('Walkin')).toBe(false);
    expect(isWalkInName('John Smith')).toBe(false);
  });
});

describe('quickCreateClient and the reserved walk-in name', () => {
  // With no WLK row yet, findByName finds nothing — the name must still be refused,
  // or the walk-in row's own first-use insert later breaks clients.name @unique.
  it('refuses "Walk-in" as the name even when no client has it yet', async () => {
    vi.mocked(repo.create).mockClear();
    await expect(quickCreateClient({ name: 'walk-in', phone: '416 555 0100' })).rejects.toMatchObject({
      status: 409,
    });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('refuses it as the company too, since the company becomes the name', async () => {
    vi.mocked(repo.create).mockClear();
    await expect(
      quickCreateClient({ name: 'Jane Doe', phone: '416 555 0101', company: ' Walk-in ' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('still creates an ordinary customer', async () => {
    vi.mocked(repo.create).mockClear();
    const dto = await quickCreateClient({ name: 'Walk-in Brampton', phone: '416 555 0102' });
    expect(dto.name).toBe('Walk-in Brampton');
    expect(repo.create).toHaveBeenCalledTimes(1);
  });
});
