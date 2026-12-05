-- A per-invoice Bill To override: a cash sale, or "bill head office this time".
-- Null "billToName" means no override, and the customer's saved details print.
-- Additive and idempotent. Applied by prisma/applyConstraints.ts after
-- waitBasis.sql.

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS "billToName" text,
  ADD COLUMN IF NOT EXISTS "billToLine1" text,
  ADD COLUMN IF NOT EXISTS "billToLine2" text,
  ADD COLUMN IF NOT EXISTS "billToCity" text,
  ADD COLUMN IF NOT EXISTS "billToProvince" text,
  ADD COLUMN IF NOT EXISTS "billToPostcode" text,
  ADD COLUMN IF NOT EXISTS "billToEmail" text;
