import { createHash } from 'node:crypto';
import type { LayoutWidget } from '../../schemas/dashboard.schema.js';
import { addDays } from '../../utils/businessTime.js';
import { boardDay } from '../../utils/orderBoard.js';
import { shareRun } from '../../utils/shareRun.js';
import { findLivePositions } from '../locations/locations.repository.js';
import * as repo from './dashboard.repository.js';

const HISTORY_DAYS = 4;

/**
 * The whole dashboard in one read, shared by everyone who asks meanwhile.
 *
 * Kept as text with its ETag, so a thousand open dashboards cost one read, one
 * JSON.stringify and one hash, not a thousand.
 */
export const getDashboard = shareRun(async () => {
  const today = boardDay();
  const history = Array.from({ length: HISTORY_DAYS }, (_, i) =>
    boardDay(addDays(today.day, i - HISTORY_DAYS + 1)),
  );
  const [numbers, positions] = await Promise.all([
    repo.readNumbers(today, history),
    findLivePositions(today.start, false),
  ]);

  const body = JSON.stringify({ day: today.day, ...numbers, positions });
  return { body, etag: `"${createHash('sha1').update(body).digest('base64url')}"` };
});

/** `null` = this person never changed the default layout. */
export async function getLayout(userId: string) {
  return { widgets: await repo.findLayout(userId) };
}

export async function saveLayout(userId: string, widgets: LayoutWidget[] | null) {
  if (widgets) await repo.saveLayout(userId, widgets);
  else await repo.deleteLayout(userId);
  return { widgets };
}
