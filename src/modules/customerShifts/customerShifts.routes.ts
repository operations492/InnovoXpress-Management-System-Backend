import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireDriver, requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  addShiftSchema,
  askShiftSchema,
  correctShiftSchema,
  endShiftSchema,
  maybeReasonSchema,
  reportShiftSchema,
  requestShiftSchema,
  resolveIssueSchema,
  shiftHistoryQuerySchema,
  shiftParamSchema,
  shiftTapSchema,
  startShiftSchema,
  withReasonSchema,
} from '../../schemas/customerShift.schema.js';
import * as controller from './customerShifts.controller.js';

const router = Router();
const id = validate(shiftParamSchema, 'params');

router.use(authenticate);

// The driver app: only the caller's own shifts. Before /:id, which would read "mine" as an id.
router.get('/mine', requireDriver, controller.mine);
router.post('/mine', requireDriver, validate(requestShiftSchema), controller.request);
router.post('/mine/:id/accept', requireDriver, id, controller.accept);
router.post('/mine/:id/decline', requireDriver, id, validate(maybeReasonSchema), controller.decline);
router.post('/mine/:id/withdraw', requireDriver, id, validate(maybeReasonSchema), controller.withdraw);
router.post('/mine/:id/start', requireDriver, id, validate(shiftTapSchema), controller.startMine);
router.post('/mine/:id/end', requireDriver, id, validate(shiftTapSchema), controller.endMine);
router.post('/mine/:id/report', requireDriver, id, validate(reportShiftSchema), controller.report);

router.use(requireMinRole('operator'));

router.get('/live', controller.live);
router.get('/customers', controller.customers);
router.get('/', validate(shiftHistoryQuerySchema, 'query'), controller.history);
router.get('/:id', id, controller.detail);

router.post('/ask', validate(askShiftSchema), controller.ask);
router.post('/manual', validate(addShiftSchema), controller.add);
router.post('/:id/approve', id, controller.approve);
router.post('/:id/refuse', id, validate(withReasonSchema), controller.refuse);
router.post('/:id/cancel', id, validate(maybeReasonSchema), controller.cancel);
router.post('/:id/remind', id, controller.remind);
router.post('/:id/start', id, validate(startShiftSchema), controller.start);
router.post('/:id/end', id, validate(endShiftSchema), controller.end);
router.post('/:id/correct', id, validate(correctShiftSchema), controller.correct);
router.post('/:id/reopen', id, validate(withReasonSchema), controller.reopen);
router.post('/:id/resolve-issue', id, validate(resolveIssueSchema), controller.resolveIssue);

export default router;
