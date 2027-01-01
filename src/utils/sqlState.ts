/**
 * True when a database write failed with this SQLSTATE: '23505' (unique), '23P01'
 * (exclusion) or '40P01' (deadlock).
 *
 * Through @prisma/adapter-pg the code turns up in different places for a model call and a
 * raw one, and a unique violation from a model call only says P2002, so the error is
 * walked rather than matched on one shape.
 */
export function hasSqlState(err: unknown, state: '23505' | '23P01' | '40P01'): boolean {
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number): boolean => {
    if (!value || typeof value !== 'object' || depth > 6 || seen.has(value)) return false;
    seen.add(value);
    const e = value as Record<string, unknown>;
    if (e.originalCode === state || e.code === state) return true;
    if (state === '23505' && e.code === 'P2002') return true;
    return [e.cause, e.meta, e.driverAdapterError].some((next) => walk(next, depth + 1));
  };
  return walk(err, 0);
}
