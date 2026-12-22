// Database-free: splitting a long route into Routes-sized pieces.
import { describe, expect, it } from 'vitest';
import { chunkPath } from '../src/modules/routes/routes.plan.js';

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe('chunkPath', () => {
  it('keeps a path that fits one call whole', () => {
    expect(chunkPath(range(27), 25)).toEqual([range(27)]);
  });

  it('splits a longer path into pieces that share their joints', () => {
    const pieces = chunkPath(range(102), 25);
    expect(pieces.map((p) => [p[0], p.at(-1), p.length])).toEqual([
      [0, 26, 27],
      [26, 52, 27],
      [52, 78, 27],
      [78, 101, 24],
    ]);
    for (const p of pieces) expect(p.length - 2).toBeLessThanOrEqual(25);
  });

  it('leaves a final piece of two points when one point is left over', () => {
    expect(chunkPath(range(28), 25).map((p) => p.length)).toEqual([27, 2]);
  });

  it('returns nothing for fewer than two points', () => {
    expect(chunkPath([], 25)).toEqual([]);
    expect(chunkPath([1], 25)).toEqual([]);
  });
});
