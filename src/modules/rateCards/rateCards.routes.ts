import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  createRateCardSchema,
  listCardServicesQuerySchema,
  listRateCardsQuerySchema,
  listRatesQuerySchema,
  putCardServicesSchema,
  putRouteRateSchema,
  quoteSchema,
  rateCardClientBodySchema,
  rateCardClientParamSchema,
  rateCardIdParamSchema,
  rateParamSchema,
  serviceLevelParamSchema,
  updateRateCardSchema,
} from '../../schemas/rateCard.schema.js';
import * as controller from './rateCards.controller.js';

const router = Router();

router.use(authenticate);

/*
 * Rates are margin. Operators may read them — a dispatcher quoting a job needs
 * to — but a driver must never see what their customer is charged, which is why
 * the floor here is `operator` and not the ownership check used on orders.
 */
router.get('/', requireMinRole('operator'), validate(listRateCardsQuerySchema, 'query'), controller.list);
router.get('/:id', requireMinRole('operator'), validate(rateCardIdParamSchema, 'params'), controller.get);

router.post('/', requireMinRole('admin'), validate(createRateCardSchema), controller.create);
router.patch(
  '/:id',
  requireMinRole('admin'),
  validate(rateCardIdParamSchema, 'params'),
  validate(updateRateCardSchema),
  controller.update,
);
router.delete('/:id', requireMinRole('admin'), validate(rateCardIdParamSchema, 'params'), controller.remove);

/*
 * Customers on a card. A card is shared: customers are linked to it rather than
 * owning it. Linking is refused when the customer already has another active
 * card for overlapping dates, and the Generic card takes no customers at all —
 * it is the fallback for everyone without a match. Both answer with the card,
 * so the editor can redraw its customer list from the response.
 */
router.post(
  '/:id/clients',
  requireMinRole('admin'),
  validate(rateCardIdParamSchema, 'params'),
  validate(rateCardClientBodySchema),
  controller.addClient,
);
router.delete(
  '/:id/clients/:clientId',
  requireMinRole('admin'),
  validate(rateCardClientParamSchema, 'params'),
  controller.removeClient,
);

/*
 * What a job would cost on this card. A POST because the question has a body,
 * not because anything is created — it reads, stores nothing, and is open to
 * operators for the same reason the rates themselves are.
 */
router.post(
  '/:id/quote',
  requireMinRole('operator'),
  validate(rateCardIdParamSchema, 'params'),
  validate(quoteSchema),
  controller.quote,
);

/*
 * The grid. Reading is filtered by service level because that is how the editor
 * works: pick a level, then fill in the zone pairs.
 */
router.get(
  '/:id/rates',
  requireMinRole('operator'),
  validate(rateCardIdParamSchema, 'params'),
  validate(listRatesQuerySchema, 'query'),
  controller.listRates,
);
router.put(
  '/:id/rates',
  requireMinRole('admin'),
  validate(rateCardIdParamSchema, 'params'),
  validate(putRouteRateSchema),
  controller.putRate,
);
router.delete(
  '/:id/rates/:rateId',
  requireMinRole('admin'),
  validate(rateParamSchema, 'params'),
  controller.removeRate,
);

/*
 * Taking a whole service level off the card removes its zone prices and its
 * additional services together, in one step.
 */
router.delete(
  '/:id/service-levels/:serviceLevelId',
  requireMinRole('admin'),
  validate(serviceLevelParamSchema, 'params'),
  controller.removeServiceLevel,
);

/*
 * Accessorials, priced per service level. The catalogue holds what each charge
 * is normally worth; this is where one customer's price for one level departs
 * from it. The write replaces that level's list in one go — a null rate removes
 * the override rather than storing a row of nulls, so the card goes back to
 * following the catalogue for that charge.
 */
router.get(
  '/:id/services',
  requireMinRole('operator'),
  validate(rateCardIdParamSchema, 'params'),
  validate(listCardServicesQuerySchema, 'query'),
  controller.listServices,
);
router.put(
  '/:id/services',
  requireMinRole('admin'),
  validate(rateCardIdParamSchema, 'params'),
  validate(putCardServicesSchema),
  controller.putServices,
);

export default router;
