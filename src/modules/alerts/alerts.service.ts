/*
 * Operator alerts — reads for the console and the three operator actions.
 * Wording lives in the console; this hands back the alert plus the live order
 * and driver it is about, so a status change shows without the alert changing.
 */
import { env } from '../../config/env.js';
import { AppError } from '../../utils/httpError.js';
import { businessDate, startOfBusinessDay } from '../../utils/businessTime.js';
import * as repo from './alerts.repository.js';
import type { AlertRow } from './alerts.repository.js';
import { checkNow, SWEEP_INTERVAL_MS } from './alerts.checker.js';
import type { AlertFacts } from './alerts.rules.js';
import { groupProofs, type AlertUpdateDto, type OrderMessageDto } from './alerts.updates.js';

/** The heartbeat counts as stale after this long without a completed sweep. */
const STALE_AFTER_MS = 3 * 60_000;

export interface AlertOrderDto {
  id: string;
  orderNo: string;
  status: string;
  clientName: string;
  pickupAfter: string;
  pickupBefore: string;
  deliverBefore: string;
}

export interface AlertDto {
  id: string;
  rule: string;
  severity: string;
  status: string;
  openedAt: string;
  notifiedAt: string;
  snoozedUntil: string | null;
  claimedBy: { id: string; name: string } | null;
  claimedAt: string | null;
  resolvedAt: string | null;
  resolution: string | null;
  resolutionNote: string | null;
  resolvedBy: { id: string; name: string } | null;
  lateMinutes: number | null;
  order: AlertOrderDto | null;
  /** The per-driver rules: every order the alert is about now, most urgent first. */
  orders: AlertOrderDto[];
  driver: { id: string; name: string; mobile: string | null; userId: string | null } | null;
  facts: {
    silenceSince: string | null;
    lastPositionAt: string | null;
    signedOutAt: string | null;
    waitingSince: string | null;
    stop: 'PICKUP' | 'DELIVERY' | null;
  };
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

async function toDtos(rows: AlertRow[]): Promise<AlertDto[]> {
  const orderIds = new Set<string>();
  const driverIds = new Set<string>();
  const userIds = new Set<string>();
  for (const r of rows) {
    if (r.consignmentId) orderIds.add(r.consignmentId);
    for (const id of factsOf(r).orderIds ?? []) orderIds.add(id);
    if (r.driverId) driverIds.add(r.driverId);
    if (r.claimedById) userIds.add(r.claimedById);
    if (r.resolvedById) userIds.add(r.resolvedById);
  }

  const orders = await repo.ordersByIds([...orderIds]);
  // An order alert names whoever holds the order now (it may have been reassigned since).
  for (const o of orders) if (o.driverId) driverIds.add(o.driverId);
  const [drivers, logins, users] = await Promise.all([
    repo.driversByIds([...driverIds]),
    repo.loginsForDrivers([...driverIds]),
    repo.usersByIds([...userIds]),
  ]);

  const orderById = new Map(
    orders.map((o) => [
      o.id,
      {
        dto: <AlertOrderDto>{
          id: o.id,
          orderNo: o.orderNo,
          status: o.status,
          clientName: o.client.name,
          pickupAfter: o.pickupAfter.toISOString(),
          pickupBefore: o.pickupBefore.toISOString(),
          deliverBefore: o.deliverBefore.toISOString(),
        },
        driverId: o.driverId,
      },
    ]),
  );
  const driverById = new Map(drivers.map((d) => [d.id, d]));
  const loginOf = new Map(logins.map((l) => [l.driverId as string, l.id]));
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const person = (id: string | null) => (id ? { id, name: userName.get(id) ?? 'Someone' } : null);

  return rows.map((r) => {
    const facts = factsOf(r);
    const order = r.consignmentId ? orderById.get(r.consignmentId) : undefined;
    const driverId = r.driverId ?? order?.driverId ?? null;
    return {
      id: r.id,
      rule: r.rule,
      severity: r.severity,
      status: r.status,
      openedAt: r.openedAt.toISOString(),
      notifiedAt: r.notifiedAt.toISOString(),
      snoozedUntil: iso(r.snoozedUntil),
      claimedBy: person(r.claimedById),
      claimedAt: iso(r.claimedAt),
      resolvedAt: iso(r.resolvedAt),
      resolution: r.resolution,
      resolutionNote: r.resolutionNote,
      resolvedBy: person(r.resolvedById),
      lateMinutes: r.lateMinutes,
      order: order?.dto ?? null,
      orders: (facts.orderIds ?? [])
        .map((id) => orderById.get(id)?.dto)
        .filter((o): o is AlertOrderDto => !!o),
      driver: driverId
        ? {
            id: driverId,
            name: driverById.get(driverId)?.name ?? 'Driver',
            mobile: driverById.get(driverId)?.mobile ?? null,
            userId: loginOf.get(driverId) ?? null,
          }
        : null,
      facts: {
        silenceSince: facts.silenceSince ?? null,
        lastPositionAt: facts.lastPositionAt ?? null,
        signedOutAt: facts.signedOutAt ?? null,
        waitingSince: facts.waitingSince ?? null,
        stop: facts.stop ?? null,
      },
    };
  });
}

function factsOf(r: { facts: unknown }): AlertFacts {
  return r.facts && typeof r.facts === 'object' ? (r.facts as AlertFacts) : {};
}

export async function list() {
  const now = new Date();
  const since = startOfBusinessDay(businessDate(now));
  const [open, resolved, state] = await Promise.all([
    repo.listOpen(),
    repo.listResolvedSince(since),
    repo.engineState(),
  ]);
  const [openDtos, resolvedDtos] = await Promise.all([toDtos(open), toDtos(resolved)]);
  openDtos.sort(
    (a, b) =>
      Number(b.severity === 'CRITICAL') - Number(a.severity === 'CRITICAL') ||
      b.notifiedAt.localeCompare(a.notifiedAt),
  );
  const lastRunAt = state?.lastRunAt ?? null;
  return {
    data: { open: openDtos, resolvedToday: resolvedDtos },
    meta: {
      serverNow: now.toISOString(),
      lastRunAt: iso(lastRunAt),
      checkerStale: !lastRunAt || now.getTime() - lastRunAt.getTime() > STALE_AFTER_MS,
      intervalSeconds: SWEEP_INTERVAL_MS / 1000,
    },
  };
}

/** What was completed today, for the Updates tab, and who wrote today; both also make the info pop-ups. */
export async function updates(): Promise<{ data: { completed: AlertUpdateDto[]; messages: OrderMessageDto[] } }> {
  const today = startOfBusinessDay(businessDate(new Date()));
  const [proofs, chats] = await Promise.all([
    repo.proofsSince(today),
    // While the switch is off nobody can open an order's chat, so a message must not send them there.
    env.ORDER_CHAT_ENABLED === 'true' ? repo.unreadChatsSince(today) : [],
  ]);
  const messages = chats.map((c) => ({ ...c, lastMessageAt: c.lastMessageAt.toISOString() }));
  return { data: { completed: groupProofs(proofs), messages } };
}

async function actorOf(userId: string): Promise<repo.Actor> {
  const [u] = await repo.usersByIds([userId]);
  return { id: userId, name: u?.name ?? null };
}

async function one(id: string): Promise<AlertDto> {
  const row = await repo.findAlert(id);
  if (!row) throw AppError.notFound('Alert not found');
  const [dto] = await toDtos([row]);
  return dto;
}

export async function claim(id: string, userId: string) {
  const ok = await repo.claim(id, await actorOf(userId), new Date());
  if (!ok) {
    const current = await one(id);
    if (current.status === 'CLAIMED' && current.claimedBy?.id === userId) return { data: current };
    if (current.status === 'CLAIMED') {
      throw AppError.conflict(`${current.claimedBy?.name ?? 'Someone'} is already on it.`, {
        claimedBy: current.claimedBy,
      });
    }
    throw AppError.conflict('This alert is already resolved.');
  }
  return { data: await one(id) };
}

export async function snooze(id: string, minutes: number, userId: string) {
  const now = new Date();
  const until = new Date(now.getTime() + minutes * 60_000);
  const ok = await repo.snooze(id, until, await actorOf(userId), now, `${minutes} min`);
  if (!ok) {
    await one(id); // 404 when it does not exist
    throw AppError.conflict('This alert is already resolved.');
  }
  return { data: await one(id) };
}

export async function dismiss(id: string, reason: string, userId: string) {
  const ok = await repo.dismiss(id, reason, await actorOf(userId), new Date());
  if (!ok) {
    await one(id);
    throw AppError.conflict('This alert is already resolved.');
  }
  return { data: await one(id) };
}

/** Re-check now — used right after an assign made from an alert, so it closes at once. */
export async function check() {
  const { ran } = await checkNow();
  return { data: { ran } };
}

export async function consignmentEvents(consignmentId: string) {
  const rows = await repo.eventsForConsignment(consignmentId);
  return {
    data: rows.map((e) => ({
      id: e.id,
      kind: e.kind,
      at: e.at.toISOString(),
      actorName: e.actorName,
      note: e.note,
      rule: e.alert.rule,
      severity: e.alert.severity,
      lateMinutes: e.kind === 'RESOLVED' ? e.alert.lateMinutes : null,
      resolution: e.kind === 'RESOLVED' ? e.alert.resolution : null,
    })),
  };
}
