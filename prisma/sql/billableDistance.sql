-- Each order's billable road distance, stored once instead of asked of Google
-- at every invoice preview. Additive and idempotent: safe to re-run, touches
-- no existing value. Applied by prisma/applyConstraints.ts after fsaBoundaries.sql.
--
-- Metres, pickup pin -> delivery pin, Google Routes DRIVE with avoidTolls (what
-- a customer is billed on). Null until worked out, or when the engine was
-- unreachable; it is nulled again whenever either pin moves.

ALTER TABLE public.consignments ADD COLUMN IF NOT EXISTS "billableDistanceM" integer;

DO $$
BEGIN
  ALTER TABLE public.consignments
    ADD CONSTRAINT consignments_billable_distance_nonneg_ck
    CHECK ("billableDistanceM" IS NULL OR "billableDistanceM" >= 0);
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL;
END $$;
