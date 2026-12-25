import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/push.js', () => ({ sendPush: vi.fn(async () => {}) }));
vi.mock('../src/modules/routes/routes.repository.js', () => ({ findDriverPushToken: vi.fn() }));

import { sendPush } from '../src/utils/push.js';
import { findDriverPushToken } from '../src/modules/routes/routes.repository.js';
import { notifyDriverRoute, type RoutePush } from '../src/modules/routes/routes.notify.js';

/** The one message a push becomes. */
async function told(push: RoutePush) {
  notifyDriverRoute('ali', push);
  await vi.waitFor(() => expect(sendPush).toHaveBeenCalled());
  expect(sendPush).toHaveBeenCalledTimes(1);
  const [messages, channel] = vi.mocked(sendPush).mock.calls[0]!;
  expect(messages).toHaveLength(1);
  expect(channel).toBe('jobs');
  return messages[0]!;
}

beforeEach(() => {
  vi.mocked(sendPush).mockClear();
  vi.mocked(findDriverPushToken).mockResolvedValue('ExponentPushToken[x]');
});

describe('what a driver is told about a route', () => {
  it('names the number, the stops and the pickup on the first send', async () => {
    const m = await told({
      kind: 'route-assigned',
      routeId: 'r2',
      routeNo: 2,
      stops: 14,
      startLabel: ' 6660 Kennedy Rd ',
    });
    expect(m).toMatchObject({ title: 'Route 2: 14 stops', body: 'Pickup at 6660 Kennedy Rd' });
    expect(m.data).toEqual({ kind: 'route-assigned', routeId: 'r2' });
  });

  it.each([null, undefined, '  '])('has something to say without a pickup name (%j)', async (startLabel) => {
    const m = await told({ kind: 'route-assigned', routeId: 'r1', routeNo: 1, stops: 1, startLabel });
    expect(m).toMatchObject({ title: 'Route 1: 1 stop', body: 'Open the app to see your stops in order' });
  });

  it('says which route was sent again', async () => {
    const m = await told({ kind: 'route-updated', routeId: 'r1', routeNo: 1, stops: 25 });
    expect(m).toMatchObject({ title: 'Route 1 updated', body: '25 stops. Open the app for the new order.' });
    expect(m.data).toEqual({ kind: 'route-updated', routeId: 'r1' });
  });

  it('says how many stops left a route', async () => {
    const m = await told({ kind: 'route-updated', left: [{ routeId: 'r1', routeNo: 1, removed: 1 }] });
    expect(m).toMatchObject({ title: 'Route 1 updated', body: '1 stop removed' });
  });

  it('names several routes in one message, lowest number first', async () => {
    const m = await told({
      kind: 'route-updated',
      left: [
        { routeId: 'r3', routeNo: 3, removed: 1 },
        { routeId: 'r1', routeNo: 1, removed: 2 },
        { routeId: 'r2', routeNo: 2, removed: 1 },
      ],
    });
    expect(m).toMatchObject({ title: 'Routes 1, 2 and 3 updated', body: '4 stops removed' });
    expect(m.data).toEqual({ kind: 'route-updated', routeId: 'r1' });
  });

  it('counts jobs he had begun that went with them', async () => {
    const left = [{ routeId: 'r1', routeNo: 1, removed: 2 }];
    expect((await told({ kind: 'route-updated', left, jobs: 1 })).body).toBe('2 stops and 1 more job removed');
    vi.mocked(sendPush).mockClear();
    expect((await told({ kind: 'route-updated', left, jobs: 3 })).body).toBe('2 stops and 3 more jobs removed');
  });

  it('names a number once when yesterday left one behind', async () => {
    const m = await told({
      kind: 'route-updated',
      left: [
        { routeId: 'old', routeNo: 1, removed: 1 },
        { routeId: 'new', routeNo: 1, removed: 1 },
      ],
    });
    expect(m).toMatchObject({ title: 'Route 1 updated', body: '2 stops removed' });
  });

  // Plan, cases 14 and 15.
  it.each([
    [21, 4, false, '21 jobs removed, 4 parcels still with you'],
    [1, 1, false, '1 job removed, 1 parcel still with you'],
    [21, 0, false, '21 jobs removed'],
    [0, 4, false, '4 parcels still with you'],
    [21, 4, true, '21 jobs removed. Return 4 parcels to dispatch.'],
    [0, 1, true, 'Return 1 parcel to dispatch.'],
    [21, 0, true, '21 jobs removed'],
    [0, 0, false, 'Open the app to see your jobs'],
  ])('cancel: %i removed, %i on the van, orders cancelled %s', async (removed, onVan, ordersCancelled, body) => {
    const m = await told({ kind: 'route-cancelled', routeId: 'r2', routeNo: 2, removed, onVan, ordersCancelled });
    expect(m).toMatchObject({ title: 'Route 2 cancelled', body });
    expect(m.data).toEqual({ kind: 'route-cancelled', routeId: 'r2' });
  });

  it('calls a route from before numbers Route 1', async () => {
    const m = await told({ kind: 'route-updated', routeId: 'r', routeNo: null, stops: 2 });
    expect(m.title).toBe('Route 1 updated');
  });
});

describe('when nothing is sent', () => {
  const settle = () => new Promise((r) => setTimeout(r, 10));

  it('says nothing without a phone', async () => {
    vi.mocked(findDriverPushToken).mockResolvedValue(null);
    notifyDriverRoute('ali', { kind: 'route-updated', routeId: 'r1', routeNo: 1, stops: 2 });
    await settle();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('says nothing when no route lost a stop', async () => {
    notifyDriverRoute('ali', { kind: 'route-updated', left: [] });
    await settle();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(findDriverPushToken).mockRejectedValue(new Error('db down'));
    expect(() =>
      notifyDriverRoute('ali', { kind: 'route-updated', routeId: 'r1', routeNo: 1, stops: 2 }),
    ).not.toThrow();
    await settle();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
