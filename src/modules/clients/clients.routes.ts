import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  clientIdParamSchema,
  clientSearchQuerySchema,
  createClientSchema,
  listClientsQuerySchema,
  quickClientSchema,
  updateClientSchema,
} from '../../schemas/client.schema.js';
import * as controller from './clients.controller.js';

const router = Router();

router.use(authenticate);

// The client list and detail are admin-only (Finance → Clients), and only
// admins change a client, since the code is stamped into every order number
// the client is ever given. Operators find a customer through `/search` and
// create one through `/quick`.
router.get('/', requireMinRole('admin'), validate(listClientsQuerySchema, 'query'), controller.list);

// The customer picker in the Quick quote window and the consignment form.
// Declared before `/:id`, or Express would read "search" as a client id.
// Quick-create is the one write an operator may make here, and it cannot choose
// the code: the server generates it.
router.get('/search', requireMinRole('operator'), validate(clientSearchQuerySchema, 'query'), controller.search);
router.post('/quick', requireMinRole('operator'), validate(quickClientSchema), controller.quickCreate);

router.get('/:id', requireMinRole('admin'), validate(clientIdParamSchema, 'params'), controller.get);

router.post('/', requireMinRole('admin'), validate(createClientSchema), controller.create);
router.patch(
  '/:id',
  requireMinRole('admin'),
  validate(clientIdParamSchema, 'params'),
  validate(updateClientSchema),
  controller.update,
);
router.delete('/:id', requireMinRole('admin'), validate(clientIdParamSchema, 'params'), controller.remove);

export default router;
