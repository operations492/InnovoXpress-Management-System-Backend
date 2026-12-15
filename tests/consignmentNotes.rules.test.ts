import { describe, it, expect } from 'vitest';
import {
  NOTE_BODY_MAX,
  CONTACT_NAME_MAX,
  REASON_MAX,
  createNoteSchema,
  listNotesQuerySchema,
  noteParamSchema,
  resolveNoteSchema,
  retractNoteSchema,
  withdrawNoteSchema,
} from '../src/schemas/consignmentNote.schema.js';
import {
  NOTES_LIST_LIMIT,
  RETRACT_WINDOW_MS,
  canFlags,
  isOpenAction,
  isRetracted,
  isStandingCancellation,
  matchesFilter,
  mayRetract,
  needsActionFor,
  summarise,
  toCancellationDto,
  toNoteDto,
  withinRetractWindow,
  type NoteRow,
} from '../src/modules/consignmentNotes/consignmentNotes.rules.js';

/*
 * Ops Log — the pure half. No database, no app, no env: the Zod schemas and the
 * rules module only. The HTTP behaviour lives in consignmentNotes.test.ts.
 */

const T0 = new Date('2026-12-15T15:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0.getTime() + ms);

const AUTHOR = { id: 'user-author', role: 'operator' };
const OTHER_OPERATOR = { id: 'user-other', role: 'operator' };
const ADMIN = { id: 'user-admin', role: 'admin' };

function row(overrides: Partial<NoteRow> = {}): NoteRow {
  return {
    id: 'note-1',
    consignmentId: 'order-1',
    kind: 'NOTE',
    body: 'Customer asked for a call before delivery',
    contactName: null,
    contactChannel: null,
    statusAtWrite: 'UNASSIGNED',
    driverIdAtWrite: null,
    driverNameAtWrite: null,
    needsAction: false,
    authorUserId: AUTHOR.id,
    authorName: 'Sara K',
    authorRole: 'operator',
    createdAt: T0,
    resolvedAt: null,
    resolvedByUserId: null,
    resolvedByName: null,
    resolution: null,
    withdrawnAt: null,
    withdrawnByUserId: null,
    withdrawnByName: null,
    withdrawReason: null,
    retractedAt: null,
    retractedByUserId: null,
    retractedByName: null,
    retractReason: null,
    ...overrides,
  };
}

const cancellation = (overrides: Partial<NoteRow> = {}) =>
  row({
    kind: 'CANCELLATION',
    body: 'Customer no longer needs the shipment',
    contactName: 'Ali Raza',
    contactChannel: 'PHONE',
    ...overrides,
  });

const retracted = {
  retractedAt: at(5 * MIN),
  retractedByUserId: ADMIN.id,
  retractedByName: 'Admin Person',
  retractReason: 'Wrong order',
};

const withdrawn = {
  withdrawnAt: at(10 * MIN),
  withdrawnByUserId: AUTHOR.id,
  withdrawnByName: 'Sara K',
  withdrawReason: 'Customer changed their mind',
};

const resolved = {
  resolvedAt: at(20 * MIN),
  resolvedByUserId: OTHER_OPERATOR.id,
  resolvedByName: 'Omar T',
  resolution: 'Called the driver',
};

const pathsOf = (r: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }) =>
  (r.error?.issues ?? []).map((i) => i.path.map(String).join('.'));

/* ================================================================== schemas */

describe('createNoteSchema', () => {
  it('defaults kind to NOTE and trims the body', () => {
    const r = createNoteSchema.safeParse({ body: '   Left a voicemail   ' });
    expect(r.success).toBe(true);
    expect(r.data).toEqual({ kind: 'NOTE', body: 'Left a voicemail' });
  });

  it('rejects an unknown key (strict)', () => {
    expect(createNoteSchema.safeParse({ body: 'hi', status: 'DELIVERED' }).success).toBe(false);
    expect(createNoteSchema.safeParse({ body: 'hi', authorName: 'Me' }).success).toBe(false);
  });

  it('requires a body of 1..2000 characters after trimming', () => {
    expect(createNoteSchema.safeParse({}).success).toBe(false);
    expect(createNoteSchema.safeParse({ body: '' }).success).toBe(false);
    expect(createNoteSchema.safeParse({ body: '    \n\t ' }).success).toBe(false);
    expect(createNoteSchema.safeParse({ body: 'x' }).success).toBe(true);
    expect(createNoteSchema.safeParse({ body: 'x'.repeat(NOTE_BODY_MAX) }).success).toBe(true);
    expect(createNoteSchema.safeParse({ body: 'x'.repeat(NOTE_BODY_MAX + 1) }).success).toBe(false);
    // Surrounding whitespace does not count towards the limit.
    expect(createNoteSchema.safeParse({ body: `  ${'x'.repeat(NOTE_BODY_MAX)}  ` }).success).toBe(true);
  });

  it('rejects an unknown kind or contact channel', () => {
    expect(createNoteSchema.safeParse({ kind: 'CANCELLED', body: 'x' }).success).toBe(false);
    expect(createNoteSchema.safeParse({ body: 'x', contactChannel: 'FAX' }).success).toBe(false);
  });

  it('trims the contact name and limits it to 1..120 characters', () => {
    const ok = createNoteSchema.safeParse({ kind: 'CUSTOMER', body: 'x', contactName: '  Ali  ' });
    expect(ok.success).toBe(true);
    expect(ok.data?.contactName).toBe('Ali');
    expect(createNoteSchema.safeParse({ body: 'x', contactName: '   ' }).success).toBe(false);
    expect(createNoteSchema.safeParse({ body: 'x', contactName: 'a'.repeat(CONTACT_NAME_MAX) }).success).toBe(
      true,
    );
    expect(
      createNoteSchema.safeParse({ body: 'x', contactName: 'a'.repeat(CONTACT_NAME_MAX + 1) }).success,
    ).toBe(false);
  });

  it('accepts needsAction only as a boolean', () => {
    expect(createNoteSchema.safeParse({ body: 'x', needsAction: true }).data?.needsAction).toBe(true);
    expect(createNoteSchema.safeParse({ body: 'x', needsAction: 'yes' }).success).toBe(false);
  });

  it('rejects a CANCELLATION without who asked and how', () => {
    const none = createNoteSchema.safeParse({ kind: 'CANCELLATION', body: 'Cancel it' });
    expect(none.success).toBe(false);
    expect(pathsOf(none)).toEqual(expect.arrayContaining(['contactName', 'contactChannel']));

    const noChannel = createNoteSchema.safeParse({ kind: 'CANCELLATION', body: 'Cancel it', contactName: 'Ali' });
    expect(noChannel.success).toBe(false);
    expect(pathsOf(noChannel)).toEqual(['contactChannel']);

    const noName = createNoteSchema.safeParse({ kind: 'CANCELLATION', body: 'Cancel it', contactChannel: 'EMAIL' });
    expect(noName.success).toBe(false);
    expect(pathsOf(noName)).toEqual(['contactName']);

    const nulls = createNoteSchema.safeParse({
      kind: 'CANCELLATION',
      body: 'Cancel it',
      contactName: null,
      contactChannel: null,
    });
    expect(nulls.success).toBe(false);
  });

  it('accepts a CANCELLATION with a contact, and other kinds without one', () => {
    expect(
      createNoteSchema.safeParse({
        kind: 'CANCELLATION',
        body: 'Cancel it',
        contactName: 'Ali',
        contactChannel: 'PHONE',
      }).success,
    ).toBe(true);
    for (const kind of ['NOTE', 'CUSTOMER', 'EXCEPTION'] as const) {
      expect(createNoteSchema.safeParse({ kind, body: 'x' }).success).toBe(true);
    }
  });
});

describe('close-out reason schemas', () => {
  const cases = [
    ['resolveNoteSchema', resolveNoteSchema, 'resolution'],
    ['withdrawNoteSchema', withdrawNoteSchema, 'reason'],
    ['retractNoteSchema', retractNoteSchema, 'reason'],
  ] as const;

  for (const [name, schema, key] of cases) {
    describe(name, () => {
      it('needs at least 3 characters after trimming', () => {
        expect(schema.safeParse({ [key]: 'ab' }).success).toBe(false);
        expect(schema.safeParse({ [key]: '  ab  ' }).success).toBe(false);
        const ok = schema.safeParse({ [key]: '  abc  ' });
        expect(ok.success).toBe(true);
        expect((ok.data as Record<string, string>)[key]).toBe('abc');
      });

      it(`allows at most ${REASON_MAX} characters`, () => {
        expect(schema.safeParse({ [key]: 'a'.repeat(REASON_MAX) }).success).toBe(true);
        expect(schema.safeParse({ [key]: 'a'.repeat(REASON_MAX + 1) }).success).toBe(false);
      });

      it('is required and strict', () => {
        expect(schema.safeParse({}).success).toBe(false);
        expect(schema.safeParse({ [key]: 'valid reason', extra: 1 }).success).toBe(false);
      });
    });
  }

  it('does not accept one schema’s key for another', () => {
    expect(resolveNoteSchema.safeParse({ reason: 'valid reason' }).success).toBe(false);
    expect(withdrawNoteSchema.safeParse({ resolution: 'valid reason' }).success).toBe(false);
  });
});

describe('listNotesQuerySchema', () => {
  it("defaults the filter to 'all'", () => {
    expect(listNotesQuerySchema.parse({})).toEqual({ filter: 'all' });
  });

  it('accepts the four filters and nothing else', () => {
    for (const filter of ['all', 'open', 'cancellation', 'exception']) {
      expect(listNotesQuerySchema.safeParse({ filter }).success).toBe(true);
    }
    expect(listNotesQuerySchema.safeParse({ filter: 'retracted' }).success).toBe(false);
    expect(listNotesQuerySchema.safeParse({ filter: 'all', page: '2' }).success).toBe(false);
  });
});

describe('noteParamSchema', () => {
  it('needs both ids and nothing more', () => {
    expect(noteParamSchema.safeParse({ id: 'a', noteId: 'b' }).success).toBe(true);
    expect(noteParamSchema.safeParse({ id: 'a' }).success).toBe(false);
    expect(noteParamSchema.safeParse({ id: 'a', noteId: '' }).success).toBe(false);
    expect(noteParamSchema.safeParse({ id: 'a', noteId: 'b', x: 'c' }).success).toBe(false);
  });
});

/* ==================================================================== rules */

describe('constants', () => {
  it('has a 15-minute retract window and a 300-note page', () => {
    expect(RETRACT_WINDOW_MS).toBe(15 * MIN);
    expect(NOTES_LIST_LIMIT).toBe(300);
  });
});

describe('isStandingCancellation', () => {
  it('is a cancellation that is neither withdrawn nor retracted', () => {
    expect(isStandingCancellation(cancellation())).toBe(true);
    expect(isStandingCancellation(cancellation(withdrawn))).toBe(false);
    expect(isStandingCancellation(cancellation(retracted))).toBe(false);
  });

  it('is never another kind', () => {
    for (const kind of ['NOTE', 'CUSTOMER', 'EXCEPTION']) {
      expect(isStandingCancellation(row({ kind }))).toBe(false);
    }
  });
});

describe('isOpenAction', () => {
  it('needs action, not resolved, not retracted', () => {
    expect(isOpenAction(row({ needsAction: true }))).toBe(true);
    expect(isOpenAction(row({ needsAction: false }))).toBe(false);
    expect(isOpenAction(row({ needsAction: true, ...resolved }))).toBe(false);
    expect(isOpenAction(row({ needsAction: true, ...retracted }))).toBe(false);
  });

  it('does not care about withdrawal — a withdrawn cancellation can still need follow-up', () => {
    expect(isOpenAction(cancellation({ needsAction: true, ...withdrawn }))).toBe(true);
  });
});

describe('isRetracted', () => {
  it('reads retractedAt', () => {
    expect(isRetracted(row())).toBe(false);
    expect(isRetracted(row(retracted))).toBe(true);
  });
});

describe('needsActionFor', () => {
  it('forces an EXCEPTION on, whatever was asked', () => {
    expect(needsActionFor('EXCEPTION', false)).toBe(true);
    expect(needsActionFor('EXCEPTION', false, false)).toBe(true);
    expect(needsActionFor('EXCEPTION', true, false)).toBe(true);
  });

  it('forces a CANCELLATION on only when a driver is attached', () => {
    expect(needsActionFor('CANCELLATION', true)).toBe(true);
    expect(needsActionFor('CANCELLATION', true, false)).toBe(true);
    expect(needsActionFor('CANCELLATION', false)).toBe(false);
    expect(needsActionFor('CANCELLATION', false, true)).toBe(true);
  });

  it("leaves a NOTE or CUSTOMER entry to the author's choice", () => {
    expect(needsActionFor('NOTE', false)).toBe(false);
    expect(needsActionFor('NOTE', true)).toBe(false);
    expect(needsActionFor('NOTE', false, true)).toBe(true);
    expect(needsActionFor('CUSTOMER', true, false)).toBe(false);
    expect(needsActionFor('CUSTOMER', false, true)).toBe(true);
  });
});

describe('retract window', () => {
  const note = row();
  const s = 1000;

  it('lets the author retract up to and including 15 minutes', () => {
    expect(withinRetractWindow(note, at(14 * MIN + 59 * s))).toBe(true);
    expect(withinRetractWindow(note, at(15 * MIN))).toBe(true);
    expect(withinRetractWindow(note, at(15 * MIN + 1 * s))).toBe(false);
  });

  it('mayRetract: author inside the window, admin any time, nobody else', () => {
    expect(mayRetract(note, AUTHOR, at(14 * MIN + 59 * s))).toBe(true);
    expect(mayRetract(note, AUTHOR, at(15 * MIN + 1 * s))).toBe(false);
    expect(mayRetract(note, OTHER_OPERATOR, at(1 * MIN))).toBe(false);
    expect(mayRetract(note, ADMIN, at(30 * 24 * 60 * MIN))).toBe(true);
  });
});

describe('canFlags', () => {
  it('author at 14m59s may retract; at 15m01s may not', () => {
    expect(canFlags(row(), AUTHOR, at(14 * MIN + 59_000)).retract).toBe(true);
    expect(canFlags(row(), AUTHOR, at(15 * MIN + 1_000)).retract).toBe(false);
  });

  it('an admin may retract any time; another operator never', () => {
    expect(canFlags(row(), ADMIN, at(7 * 24 * 60 * MIN)).retract).toBe(true);
    expect(canFlags(row(), OTHER_OPERATOR, at(1_000)).retract).toBe(false);
  });

  it('offers resolve only for an open action', () => {
    expect(canFlags(row({ needsAction: true }), OTHER_OPERATOR, at(MIN)).resolve).toBe(true);
    expect(canFlags(row({ needsAction: false }), OTHER_OPERATOR, at(MIN)).resolve).toBe(false);
    expect(canFlags(row({ needsAction: true, ...resolved }), OTHER_OPERATOR, at(MIN)).resolve).toBe(false);
  });

  it('offers withdraw only for a standing cancellation', () => {
    expect(canFlags(cancellation(), OTHER_OPERATOR, at(MIN)).withdraw).toBe(true);
    expect(canFlags(cancellation(withdrawn), OTHER_OPERATOR, at(MIN)).withdraw).toBe(false);
    expect(canFlags(row({ kind: 'EXCEPTION', needsAction: true }), OTHER_OPERATOR, at(MIN)).withdraw).toBe(
      false,
    );
  });

  it('turns everything off for a retracted note, even for an admin', () => {
    const gone = cancellation({ needsAction: true, ...retracted });
    expect(canFlags(gone, ADMIN, at(MIN))).toEqual({ resolve: false, withdraw: false, retract: false });
    expect(canFlags(gone, AUTHOR, at(MIN))).toEqual({ resolve: false, withdraw: false, retract: false });
  });
});

describe('summarise', () => {
  it('is all zeros for no notes', () => {
    expect(summarise([])).toEqual({ total: 0, openActions: 0, cancellation: null });
  });

  it('excludes retracted notes and reports the standing cancellation', () => {
    const standing = cancellation({ id: 'c-standing', createdAt: at(30 * MIN), needsAction: true });
    const rows: NoteRow[] = [
      standing,
      row({ id: 'n-open', createdAt: at(25 * MIN), kind: 'EXCEPTION', needsAction: true }),
      row({ id: 'n-done', createdAt: at(20 * MIN), needsAction: true, ...resolved }),
      row({ id: 'n-retracted-open', createdAt: at(15 * MIN), needsAction: true, ...retracted }),
      cancellation({ id: 'c-retracted', createdAt: at(12 * MIN), ...retracted }),
      cancellation({ id: 'c-withdrawn', createdAt: at(10 * MIN), ...withdrawn }),
      row({ id: 'n-plain', createdAt: at(5 * MIN) }),
    ];

    const s = summarise(rows);
    // 7 rows, 2 retracted.
    expect(s.total).toBe(5);
    // The standing cancellation (driver attached) and the exception.
    expect(s.openActions).toBe(2);
    expect(s.cancellation).toEqual(toCancellationDto(standing));
    expect(s.cancellation).toEqual({
      id: 'c-standing',
      at: at(30 * MIN).toISOString(),
      byName: 'Sara K',
      statusAtWrite: 'UNASSIGNED',
      contactName: 'Ali Raza',
      contactChannel: 'PHONE',
      body: 'Customer no longer needs the shipment',
    });
  });

  it('has no cancellation when every one is withdrawn or retracted', () => {
    const s = summarise([cancellation({ id: 'a', ...withdrawn }), cancellation({ id: 'b', ...retracted })]);
    expect(s.cancellation).toBeNull();
    expect(s.total).toBe(1);
  });

  it('counts nothing when every note is retracted', () => {
    expect(summarise([row({ needsAction: true, ...retracted }), cancellation(retracted)])).toEqual({
      total: 0,
      openActions: 0,
      cancellation: null,
    });
  });
});

describe('matchesFilter', () => {
  const plain = row({ id: 'plain' });
  const open = row({ id: 'open', needsAction: true });
  const done = row({ id: 'done', needsAction: true, ...resolved });
  const exception = row({ id: 'exc', kind: 'EXCEPTION', needsAction: true });
  const cancel = cancellation({ id: 'cancel' });
  const cancelRetracted = cancellation({ id: 'cancel-r', ...retracted });
  const openRetracted = row({ id: 'open-r', needsAction: true, ...retracted });
  const all = [plain, open, done, exception, cancel, cancelRetracted, openRetracted];
  const ids = (f: Parameters<typeof matchesFilter>[1]) => all.filter((n) => matchesFilter(n, f)).map((n) => n.id);

  it("'all' keeps everything, retracted included", () => {
    expect(ids('all')).toEqual(all.map((n) => n.id));
  });

  it("'open' keeps only open actions", () => {
    expect(ids('open')).toEqual(['open', 'exc']);
  });

  it("'cancellation' keeps every cancellation, retracted ones struck through", () => {
    expect(ids('cancellation')).toEqual(['cancel', 'cancel-r']);
  });

  it("'exception' keeps exceptions", () => {
    expect(ids('exception')).toEqual(['exc']);
  });
});

describe('toNoteDto', () => {
  it('maps a plain note', () => {
    const dto = toNoteDto(row(), AUTHOR, at(MIN));
    expect(dto).toEqual({
      id: 'note-1',
      kind: 'NOTE',
      body: 'Customer asked for a call before delivery',
      contact: null,
      statusAtWrite: 'UNASSIGNED',
      driverAtWrite: null,
      needsAction: false,
      author: { id: AUTHOR.id, name: 'Sara K', role: 'operator' },
      createdAt: T0.toISOString(),
      resolved: null,
      withdrawn: null,
      retracted: null,
      can: { resolve: false, withdraw: false, retract: true },
    });
  });

  it('carries contact, driver at write and every close-out', () => {
    const dto = toNoteDto(
      cancellation({
        statusAtWrite: 'ASSIGNED',
        driverIdAtWrite: 'driver-1',
        driverNameAtWrite: 'Bilal',
        needsAction: true,
        ...resolved,
        ...withdrawn,
      }),
      OTHER_OPERATOR,
      at(MIN),
    );
    expect(dto.contact).toEqual({ name: 'Ali Raza', channel: 'PHONE' });
    expect(dto.statusAtWrite).toBe('ASSIGNED');
    expect(dto.driverAtWrite).toEqual({ id: 'driver-1', name: 'Bilal' });
    expect(dto.resolved).toEqual({
      at: resolved.resolvedAt.toISOString(),
      byName: 'Omar T',
      resolution: 'Called the driver',
    });
    expect(dto.withdrawn).toEqual({
      at: withdrawn.withdrawnAt.toISOString(),
      byName: 'Sara K',
      reason: 'Customer changed their mind',
    });
    expect(dto.retracted).toBeNull();
    expect(dto.can).toEqual({ resolve: false, withdraw: false, retract: false });
  });

  it('shows a retracted note with who and why, and no actions', () => {
    const dto = toNoteDto(row(retracted), ADMIN, at(MIN));
    expect(dto.retracted).toEqual({
      at: retracted.retractedAt.toISOString(),
      byName: 'Admin Person',
      reason: 'Wrong order',
    });
    expect(dto.can).toEqual({ resolve: false, withdraw: false, retract: false });
  });

  it('falls back to the driver id when the name was not captured', () => {
    expect(toNoteDto(row({ driverIdAtWrite: 'driver-9' }), AUTHOR, at(MIN)).driverAtWrite).toEqual({
      id: 'driver-9',
      name: 'driver-9',
    });
  });

  it('keeps a partial contact (a customer note with a name but no channel)', () => {
    expect(toNoteDto(row({ kind: 'CUSTOMER', contactName: 'Ali' }), AUTHOR, at(MIN)).contact).toEqual({
      name: 'Ali',
      channel: null,
    });
  });

  it('never leaks the internal user ids of close-out actors', () => {
    const dto = toNoteDto(row({ needsAction: true, ...resolved }), AUTHOR, at(MIN));
    expect(JSON.stringify(dto)).not.toContain(OTHER_OPERATOR.id);
  });
});
