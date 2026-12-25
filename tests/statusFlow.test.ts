import { describe, it, expect } from 'vitest';
import { ConsignmentStatus } from '@prisma/client';
import {
  CLOSED_OFF_STATUSES,
  MANUAL_STATUS_TARGETS,
  OPEN_STATUSES,
  TERMINAL_STATUSES,
  canTransition,
  gateFor,
  isBeforeStart,
  isClosedOff,
  isOpen,
  isQuoteOpen,
  stepOf,
} from '../src/constants/statusFlow.js';
import { MAP_TABS, MAP_TAB_STATUSES, tabOfStatus } from '../src/constants/mapTabs.js';

describe('status flow', () => {
  it('walks the happy path with the right gate at each step', () => {
    expect(canTransition('UNASSIGNED', 'ASSIGNED', 'ASSIGNMENT')).toBe(true);
    expect(canTransition('ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'MANUAL')).toBe(true);
    expect(canTransition('EN_ROUTE_TO_PICKUP', 'AT_PICKUP', 'MANUAL')).toBe(true);
    expect(canTransition('AT_PICKUP', 'PICKED_UP', 'POD')).toBe(true);
    expect(canTransition('PICKED_UP', 'EN_ROUTE_TO_DELIVERY', 'MANUAL')).toBe(true);
    expect(canTransition('EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY', 'MANUAL')).toBe(true);
    expect(canTransition('AT_DELIVERY', 'DELIVERED', 'POD')).toBe(true);
  });

  it('refuses the right edge through the wrong gate', () => {
    // The whole point: proof cannot be bypassed by a plain status change.
    expect(canTransition('AT_PICKUP', 'PICKED_UP', 'MANUAL')).toBe(false);
    expect(canTransition('AT_DELIVERY', 'DELIVERED', 'MANUAL')).toBe(false);
    expect(canTransition('UNASSIGNED', 'ASSIGNED', 'MANUAL')).toBe(false);
  });

  it('never lets a manual change reach a POD-gated or assignment-gated state', () => {
    const manualTargets = new Set<string>(MANUAL_STATUS_TARGETS);
    expect(manualTargets.has('PICKED_UP')).toBe(false);
    expect(manualTargets.has('DELIVERED')).toBe(false);
    expect(manualTargets.has('ASSIGNED')).toBe(false);
    expect(manualTargets.has('UNASSIGNED')).toBe(false);
  });

  it('allows unassigning only before the run starts', () => {
    expect(canTransition('ASSIGNED', 'UNASSIGNED', 'ASSIGNMENT')).toBe(true);
    expect(canTransition('EN_ROUTE_TO_PICKUP', 'UNASSIGNED', 'ASSIGNMENT')).toBe(false);
    expect(canTransition('PICKED_UP', 'UNASSIGNED', 'ASSIGNMENT')).toBe(false);
  });

  it('treats DELIVERED as terminal', () => {
    for (const to of Object.values(ConsignmentStatus)) {
      expect(gateFor('DELIVERED', to)).toBeUndefined();
    }
  });

  it('rejects skipping a step', () => {
    expect(gateFor('UNASSIGNED', 'AT_PICKUP')).toBeUndefined();
    expect(gateFor('ASSIGNED', 'PICKED_UP')).toBeUndefined();
    expect(gateFor('PICKED_UP', 'DELIVERED')).toBeUndefined();
  });

  // An order may be edited at any status now ("Edit at any status"); from the
  // start of the run the operator must say why. Quotes lock where they always did.
  it('asks for a reason, and locks quotes, from the moment the run starts', () => {
    for (const status of Object.values(ConsignmentStatus)) {
      const before = status === 'UNASSIGNED' || status === 'ASSIGNED';
      expect(isBeforeStart(status)).toBe(before);
      expect(isQuoteOpen(status)).toBe(before);
    }
  });

  it('sorts every status into open, delivered or closed off', () => {
    for (const status of Object.values(ConsignmentStatus)) {
      const kinds = [isOpen(status), status === 'DELIVERED', isClosedOff(status)];
      expect(kinds.filter(Boolean)).toHaveLength(1);
    }
    expect(OPEN_STATUSES).toHaveLength(7);
    expect(CLOSED_OFF_STATUSES).toEqual(['FAILED', 'CANCELLED']);
    expect([...TERMINAL_STATUSES].sort()).toEqual(['CANCELLED', 'DELIVERED', 'FAILED']);
  });

  it('gives no way in or out of a closed-off status on the ordinary path', () => {
    for (const closed of CLOSED_OFF_STATUSES) {
      expect(stepOf(closed)).toBe(-1);
      for (const other of Object.values(ConsignmentStatus)) {
        expect(gateFor(closed, other)).toBeUndefined();
        expect(gateFor(other, closed)).toBeUndefined();
      }
    }
  });

  it('puts every status in exactly one map tab', () => {
    const placed = MAP_TABS.flatMap((tab) => [...MAP_TAB_STATUSES[tab]]);
    expect([...placed].sort()).toEqual([...Object.values(ConsignmentStatus)].sort());
    expect(tabOfStatus('FAILED')).toBe('completed');
    expect(tabOfStatus('CANCELLED')).toBe('completed');
  });
});
