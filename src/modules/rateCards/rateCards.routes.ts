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
 * Taking a whole service level off the card: its rates and its extra prices go
 * together, because a level with prices for extras but no lane rates (or the
 * reverse) is half a price list nobody meant to keep.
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
