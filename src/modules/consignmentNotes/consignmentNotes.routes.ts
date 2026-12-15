import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  createNoteSchema,
  listNotesQuerySchema,
  noteOrderParamSchema,
  noteParamSchema,
  resolveNoteSchema,
  retractNoteSchema,
  withdrawNoteSchema,
} from '../../schemas/consignmentNote.schema.js';
import * as controller from './consignmentNotes.controller.js';

/*
 * /api/consignments/:id/notes — the Ops Log. Mounted in app.ts BEFORE
 * /api/consignments. Operators and admins only: a driver may own the order but
 * never sees its notes (403 on every route here).
 *
 * Append-only: there is no PUT, PATCH or DELETE. A note is closed out by
 * resolve, withdraw (a cancellation's "Reinstate") or retract.
 */
const router = Router({ mergeParams: true });

router.use(authenticate, requireMinRole('operator'));

router.get(
  '/',
  validate(noteOrderParamSchema, 'params'),
  validate(listNotesQuerySchema, 'query'),
  controller.list,
);
router.post('/', validate(noteOrderParamSchema, 'params'), validate(createNoteSchema), controller.add);

router.post(
  '/:noteId/resolve',
  validate(noteParamSchema, 'params'),
  validate(resolveNoteSchema),
  controller.resolve,
);
router.post(
  '/:noteId/withdraw',
  validate(noteParamSchema, 'params'),
  validate(withdrawNoteSchema),
  controller.withdraw,
);
router.post(
  '/:noteId/retract',
  validate(noteParamSchema, 'params'),
  validate(retractNoteSchema),
  controller.retract,
);

export default router;
