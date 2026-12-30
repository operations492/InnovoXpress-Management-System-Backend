import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareRun } from '../src/utils/shareRun.js';

/** A load whose runs end when the test says so. A run answers with its own number: 1, 2, 3… */
function controlled() {
  const runs: Array<{ end: () => void; fail: (e: Error) => void }> = [];
  const load = () =>
    new Promise<number>((resolve, reject) => {
      const n = runs.length + 1;
      runs.push({ end: () => resolve(n), fail: reject });
    });
  const run = (n: number) => {
    const r = runs[n - 1];
    if (!r) throw new Error(`run ${n} has not started`);
    return r;
  };
  return { load, run, started: () => runs.length };
}

/** Lets everything that is ready to happen, happen. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('shareRun', () => {
  it('is not a cache: with nobody else asking, every question gets a run of its own', async () => {
    const { load, run, started } = controlled();
    const ask = shareRun(load);

    const first = ask();
    run(1).end();
    expect(await first).toBe(1);
    await settle();

    const second = ask();
    expect(started()).toBe(2);
    run(2).end();
    expect(await second).toBe(2);
  });

  it('gives 200 callers at once their answers from two runs', async () => {
    const { load, run, started } = controlled();
    const ask = shareRun(load);

    const answers = Promise.all(Array.from({ length: 200 }, () => ask()));
    expect(started()).toBe(1);
    run(1).end();
    await settle();
    expect(started()).toBe(2);
    run(2).end();

    expect(await answers).toEqual([1, ...Array<number>(199).fill(2)]);
    expect(started()).toBe(2);
  });

  it('gives a caller who arrives during a run the next run, never the one in progress', async () => {
    const { load, run, started } = controlled();
    const ask = shareRun(load);

    const first = ask();
    const during = ask();
    let answered = false;
    void during.then(() => (answered = true));

    run(1).end();
    expect(await first).toBe(1);
    await settle();
    expect(answered).toBe(false);
    expect(started()).toBe(2);

    // Run 2 is in progress now, so it is too old for this one.
    const duringSecond = ask();
    run(2).end();
    expect(await during).toBe(2);
    await settle();
    run(3).end();
    expect(await duringSecond).toBe(3);
    expect(started()).toBe(3);
  });

  it('passes an error to those who asked for that run, and to nobody else', async () => {
    const { load, run, started } = controlled();
    const ask = shareRun(load);

    const first = ask();
    const waiting = [ask(), ask(), ask()];
    const outcomes = Promise.allSettled([first, ...waiting]);

    run(1).fail(new Error('first'));
    await settle();
    run(2).fail(new Error('second'));

    expect((await outcomes).map((o) => (o.status === 'rejected' ? (o.reason as Error).message : o.value))).toEqual([
      'first',
      'second',
      'second',
      'second',
    ]);

    const after = ask();
    expect(started()).toBe(3);
    run(3).end();
    expect(await after).toBe(3);
  });

  it('gives a waiting caller a good answer when the run before it failed', async () => {
    const { load, run } = controlled();
    const ask = shareRun(load);

    const first = ask().catch((e: Error) => e.message);
    const waiting = ask();
    run(1).fail(new Error('down'));
    expect(await first).toBe('down');
    await settle();
    run(2).end();
    expect(await waiting).toBe(2);
  });

  it('stops waiting for a run that hangs after 15 seconds', async () => {
    const { load, run, started } = controlled();
    const ask = shareRun(load);

    const stuck = ask();
    const waiting = ask();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(started()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(started()).toBe(2);

    // The stuck one ends after all: its caller is answered, and run 2 still counts as in progress.
    run(1).end();
    expect(await stuck).toBe(1);
    const late = ask();
    await settle();
    expect(started()).toBe(2);

    run(2).end();
    expect(await waiting).toBe(2);
    await settle();
    run(3).end();
    expect(await late).toBe(3);
  });

  it('takes another limit, and a run that ends in time leaves no timer behind', async () => {
    const { load, run, started } = controlled();
    const ask = shareRun(load, 200);

    const quick = ask();
    run(1).end();
    await quick;
    await settle();
    expect(vi.getTimerCount()).toBe(0);

    void ask();
    void ask();
    await vi.advanceTimersByTimeAsync(200);
    expect(started()).toBe(3);
  });

  it('never answers from before the question, however close to the end of a run it comes', async () => {
    // One clock for questions and runs. Two callers come at every single step, so
    // some of them fall exactly between the end of one run and the start of the next.
    let clock = 0;
    let running = 0;
    let most = 0;
    let started = 0;
    const ask = shareRun(async () => {
      const startedAt = ++clock;
      started += 1;
      most = Math.max(most, ++running);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      running -= 1;
      return startedAt;
    });

    const tooOld: Array<Promise<boolean>> = [];
    const question = () => {
      const askedAt = ++clock;
      tooOld.push(ask().then((startedAt) => startedAt < askedAt));
    };
    for (let i = 0; i < 300; i += 1) {
      question();
      question();
      await Promise.resolve();
    }

    expect((await Promise.all(tooOld)).filter(Boolean)).toHaveLength(0);
    expect(most).toBe(1);
    expect(started).toBeGreaterThan(5);
    expect(started).toBeLessThan(100);
  });
});
