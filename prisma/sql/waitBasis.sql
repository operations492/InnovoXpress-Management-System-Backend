-- Which stop an order's waiting time is billed at: PICKUP or DELIVERY.
-- Drop-off is the default and was the only behaviour before this column, so
-- every existing order keeps pricing exactly as it did.
-- Additive and idempotent. Applied by prisma/applyConstraints.ts after
-- clientCcEmails.sql.

ALTER TABLE public.consignments
  ADD COLUMN IF NOT EXISTS "waitBasis" text NOT NULL DEFAULT 'DELIVERY';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'consignments_wait_basis_chk'
  ) THEN
    ALTER TABLE public.consignments
      ADD CONSTRAINT consignments_wait_basis_chk CHECK ("waitBasis" IN ('PICKUP', 'DELIVERY'));
  END IF;
END $$;
