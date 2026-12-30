const ignore = () => {};

/**
 * Lets any number of callers share one expensive read without ever being given
 * an old answer.
 *
 * At most one run is in progress and one is waiting. A caller who finds a run in
 * progress does not get that one, because it may have read the data before the
 * change this caller is asking about: he shares the next run instead, with
 * everyone else who asked meanwhile. So the database does the same work for one
 * open dashboard as for a thousand, and no answer is older than its question.
 * That is why this is not a cache with a lifetime.
 *
 * A run older than `giveUpMs` no longer holds the next one back: one query stuck
 * on a dead connection would otherwise stop every later caller.
 *
 * Per process on purpose. A second instance simply does its own runs.
 */
export function shareRun<T>(load: () => Promise<T>, giveUpMs = 15_000): () => Promise<T> {
  let current: { over: Promise<void> } | null = null;
  let next: Promise<T> | null = null;

  const start = (): Promise<T> => {
    const answer = load();
    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, giveUpMs);
      timer.unref();
    });
    const mine = {
      over: Promise.race([answer.then(ignore, ignore), tooLong]).then(() => {
        clearTimeout(timer);
        if (current === mine) current = null;
      }),
    };
    current = mine;
    return answer;
  };

  return () => {
    // First: between two runs `current` is already empty while the next has not started.
    // Whoever comes then shares that one, so nothing can start ahead of those who wait.
    if (next) return next;
    if (!current) return start();
    next = current.over.then(() => {
      next = null;
      return start();
    });
    return next;
  };
}
