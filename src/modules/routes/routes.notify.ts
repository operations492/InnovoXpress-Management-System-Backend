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

export type RoutePushKind = 'route-assigned' | 'route-updated' | 'route-cancelled';

interface RoutePushInfo {
  routeId: string;
  stops: number;
  startLabel?: string | null;
}

function textFor(kind: RoutePushKind, info: RoutePushInfo): { title: string; body: string } {
  switch (kind) {
    case 'route-assigned': {
      const label = info.startLabel?.trim();
      return {
        title: `New route: ${info.stops} stops`,
        body: label ? `Start at ${label}` : 'Open the app to see your stops in order',
      };
    }
    case 'route-updated':
      return {
        title: 'Your route changed',
        body: `${info.stops} stops — open the app for the new order`,
      };
    case 'route-cancelled':
      return {
        title: 'Route cancelled',
        body: 'Dispatch cleared your planned route',
      };
  }
}

async function send(driverId: string, kind: RoutePushKind, info: RoutePushInfo): Promise<void> {
  const token = await findDriverPushToken(driverId);
  if (!token) return;

  const { title, body } = textFor(kind, info);
  await sendPush(
    [
      {
        to: token,
        title,
        body,
        // Small on purpose — Expo and APNs cap the message at 4KB, and the app
        // refetches the real route the moment it opens. Unknown kinds land on
        // the driver app's home screen, which is intended.
        data: { kind, routeId: info.routeId },
      },
    ],
    'jobs',
  );
}

export function notifyDriverRoute(
  driverId: string,
  kind: RoutePushKind,
  info: { routeId: string; stops: number; startLabel?: string | null },
): void {
  try {
    void send(driverId, kind, info).catch((e: unknown) => {
      console.warn('[push] route notify failed:', e instanceof Error ? e.message : e);
    });
  } catch (e) {
    // Belt and braces: nothing synchronous above should throw, but this must not.
    console.warn('[push] route notify failed:', e instanceof Error ? e.message : e);
  }
}
