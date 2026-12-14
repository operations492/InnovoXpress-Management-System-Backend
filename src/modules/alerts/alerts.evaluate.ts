/*
 * Operator alerts — the evaluator. Pure: what should be open (from the rules)
 * against what is open (from the database) in, the smallest set of writes out.
 * Running it twice on the same inputs plans nothing the second time, which is
 * what makes a 30 s sweep safe.
 */
import { SEVERITY_RANK, type AlertFacts, type AlertSeverity, type WantedAlert } from './alerts.rules.js';

export type OpenStatus = 'OPEN' | 'CLAIMED' | 'SNOOZED';

export interface OpenAlertRow {
  id: string;
  rule: string;
  severity: AlertSeverity;
  status: OpenStatus;
  dedupKey: string;
  consignmentId: string | null;
  snoozedUntil: Date | null;
  facts: unknown;
}

/** A situation an operator dismissed with a reason: stays quiet unless it gets worse. */
export interface DismissedRow {
  dedupKey: string;
  severity: AlertSeverity;
}

export type AutoResolution = 'AUTO' | 'SUPERSEDED';

export interface SweepPlan {
  create: WantedAlert[];
  /** Severity rose (Warning → Critical): re-announce, and wake it if snoozed. */
  escalate: { id: string; severity: AlertSeverity }[];
  /** A snooze ran out while the problem still holds: back to OPEN, announced again. */
  wake: string[];
  /** The facts moved (e.g. a silent driver picked up another job): update quietly. */
  refresh: { id: string; facts: AlertFacts }[];
  resolve: { id: string; resolution: AutoResolution }[];
}

export function planSweep(
  wanted: WantedAlert[],
  open: OpenAlertRow[],
  dismissed: DismissedRow[],
  now: Date,
): SweepPlan {
  const plan: SweepPlan = { create: [], escalate: [], wake: [], refresh: [], resolve: [] };
  const openByKey = new Map(open.map((a) => [a.dedupKey, a]));

  const dismissedRank = new Map<string, number>();
  for (const d of dismissed) {
    const r = SEVERITY_RANK[d.severity] ?? 0;
    if (r > (dismissedRank.get(d.dedupKey) ?? 0)) dismissedRank.set(d.dedupKey, r);
  }

  const wantedKeys = new Set<string>();
  for (const w of wanted) {
    if (wantedKeys.has(w.dedupKey)) continue; // a rule never emits a key twice; belt and braces
    wantedKeys.add(w.dedupKey);

    const existing = openByKey.get(w.dedupKey);
    if (!existing) {
      const quietUpTo = dismissedRank.get(w.dedupKey);
      if (quietUpTo !== undefined && SEVERITY_RANK[w.severity] <= quietUpTo) continue;
      plan.create.push(w);
      continue;
    }

    if (SEVERITY_RANK[w.severity] > (SEVERITY_RANK[existing.severity] ?? 0)) {
      plan.escalate.push({ id: existing.id, severity: w.severity });
    } else if (
      existing.status === 'SNOOZED' &&
      existing.snoozedUntil !== null &&
      existing.snoozedUntil.getTime() <= now.getTime()
    ) {
      plan.wake.push(existing.id);
    }

    if (stableJson(existing.facts ?? {}) !== stableJson(w.facts)) {
      plan.refresh.push({ id: existing.id, facts: w.facts });
    }
  }

  for (const a of open) {
    if (wantedKeys.has(a.dedupKey)) continue;
    const superseded =
      a.rule === 'NOT_STARTED' &&
      wanted.some((w) => w.rule === 'LATE_PICKUP' && w.consignmentId === a.consignmentId);
    plan.resolve.push({ id: a.id, resolution: superseded ? 'SUPERSEDED' : 'AUTO' });
  }

  return plan;
}

export function isEmptyPlan(p: SweepPlan): boolean {
  return !p.create.length && !p.escalate.length && !p.wake.length && !p.refresh.length && !p.resolve.length;
}

/**
 * JSON with object keys sorted at every level. jsonb hands keys back in its own
 * order, so a plain JSON.stringify comparison would see a change on every sweep
 * and rewrite (and re-broadcast) every alert every 30 s.
 */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortKeys(v);
    }
    return out;
  }
  return value;
}
