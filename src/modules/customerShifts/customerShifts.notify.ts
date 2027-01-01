import { clock, dayClock } from '../../utils/businessTime.js';
import { sendPush } from '../../utils/push.js';
import { findDriverPushToken } from './customerShifts.repository.js';
import type { ShiftRow } from './customerShifts.rules.js';

/*
 * What the driver's phone is told. One operator action, at most one message, sent after
 * the change is saved and never waited for: a slow push service cannot slow an operator,
 * and a lost message loses nothing, because the app also asks by itself.
 */

export type ShiftNews =
  | 'asked'
  | 'approved'
  | 'refused'
  | 'cancelled'
  | 'reminded'
  | 'started'
  | 'ended'
  | 'corrected'
  | 'reopened'
  | 'answered';

function words(news: ShiftNews, s: ShiftRow, by: string): { title: string; body: string } {
  const shift = `${s.clientName} shift`;
  const because = (reason: string | null) => (reason ? ` Reason: ${reason}` : '');
  switch (news) {
    case 'asked':
      return {
        title: `New ${shift}`,
        body: `${by} asks you to work${
          s.plannedStartAt ? ` from ${dayClock(s.plannedStartAt)}` : ''
        }. Open the app to accept or decline.`,
      };
    case 'approved':
      return { title: `${shift} approved`, body: 'Press Start shift when you begin.' };
    case 'refused':
      return { title: `${shift} not approved`, body: `${by} refused it.${because(s.closeReason)}` };
    case 'cancelled':
      return { title: `${shift} cancelled`, body: `${by} cancelled it.${because(s.closeReason)}` };
    case 'reminded':
      return s.status === 'ASKED'
        ? { title: `${shift} waiting for you`, body: 'Open the app to accept or decline.' }
        : { title: `Start your ${shift}`, body: 'Press Start shift when you begin.' };
    case 'started':
      return {
        title: `${shift} started`,
        body: `${by} started it for you from ${clock(s.startedAt!)}. Press End shift when you finish.`,
      };
    case 'ended':
      return {
        title: `${shift} ended`,
        body: `${by} ended it at ${clock(s.endedAt!)}. Wrong? Report a problem in the app.`,
      };
    case 'corrected':
      return {
        title: `${shift} times corrected`,
        body: `Now ${clock(s.startedAt!)}${s.endedAt ? ` to ${clock(s.endedAt)}` : ''}.${because(
          s.correctReason,
        )}`,
      };
    case 'reopened':
      return {
        title: `${shift} is running again`,
        body: `${by} reopened it. Press End shift when you finish.`,
      };
    case 'answered':
      return {
        title: `${shift}: your problem was looked at`,
        body: s.issueResolution ?? `${by} looked at it.`,
      };
  }
}

async function send(news: ShiftNews, s: ShiftRow, by: string): Promise<void> {
  const token = await findDriverPushToken(s.driverId);
  if (!token) return;
  await sendPush(
    [{ to: token, ...words(news, s, by), data: { kind: 'customer-shift', shiftId: s.id, news } }],
    'jobs',
  );
}

export function tellDriver(news: ShiftNews, shift: ShiftRow, by: string): void {
  void send(news, shift, by).catch((e: unknown) => {
    console.warn('[push] shift notify failed:', e instanceof Error ? e.message : e);
  });
}
