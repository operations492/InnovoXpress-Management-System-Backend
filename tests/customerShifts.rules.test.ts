/*
 * The rules of a customer shift and its money, without a database: which move fits which
 * status, what a late tap is worth, and seconds into cents.
 */
import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { toDriverShiftDto, toEventDto } from '../src/modules/customerShifts/customerShifts.dto.js';
import * as rules from '../src/modules/customerShifts/customerShifts.rules.js';
import type { Decision, ShiftRow, ShiftStatus, Who } from '../src/modules/customerShifts/customerShifts.rules.js';
import { clock, dayClock } from '../src/utils/businessTime.js';
import { hms, secondsBetween, shiftAmount, wholeSecond, withTax } from '../src/utils/shiftMoney.js';
import { hasSqlState } from '../src/utils/sqlState.js';

const NOW = new Date('2026-10-19T21:00:00.400Z');
const t = (clockTime: string) => new Date(`2026-10-19T${clockTime}Z`);
const hours = (n: number) => n * 3_600_000;

const SARA: Who = { userId: 'op1', name: 'Sara', role: 'operator' };
const OMAR: Who = { userId: 'op2', name: 'Omar', role: 'operator' };
const ALI: Who = { userId: 'dr1', name: 'Ali', role: 'driver' };

const STATUSES: ShiftStatus[] = [
  'ASKED', 'WAITING', 'READY', 'RUNNING', 'ENDED', 'DECLINED', 'REFUSED', 'CANCELLED', 'EXPIRED',
];

/** A shift in this status as it would be at 21:00: allowed at 12:00, worked 13:00 to 20:00. */
function shift(status: ShiftStatus, over: Partial<ShiftRow> = {}): ShiftRow {
  const allowed = ['READY', 'RUNNING', 'ENDED', 'EXPIRED'].includes(status);
  const started = status === 'RUNNING' || status === 'ENDED';
  const ended = status === 'ENDED';
  const over_ = ['DECLINED', 'REFUSED', 'CANCELLED', 'EXPIRED'].includes(status);
  return {
    id: 's1', clientId: 'c1', driverId: 'd1', origin: 'DRIVER', status,
    plannedStartAt: null, note: null,
    requestedAt: t('11:59:00'), requestedByUserId: 'dr1', requestedByName: 'Ali',
    approvedAt: allowed ? t('12:00:00') : null,
    approvedByUserId: allowed ? 'op1' : null,
    approvedByName: allowed ? 'Sara' : null,
    readyAt: allowed ? t('12:00:00') : null,
    expiresAt: status === 'EXPIRED' ? t('20:30:00') : new Date('2026-10-20T00:00:00Z'),
    startedAt: started ? t('13:00:00') : null,
    startTappedAt: started ? t('13:00:00') : null,
    startedBy: started ? 'DRIVER' : null,
    startedByName: started ? 'Ali' : null,
    startLat: null, startLng: null, startAccuracyM: null, startFixAt: null,
    endedAt: ended ? t('20:00:00') : null,
    endTappedAt: ended ? t('20:00:00') : null,
    endedBy: ended ? 'DRIVER' : null,
    endedByName: ended ? 'Ali' : null,
    endLat: null, endLng: null, endAccuracyM: null, endFixAt: null,
    breakSeconds: 0,
    correctedAt: null, correctedByName: null, correctReason: null,
    closedAt: over_ ? t('20:30:00') : null,
    closedBy: over_ && status !== 'EXPIRED' ? 'DISPATCH' : null,
    closedByName: over_ && status !== 'EXPIRED' ? 'Sara' : null,
    closeReason: null,
    issueAt: null, issueFrom: null, issueText: null,
    issueResolvedAt: null, issueResolvedByName: null, issueResolution: null,
    remindedAt: null, onInvoice: false, version: 1,
    clientName: 'Dynacare', driverName: 'Ali', driverMobile: null, driverActive: true,
    driverOnShift: true, driverUserId: 'dr1',
    ...over,
  };
}

const tap = (occurredAt: Date | null, point: rules.Point | null = null, now = NOW) => ({ occurredAt, point, now });
const POINT: rules.Point = { lat: 43.65107, lng: -79.347015, accuracyM: 8, recordedAt: t('13:00:00') };

/** What a move answers: its outcome, or the code it refuses with. */
function answer(run: () => Decision): string {
  try {
    return run().outcome;
  } catch (err) {
    return (err as { code: string }).code;
  }
}

function written(d: Decision) {
  if (d.outcome === 'alreadyDone') throw new Error('nothing was written');
  return d;
}

/** The refusal, as a person reads it. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('it was allowed');
}

describe('which move fits which status', () => {
  const TABLE: Array<[string, (s: ShiftRow) => Decision, string[]]> = [
    //                                                           ASKED WAITING READY RUNNING ENDED DECLINED REFUSED CANCELLED EXPIRED
    ['accept', (s) => rules.accept(s, NOW), ['done', 'X', 'again', 'again', 'X', 'X', 'X', 'X', 'X']],
    ['decline', (s) => rules.decline(s, ALI, NOW, null), ['done', 'X', 'X', 'X', 'X', 'again', 'X', 'X', 'X']],
    ['withdraw', (s) => rules.withdraw(s, ALI, NOW, null), ['X', 'done', 'done', 'X', 'X', 'X', 'X', 'again', 'X']],
    ['approve', (s) => rules.approve(s, OMAR, NOW), ['X', 'done', 'X', 'X', 'X', 'X', 'X', 'X', 'X']],
    ['refuse', (s) => rules.refuse(s, OMAR, NOW, 'No work'), ['X', 'done', 'X', 'X', 'X', 'X', 'X', 'X', 'X']],
    ['cancel', (s) => rules.cancel(s, OMAR, NOW, 'Mistake'), ['done', 'done', 'done', 'done', 'done', 'X', 'X', 'X', 'X']],
    ['remind', (s) => rules.remind(s, NOW), ['done', 'X', 'done', 'X', 'X', 'X', 'X', 'X', 'X']],
    [
      'start by hand',
      (s) => rules.startByHand(s, OMAR, { at: NOW, now: NOW, reason: 'Phone', point: null }),
      ['done', 'done', 'done', 'X', 'X', 'X', 'X', 'X', 'X'],
    ],
    [
      'end by hand',
      (s) => rules.endByHand(s, OMAR, { at: NOW, now: NOW, reason: 'Phone', point: null }),
      ['X', 'X', 'X', 'done', 'X', 'X', 'X', 'X', 'X'],
    ],
    [
      'correct',
      (s) => rules.correct(s, OMAR, { startedAt: t('13:00:01'), reason: 'Gate log', now: NOW }),
      ['X', 'X', 'X', 'done', 'done', 'X', 'X', 'X', 'X'],
    ],
    ['reopen', (s) => rules.reopen(s, NOW, 'Too early'), ['X', 'X', 'X', 'X', 'done', 'X', 'X', 'X', 'X']],
  ];
  const WORD: Record<string, string> = { done: 'done', again: 'alreadyDone', X: 'SHIFT_CHANGED' };

  it.each(TABLE)('%s', (_name, move, expected) => {
    expect(STATUSES.map((status) => answer(() => move(shift(status))))).toEqual(expected.map((e) => WORD[e]));
  });

  it('a request whose time ran out is refused even before it is marked EXPIRED', () => {
    for (const status of ['ASKED', 'WAITING', 'READY'] as const) {
      const late = shift(status, { expiresAt: new Date(NOW.getTime() - 1) });
      expect(rules.isExpired(late, NOW)).toBe(true);
      const move = status === 'ASKED' ? () => rules.accept(late, NOW) : () => rules.cancel(late, SARA, NOW, null);
      expect(refusal(move)).toContain('This shift expired');
    }
    // Exactly at the limit it still counts, and a running shift never expires.
    expect(rules.isExpired(shift('READY', { expiresAt: NOW }), NOW)).toBe(false);
    expect(rules.isExpired(shift('RUNNING', { expiresAt: t('01:00:00') }), NOW)).toBe(false);
  });

  it('a permission lasts 12 hours from the agreed time, or from the yes when that is later', () => {
    expect(rules.expiryOf(t('09:00:00'), null)).toEqual(t('21:00:00'));
    expect(rules.expiryOf(t('09:00:00'), t('11:00:00'))).toEqual(t('23:00:00'));
    expect(rules.expiryOf(t('09:00:00'), t('07:00:00'))).toEqual(t('21:00:00'));
  });

  it('approving twice is nothing new for the same operator and a refusal for another', () => {
    expect(answer(() => rules.approve(shift('READY'), SARA, NOW))).toBe('alreadyDone');
    expect(refusal(() => rules.approve(shift('READY'), OMAR, NOW))).toMatch(
      /^This shift was already approved by Sara at Oct 19, /,
    );
  });

  it('a deactivated driver gets nothing new, and can still end', () => {
    const gone = { driverActive: false };
    const by = { at: NOW, now: NOW, reason: 'Phone', point: null };
    expect(answer(() => rules.accept(shift('ASKED', gone), NOW))).toBe('DRIVER_INACTIVE');
    expect(answer(() => rules.approve(shift('WAITING', gone), SARA, NOW))).toBe('DRIVER_INACTIVE');
    expect(answer(() => rules.startByDriver(shift('READY', gone), ALI, tap(null)))).toBe('DRIVER_INACTIVE');
    expect(answer(() => rules.startByHand(shift('READY', gone), SARA, by))).toBe('DRIVER_INACTIVE');
    expect(answer(() => rules.endByDriver(shift('RUNNING', gone), ALI, tap(null)))).toBe('done');
    expect(answer(() => rules.endByHand(shift('RUNNING', gone), SARA, by))).toBe('done');
  });

  it('a shift on an invoice is left alone', () => {
    const billed = shift('ENDED', { onInvoice: true });
    expect(answer(() => rules.cancel(billed, SARA, NOW, 'Mistake'))).toBe('SHIFT_ON_INVOICE');
    expect(answer(() => rules.reopen(billed, NOW, 'Too early'))).toBe('SHIFT_ON_INVOICE');
    expect(answer(() => rules.correct(billed, SARA, { breakSeconds: 60, reason: 'Lunch', now: NOW }))).toBe(
      'SHIFT_ON_INVOICE',
    );
  });

  it('cancelling a shift that was worked needs a reason and keeps the times it had', () => {
    expect(refusal(() => rules.cancel(shift('ENDED'), SARA, NOW, null))).toContain('Say why');
    expect(answer(() => rules.cancel(shift('READY'), SARA, NOW, null))).toBe('done');
    expect(written(rules.cancel(shift('ENDED'), SARA, NOW, 'Mistake')).event.before).toEqual({
      startedAt: '2026-10-19T13:00:00.000Z',
      endedAt: '2026-10-19T20:00:00.000Z',
      breakSeconds: 0,
    });
  });

  it('reminds at most once a minute', () => {
    const before = (ms: number) => shift('ASKED', { remindedAt: new Date(NOW.getTime() - ms) });
    expect(answer(() => rules.remind(before(59_999), NOW))).toBe('JUST_REMINDED');
    expect(answer(() => rules.remind(before(60_000), NOW))).toBe('done');
  });
});

describe('Start on the phone', () => {
  it('counts from the tap, to the whole second', () => {
    const d = written(rules.startByDriver(shift('READY'), ALI, tap(t('13:00:05.987'), POINT)));
    expect(d.outcome).toBe('done');
    expect(d.patch).toMatchObject({
      status: 'RUNNING', startedAt: t('13:00:05'), startTappedAt: t('13:00:05'),
      startedBy: 'DRIVER', startedByName: 'Ali', startLat: POINT.lat, startLng: POINT.lng,
    });
  });

  it('needs the yes first', () => {
    expect(answer(() => rules.startByDriver(shift('ASKED'), ALI, tap(null)))).toBe('NOT_APPROVED');
    expect(answer(() => rules.startByDriver(shift('WAITING'), ALI, tap(t('13:00:00'))))).toBe('NOT_APPROVED');
    for (const never of ['DECLINED', 'REFUSED', 'CANCELLED'] as const) {
      expect(answer(() => rules.startByDriver(shift(never), ALI, tap(t('13:00:00'))))).toBe('SHIFT_CHANGED');
    }
  });

  it('a phone clock that runs behind or ahead cannot start before the yes or in the future', () => {
    expect(written(rules.startByDriver(shift('READY'), ALI, tap(t('11:50:00')))).patch.startedAt).toEqual(t('12:00:00'));
    expect(written(rules.startByDriver(shift('READY'), ALI, tap(t('23:00:00')))).patch.startedAt).toEqual(t('21:00:00'));
  });

  it('the same tap again, or a second one, changes nothing', () => {
    expect(answer(() => rules.startByDriver(shift('RUNNING'), ALI, tap(t('13:00:00'))))).toBe('alreadyDone');
    expect(answer(() => rules.startByDriver(shift('RUNNING'), ALI, tap(t('13:00:09'))))).toBe('alreadyDone');
    expect(answer(() => rules.startByDriver(shift('ENDED'), ALI, tap(t('13:00:00'))))).toBe('alreadyDone');
  });

  it('made in time but sent after the permission ran out, it still counts', () => {
    const d = written(rules.startByDriver(shift('EXPIRED'), ALI, tap(t('20:30:00'))));
    expect(d).toMatchObject({ outcome: 'done', patch: { status: 'RUNNING', startedAt: t('20:30:00'), closedAt: null } });
  });

  it('made too late it is kept and looked at, and pressed now it is refused', () => {
    const kept = written(rules.startByDriver(shift('EXPIRED'), ALI, tap(t('20:30:01'))));
    expect(kept.outcome).toBe('keptAsHistory');
    expect(kept.patch).toMatchObject({ startTappedAt: t('20:30:01'), issueFrom: 'SYSTEM' });
    expect(kept.patch.status).toBeUndefined();
    expect(answer(() => rules.startByDriver(shift('EXPIRED'), ALI, tap(null)))).toBe('SHIFT_CHANGED');
  });

  it('on a shift cancelled meanwhile it is kept, and looked at', () => {
    const gone = shift('CANCELLED', { readyAt: t('12:00:00') });
    const kept = written(rules.startByDriver(gone, ALI, tap(t('13:00:00'))));
    expect(kept.outcome).toBe('keptAsHistory');
    expect(kept.patch.issueText).toContain('could not be used any more');
  });

  it('after an operator typed the start: history, and a question only from 60 seconds apart', () => {
    const typed = shift('RUNNING', { startTappedAt: null, startedBy: 'DISPATCH', startedByName: 'Sara' });
    const near = written(rules.startByDriver(typed, ALI, tap(t('13:00:59'), POINT)));
    expect(near.outcome).toBe('keptAsHistory');
    expect(near.patch).toEqual({
      startTappedAt: t('13:00:59'),
      startLat: POINT.lat, startLng: POINT.lng, startAccuracyM: 8, startFixAt: POINT.recordedAt,
    });
    expect(near.event).toEqual({ kind: 'LATE_TAP', after: { which: 'Start', tappedAt: '2026-10-19T13:00:59.000Z' } });

    for (const off of ['13:01:00', '12:59:00']) {
      const far = written(rules.startByDriver(typed, ALI, tap(t(off))));
      expect(far.patch).toMatchObject({ startTappedAt: t(off), issueFrom: 'SYSTEM', issueAt: NOW });
      expect(far.patch.startedAt).toBeUndefined();
      expect(far.patch.issueText).toBe(
        `The phone says Start was pressed at ${dayClock(t(off))}. The time used is ${dayClock(t('13:00:00'))}.`,
      );
    }
  });

  it('a place an operator already recorded is not replaced by a late tap', () => {
    const typed = shift('RUNNING', { startTappedAt: null, startLat: 1, startLng: 2 });
    expect(written(rules.startByDriver(typed, ALI, tap(t('13:00:00'), POINT))).patch.startLat).toBeUndefined();
  });

  it('a start whose time was taken is kept once, and a new tap may still start', () => {
    const kept = written(rules.keepStart(shift('READY'), ALI, tap(t('13:00:00'))));
    expect(kept).toMatchObject({ outcome: 'keptAsHistory', patch: { startTappedAt: t('13:00:00'), issueFrom: 'SYSTEM' } });
    const after = shift('READY', kept.patch);
    expect(answer(() => rules.keepStart(after, ALI, tap(t('13:00:00'))))).toBe('alreadyDone');
    expect(answer(() => rules.startByDriver(after, ALI, tap(t('13:00:00'))))).toBe('alreadyDone');
    expect(answer(() => rules.startByDriver(after, ALI, tap(t('20:00:00'))))).toBe('done');
  });
});

describe('End on the phone', () => {
  it('counts from the tap, to the whole second, and keeps the place', () => {
    const d = written(rules.endByDriver(shift('RUNNING'), ALI, tap(t('20:59:59.999'), POINT)));
    expect(d.patch).toMatchObject({
      status: 'ENDED', endedAt: t('20:59:59'), endTappedAt: t('20:59:59'), endedBy: 'DRIVER',
      endedByName: 'Ali', endLat: POINT.lat, endLng: POINT.lng,
    });
  });

  it('before anything was started it is refused', () => {
    for (const status of ['ASKED', 'WAITING', 'READY'] as const) {
      expect(answer(() => rules.endByDriver(shift(status), ALI, tap(t('20:00:00'))))).toBe('NOT_STARTED');
    }
  });

  it('earlier than the start, which only a typed start can cause, it ends at the start and is looked at', () => {
    const d = written(rules.endByDriver(shift('RUNNING'), ALI, tap(t('12:30:00'))));
    expect(d.patch).toMatchObject({
      status: 'ENDED', endedAt: t('13:00:00'), endTappedAt: t('12:30:00'), issueFrom: 'SYSTEM',
      issueText: `The phone says End was pressed at ${dayClock(t('12:30:00'))}. The time used is ${dayClock(t('13:00:00'))}.`,
    });
    // A few seconds are only two clocks that differ.
    const near = written(rules.endByDriver(shift('RUNNING'), ALI, tap(t('12:59:30'))));
    expect(near.patch.endedAt).toEqual(t('13:00:00'));
    expect(near.patch.issueAt).toBeUndefined();
  });

  it('in the future, from a clock that runs ahead, it ends now', () => {
    const d = written(rules.endByDriver(shift('RUNNING'), ALI, tap(t('23:00:00'))));
    expect(d.patch).toMatchObject({ endedAt: t('21:00:00'), endTappedAt: t('21:00:00') });
  });

  it('a break typed while it ran can never be longer than the shift', () => {
    const d = written(rules.endByDriver(shift('RUNNING', { breakSeconds: 3600 }), ALI, tap(t('13:10:00'))));
    expect(d.patch.breakSeconds).toBe(600);
  });

  it('the same tap again, or a second one, changes nothing', () => {
    expect(answer(() => rules.endByDriver(shift('ENDED'), ALI, tap(t('20:00:00'))))).toBe('alreadyDone');
    expect(answer(() => rules.endByDriver(shift('ENDED'), ALI, tap(t('20:00:04'))))).toBe('alreadyDone');
  });

  it('after an operator typed the end: history, and a question only from 60 seconds apart', () => {
    const typed = shift('ENDED', { endTappedAt: null, endedBy: 'DISPATCH', endedByName: 'Sara' });
    const near = written(rules.endByDriver(typed, ALI, tap(t('20:00:59'))));
    expect(near).toMatchObject({ outcome: 'keptAsHistory', patch: { endTappedAt: t('20:00:59') } });
    expect(near.patch.issueAt).toBeUndefined();
    const far = written(rules.endByDriver(typed, ALI, tap(t('20:01:00'))));
    expect(far.patch).toMatchObject({ endTappedAt: t('20:01:00'), issueFrom: 'SYSTEM' });
    expect(far.patch.endedAt).toBeUndefined();
  });

  it('after a reopening: the old End again is nothing, a new one ends it', () => {
    const reopened = shift('RUNNING', { endTappedAt: t('20:00:00') });
    expect(answer(() => rules.endByDriver(reopened, ALI, tap(t('20:00:00.700'))))).toBe('alreadyDone');
    expect(written(rules.endByDriver(reopened, ALI, tap(t('20:45:10')))).patch.endedAt).toEqual(t('20:45:10'));
  });

  it('after a reopening that an operator ended by hand, the real End is not lost', () => {
    const s = shift('ENDED', { endedAt: t('20:30:00'), endTappedAt: t('16:00:00'), endedBy: 'DISPATCH', endedByName: 'Sara' });
    const d = written(rules.endByDriver(s, ALI, tap(t('20:45:00'))));
    expect(d).toMatchObject({ outcome: 'keptAsHistory', patch: { endTappedAt: t('20:45:00'), issueFrom: 'SYSTEM' } });
    // And the one from before the reopening still is not news.
    expect(answer(() => rules.endByDriver(s, ALI, tap(t('16:00:00'))))).toBe('alreadyDone');
  });
});

describe('problems', () => {
  it('a second problem is added to the one that is still open', () => {
    const open = shift('ENDED', { issueAt: NOW, issueFrom: 'DRIVER', issueText: 'I worked until 9' });
    expect(written(rules.report(open, NOW, 'And had no break')).patch.issueText).toBe('I worked until 9\nAnd had no break');
    const settled = { ...open, issueResolvedAt: NOW, issueResolution: 'Fixed' };
    expect(written(rules.report(settled, NOW, 'Still wrong')).patch).toMatchObject({
      issueText: 'Still wrong', issueResolvedAt: null, issueResolution: null,
    });
  });

  it("the driver's own open problem stays his when a late tap adds to it", () => {
    const open = shift('ENDED', {
      endTappedAt: null, endedBy: 'DISPATCH', issueAt: NOW, issueFrom: 'DRIVER', issueText: 'Wrong end',
    });
    const d = written(rules.endByDriver(open, ALI, tap(t('20:45:00'))));
    expect(d.patch.issueFrom).toBe('DRIVER');
    expect(d.patch.issueText).toMatch(/^Wrong end\nThe phone says End was pressed/);
  });

  it('resolving twice is nothing new', () => {
    expect(answer(() => rules.resolveIssue(shift('ENDED'), SARA, NOW, null))).toBe('alreadyDone');
    const open = shift('ENDED', { issueAt: NOW, issueFrom: 'DRIVER', issueText: 'x' });
    expect(written(rules.resolveIssue(open, SARA, NOW, 'Fixed')).patch).toEqual({
      issueResolvedAt: NOW, issueResolvedByName: 'Sara', issueResolution: 'Fixed',
    });
  });

  it('what the system found is not shown to the driver as his own words', () => {
    const s = shift('ENDED', { issueAt: NOW, issueFrom: 'SYSTEM', issueText: 'The phone says' });
    expect(toDriverShiftDto(s).issue).toEqual({ text: null, resolved: false, answer: null });
  });
});

describe('typed times', () => {
  it('may be a minute ahead, for a fast clock, and no more', () => {
    const ahead = (ms: number) => new Date(NOW.getTime() + ms);
    expect(rules.typedTime(ahead(60_000), NOW, 'start')).toEqual(t('21:00:00'));
    expect(refusal(() => rules.typedTime(ahead(60_001), NOW, 'end'))).toBe('The end cannot be in the future');
  });

  it('must hold together', () => {
    const [from, to] = [t('13:00:00'), t('14:00:00')];
    expect(refusal(() => rules.checkTimes(to, from, 0))).toBe('The end cannot be before the start');
    expect(refusal(() => rules.checkTimes(from, to, 3601))).toBe('The break cannot be longer than the shift');
    expect(() => rules.checkTimes(from, to, 3600)).not.toThrow();
    expect(() => rules.checkTimes(from, from, 0)).not.toThrow();
  });

  it('a correction keeps what was and what is, and never what the phone said', () => {
    const d = written(
      rules.correct(shift('ENDED'), SARA, { startedAt: t('13:05:07.800'), breakSeconds: 1800, reason: 'Gate log', now: NOW }),
    );
    expect(d.patch).toEqual({
      startedAt: t('13:05:07'), endedAt: t('20:00:00'), breakSeconds: 1800,
      correctedAt: NOW, correctedByName: 'Sara', correctReason: 'Gate log',
    });
    expect(d.event).toMatchObject({
      kind: 'CORRECTED', reason: 'Gate log',
      before: { startedAt: '2026-10-19T13:00:00.000Z', breakSeconds: 0 },
      after: { startedAt: '2026-10-19T13:05:07.000Z', breakSeconds: 1800 },
    });
  });

  it('a correction that changes nothing, or sets the end of a running shift, is refused', () => {
    const correct = (s: ShiftRow, input: object) => () => rules.correct(s, SARA, { ...input, reason: 'Gate log', now: NOW });
    expect(refusal(correct(shift('ENDED'), { startedAt: t('13:00:00') }))).toBe('Nothing was changed');
    expect(refusal(correct(shift('RUNNING'), { endedAt: t('20:00:00') }))).toContain('still running');
  });

  it('reopening takes the end away but not what the phone said', () => {
    const d = written(rules.reopen(shift('ENDED', { endLat: 1, endLng: 2 }), NOW, 'Too early'));
    expect(d.patch).toMatchObject({ status: 'RUNNING', endedAt: null, endedBy: null, endLat: null, endLng: null });
    expect(d.patch).not.toHaveProperty('endTappedAt');
  });
});

describe('where the driver was', () => {
  const live = { ...POINT, recordedAt: t('20:58:00') };
  const near = (over: Partial<Parameters<typeof rules.pointAt>[0]>) =>
    rules.pointAt({ at: t('21:00:00'), now: NOW, fix: null, live, liveSeconds: 120, ...over });

  it('is what the phone sent with the tap, whatever the live position says', () => {
    expect(near({ fix: { lat: 1, lng: 2, accuracyM: null, recordedAt: t('20:00:00') } })).toMatchObject({ lat: 1, lng: 2 });
  });

  it('is the live position only within the two minutes around that moment', () => {
    expect(near({})).toEqual(live);
    expect(near({ at: t('21:00:01') })).toBeNull();
    expect(near({ at: t('20:56:00') })).toEqual(live);
    expect(near({ at: t('20:55:59') })).toBeNull();
    expect(near({ live: null })).toBeNull();
  });

  it('a fix from a clock that runs ahead is dated now', () => {
    const fix = { lat: 1, lng: 2, accuracyM: 5, recordedAt: new Date(NOW.getTime() + hours(1)) };
    expect(near({ fix })?.recordedAt).toEqual(NOW);
  });
});

describe('what an operator never sees', () => {
  const event = {
    id: 'e1', at: NOW, kind: 'BILL_CHANGED', actorName: 'Admin', actorRole: 'admin', reason: 'Agreed at $42',
    before: { invoice: 'INV-1', billedSeconds: 60, hourlyRate: 45, amount: 0.75 },
    after: { invoice: 'INV-1', billedSeconds: 60, hourlyRate: 42, amount: 0.7 },
  };

  it('money in the history of a shift, nor the reason it changed', () => {
    const seen = toEventDto(event, false);
    expect(seen).toMatchObject({ before: { invoice: 'INV-1', billedSeconds: 60 }, reason: null });
    expect(JSON.stringify(seen)).not.toMatch(/hourlyRate|amount|42|45|0\.7/);
    expect(toEventDto(event, true)).toMatchObject({ reason: event.reason, before: event.before, after: event.after });
  });

  it('but every other reason is there', () => {
    expect(toEventDto({ ...event, kind: 'CORRECTED', reason: 'Gate log' }, false).reason).toBe('Gate log');
  });
});

describe('time and money', () => {
  it('prices exact seconds', () => {
    expect(shiftAmount(29_280, 45)).toBe(366);
    expect(withTax(366, 13)).toEqual({ taxAmount: 47.58, grandTotal: 413.58 });
    expect(shiftAmount(1, 45)).toBe(0.01); // 1.25 cents
    expect(shiftAmount(1, 17.99)).toBe(0); // 0.4997 of a cent
    expect(shiftAmount(1, 18)).toBe(0.01); // exactly half a cent goes up
    expect(shiftAmount(29_285, 45)).toBe(366.06); // 8:08:05
    expect(shiftAmount(0, 45)).toBe(0);
    expect(shiftAmount(3600, null)).toBe(0);
    expect(withTax(366, 0)).toEqual({ taxAmount: 0, grandTotal: 366 });
  });

  it('never differs from whole-number arithmetic by a cent', () => {
    // A fixed sequence, so a failure can be repeated.
    let seed = 20_261_019;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const half = (n: bigint, d: bigint) => (2n * n + d) / (2n * d);
    for (let i = 0; i < 50_000; i++) {
      const seconds = next(14 * 24 * 3600);
      const rate = next(1_000_000);
      const tax = next(10_001);
      const net = half(BigInt(seconds) * BigInt(rate), 3600n);
      const taxCents = half(net * BigInt(tax), 10_000n);
      const amount = shiftAmount(seconds, rate / 100);
      const exact = { amount: Number(net) / 100, taxAmount: Number(taxCents) / 100, grandTotal: Number(net + taxCents) / 100 };
      const got = { amount, ...withTax(amount, tax / 100) };
      if (got.amount !== exact.amount || got.taxAmount !== exact.taxAmount || got.grandTotal !== exact.grandTotal) {
        expect({ seconds, rate, tax, ...got }).toEqual({ seconds, rate, tax, ...exact });
      }
    }
  });

  it('writes hours as h:mm:ss, never as days', () => {
    expect([0, 59, 60, 29_285, 86_400, 360_001].map(hms)).toEqual([
      '0:00:00', '0:00:59', '0:01:00', '8:08:05', '24:00:00', '100:00:01',
    ]);
  });

  it('counts whole seconds, over midnight and when the clocks change', () => {
    expect(wholeSecond(t('13:00:05.999'))).toEqual(t('13:00:05'));
    // 10:00:00 PM to 6:00:00 AM in Toronto: 9 hours in November, 7 in March.
    expect(secondsBetween(new Date('2026-11-01T02:00:00Z'), new Date('2026-11-01T11:00:00Z'))).toBe(9 * 3600);
    expect(secondsBetween(new Date('2026-03-08T03:00:00Z'), new Date('2026-03-08T10:00:00Z'))).toBe(7 * 3600);
  });

  it('prints the exact time the way people read it', () => {
    expect(clock(new Date('2026-10-19T13:02:13Z'))).toBe('9:02:13 AM');
    expect(clock(new Date('2026-10-19T16:00:00Z'))).toBe('12:00:00 PM');
    expect(clock(new Date('2026-10-20T04:00:09Z'))).toBe('12:00:09 AM');
    expect(dayClock(new Date('2026-10-20T03:59:59Z'))).toBe('Oct 19, 11:59:59 PM');
  });
});

describe('hasSqlState', () => {
  const adapter = (originalCode: string) => Object.assign(new Error('db'), { cause: { originalCode } });
  const known = (code: string, meta?: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: 'test', meta });

  it('finds the code wherever the driver put it', () => {
    expect(hasSqlState(adapter('23P01'), '23P01')).toBe(true);
    expect(hasSqlState(known('P2010', { driverAdapterError: adapter('23505') }), '23505')).toBe(true);
    expect(hasSqlState(known('P2002'), '23505')).toBe(true);
  });

  it('takes nothing else for it', () => {
    expect(hasSqlState(adapter('23505'), '23P01')).toBe(false);
    expect(hasSqlState(known('P2002'), '23P01')).toBe(false);
    expect(hasSqlState(known('P2010', { driverAdapterError: adapter('40P01') }), '23505')).toBe(false);
    expect(hasSqlState(null, '23505')).toBe(false);
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(hasSqlState(loop, '23505')).toBe(false);
  });
});
