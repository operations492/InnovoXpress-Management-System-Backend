/**
 * Telling a driver's phone that their planned route changed.
 *
 * The route counterpart of `notifyAssigned` in consignments.service: same
 * transport (`sendPush`), same `jobs` channel, so a driver who mutes dispatch
 * chatter still hears about their run. A route is a plan and gates nothing, so
 * this is a courtesy on top of a write that has already committed.
 *
 * ## This never throws and never blocks
 *
 * The caller gets `void` back immediately. The token lookup and the Expo call
 * run detached, and any failure is logged rather than surfaced: a phone that is
 * off must not turn a saved route into a 500. `sendPush` already swallows its
 * own errors; the `.catch` here covers the token lookup as well.
 *
 * No login, an inactive login, or no push token → nothing is sent, exactly as
 * for job pushes. The app polls its own run underneath, so a missed buzz costs
 * at most one poll interval.
 */

import { sendPush } from '../../utils/push.js';
// "driverId → push token" lookup (active login only), kept in this module's own
// repository so routes imports nothing from consignments.
import { findDriverPushToken } from './routes.repository.js';
import { routeName } from './routes.plan.js';

/** One sent route that lost stops to another route. */
export interface RouteLeft {
  routeId: string;
  routeNo: number | null;
  removed: number;
}

/**
 * What one operator action tells one driver about routes. Each is ONE message,
 * whatever it covers, and always names the route by its number. The caller leaves
 * out whatever the driver never saw: a route that was not Sent, and in the counts
 * the orders his phone did not list.
 */
export type RoutePush =
  /** The first Send. */
  | {
      kind: 'route-assigned';
      routeId: string;
      routeNo: number | null;
      stops: number;
      startLabel?: string | null;
    }
  /** Sent again after changes. */
  | { kind: 'route-updated'; routeId: string; routeNo: number | null; stops: number }
  /**
   * Stops moved to another of his routes. They are gone at once, without a Resend. `jobs`
   * are those he had begun without having been sent them on a route.
   */
  | { kind: 'route-updated'; left: RouteLeft[]; jobs?: number }
  | {
      kind: 'route-cancelled';
      routeId: string;
      routeNo: number | null;
      /** Jobs that left his list before they were collected. */
      removed: number;
      /** Parcels already in his van. */
      onVan: number;
      /** The orders were cancelled too, so what is in the van comes back. */
      ordersCancelled: boolean;
    };

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "Route 1", "Routes 1 and 3", "Routes 1, 2 and 3". */
function namesOf(routes: RouteLeft[]): string {
  // One left over from yesterday can have the same number as one of today.
  const nos = [...new Set(routes.map((r) => String(r.routeNo ?? 1)))];
  const last = nos.pop();
  return nos.length === 0 ? `Route ${last}` : `Routes ${nos.join(', ')} and ${last}`;
}

/** Null when there is nothing to say. */
function messageFor(push: RoutePush): { title: string; body: string; routeId: string } | null {
  if ('left' in push) {
    const left = [...push.left].sort((a, b) => (a.routeNo ?? 1) - (b.routeNo ?? 1));
    if (left.length === 0) return null;
    const stops = count(left.reduce((n, r) => n + r.removed, 0), 'stop');
    return {
      title: `${namesOf(left)} updated`,
      body: `${push.jobs ? `${stops} and ${count(push.jobs, 'more job')}` : stops} removed`,
      // A tap can open one route only.
      routeId: left[0]!.routeId,
    };
  }

  const name = routeName(push.routeNo);
  const { routeId } = push;
  switch (push.kind) {
    case 'route-assigned': {
      const label = push.startLabel?.trim();
      return {
        title: `${name}: ${count(push.stops, 'stop')}`,
        body: label ? `Pickup at ${label}` : 'Open the app to see your stops in order',
        routeId,
      };
    }
    case 'route-updated':
      return {
        title: `${name} updated`,
        body: `${count(push.stops, 'stop')}. Open the app for the new order.`,
        routeId,
      };
    case 'route-cancelled': {
      const removed = push.removed > 0 ? `${count(push.removed, 'job')} removed` : '';
      const parcels = count(push.onVan, 'parcel');
      const body =
        push.onVan === 0
          ? removed
          : push.ordersCancelled
            ? [removed, `Return ${parcels} to dispatch.`].filter(Boolean).join('. ')
            : [removed, `${parcels} still with you`].filter(Boolean).join(', ');
      return {
        title: `${name} cancelled`,
        body: body || 'Open the app to see your jobs',
        routeId,
      };
    }
  }
}

async function send(driverId: string, push: RoutePush): Promise<void> {
  const message = messageFor(push);
  if (!message) return;
  const token = await findDriverPushToken(driverId);
  if (!token) return;

  const { title, body, routeId } = message;
  await sendPush(
    [
      {
        to: token,
        title,
        body,
        // Small on purpose — Expo and APNs cap the message at 4KB, and the app
        // refetches the real route the moment it opens. Unknown kinds land on
        // the driver app's home screen, which is intended.
        data: { kind: push.kind, routeId },
      },
    ],
    'jobs',
  );
}

export function notifyDriverRoute(driverId: string, push: RoutePush): void {
  try {
    void send(driverId, push).catch((e: unknown) => {
      console.warn('[push] route notify failed:', e instanceof Error ? e.message : e);
    });
  } catch (e) {
    // Belt and braces: nothing synchronous above should throw, but this must not.
    console.warn('[push] route notify failed:', e instanceof Error ? e.message : e);
  }
}
