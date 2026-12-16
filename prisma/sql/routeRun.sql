-- ---------------------------------------------------------------------------
-- routeRun.sql — Route Run: scan-checked proofs, batch pickups, and the road
-- line as it stood when a planned route was sent to the driver.
--
-- proofs_of_delivery gains three nullable columns:
--   "scanCode"   the code the driver scanned (or typed) to show this parcel
--                belongs to this order: a 4x6 piece label '{orderNo}-{NNN}',
--                the docket '{orderNo}', the client reference or an item
--                reference. At most 200 characters.
--   "scanMethod" 'SCANNED' (camera) or 'KEYED' (typed in). Never set without
--                "scanCode".
--   "batchId"    shared by every proof captured in one batch pickup (one
--                shipper signature and one photo for many orders). Each order
--                still has its own proof row and its own copy of the files; the
--                id only says they were signed for together. A partial index
--                answers "how many proofs share this batch" for the POD DTO.
-- Proofs captured before this file, and every proof from an app build that
-- does not scan, read null: "not scanned", nothing more.
--
-- routes gains "sentLine": the road line [[lat,lng],...] stored when the route
-- is sent, so the driver keeps the line they were given even after a dispatcher
-- reorders the draft. Null when the stored line was stale or absent at send.
--
-- Statuses, the lifecycle and invoicing are untouched.
--
-- Additive and idempotent: ADD COLUMN IF NOT EXISTS (nullable, no DEFAULT, so a
-- catalogue-only change with no table rewrite), CHECKs guarded by a
-- pg_constraint lookup, CREATE INDEX IF NOT EXISTS. No DROP, no data changes.
-- The partial index is not declared in schema.prisma (Prisma has no syntax for
-- its WHERE clause), so re-run db:constraints after a db:push. Last in
-- applyConstraints.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------- columns
ALTER TABLE public.proofs_of_delivery ADD COLUMN IF NOT EXISTS "scanCode"   text;
ALTER TABLE public.proofs_of_delivery ADD COLUMN IF NOT EXISTS "scanMethod" text;
ALTER TABLE public.proofs_of_delivery ADD COLUMN IF NOT EXISTS "batchId"    uuid;

ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "sentLine" jsonb;

-- ---------------------------------------------------------------- CHECKs
-- Every existing row is null in all three columns, so validation passes.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'proofs_of_delivery_scan_code_length'
      AND conrelid = 'public.proofs_of_delivery'::regclass
  ) THEN
    ALTER TABLE public.proofs_of_delivery
      ADD CONSTRAINT proofs_of_delivery_scan_code_length
      CHECK ("scanCode" IS NULL OR char_length("scanCode") <= 200);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'proofs_of_delivery_scan_method_check'
      AND conrelid = 'public.proofs_of_delivery'::regclass
  ) THEN
    ALTER TABLE public.proofs_of_delivery
      ADD CONSTRAINT proofs_of_delivery_scan_method_check
      CHECK ("scanMethod" IS NULL OR "scanMethod" IN ('SCANNED', 'KEYED'));
  END IF;
END $$;

-- A method with no code says nothing; the API refuses it too (scanMethod
-- requires scanCode).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'proofs_of_delivery_scan_method_needs_code'
      AND conrelid = 'public.proofs_of_delivery'::regclass
  ) THEN
    ALTER TABLE public.proofs_of_delivery
      ADD CONSTRAINT proofs_of_delivery_scan_method_needs_code
      CHECK ("scanMethod" IS NULL OR "scanCode" IS NOT NULL);
  END IF;
END $$;

-- --------------------------------------------------------------- indexes
-- Batch size for the POD DTO. Partial: almost every proof has no batch.
CREATE INDEX IF NOT EXISTS "proofs_of_delivery_batchId_idx"
  ON public.proofs_of_delivery ("batchId")
  WHERE "batchId" IS NOT NULL;
