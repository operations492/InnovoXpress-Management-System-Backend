import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { saveLayoutSchema } from '../../schemas/dashboard.schema.js';
import * as controller from './dashboard.controller.js';

const router = Router();

// Every order and every driver's position: not for a driver token.
router.use(authenticate, requireMinRole('operator'));

router.get('/', controller.get);
router.get('/layout', controller.getLayout);
router.put('/layout', validate(saveLayoutSchema), controller.saveLayout);

export default router;
