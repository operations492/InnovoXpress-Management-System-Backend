import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { requireMinRole } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { uploadOrderDoc } from '../../middleware/upload.js';
import {
  putTemplateSchema,
  templateClientParamSchema,
  templateKindParamSchema,
} from '../../schemas/signatureTemplate.schema.js';
import * as controller from './signatureTemplates.controller.js';

/**
 * Per-client signature templates, mounted at
 * `/api/clients/:clientId/signature-templates` (before `/api/clients`) with
 * mergeParams so `:clientId` is visible here.
 *
 * Operator+ throughout — the same bar as uploading the order documents these
 * templates are drawn on.
 */
const router = Router({ mergeParams: true });

router.use(authenticate);
router.use(requireMinRole('operator'));

router.get('/', validate(templateClientParamSchema, 'params'), controller.list);

// The sample file, multipart field `file`. Declared before `/:kind` PUT so the
// longer path is matched explicitly; `uploadOrderDoc` carries the same size
// limit and `fields: 0` as an order document upload.
router.put(
  '/:kind/sample',
  validate(templateKindParamSchema, 'params'),
  uploadOrderDoc,
  controller.putSample,
);

router.put(
  '/:kind',
  validate(templateKindParamSchema, 'params'),
  validate(putTemplateSchema),
  controller.put,
);

router.delete('/:kind', validate(templateKindParamSchema, 'params'), controller.remove);

export default router;
