-- ---------------------------------------------------------------------------
-- Proof history: a proof an operator's correction has replaced is kept, not
-- deleted.
--
-- `supersededAt` null = the current proof. "One proof per stop" becomes "one
-- CURRENT proof per stop", so an order moved back can be proved again. The same
-- holds for the signature on a document. Archiving a stop gives its proof and
-- its document signatures the SAME timestamp, which is what lets "Use the
-- earlier proof" bring both back together.
--
-- `lateAs` marks a proof that arrived after dispatch had moved the order:
-- COUNTED once it has been the proof of the stop, HISTORY while it never has.
-- `lateTimeKnown` says that the phone sent the time it was signed: its waiting can
-- then be billed if dispatch makes it the proof of the stop after all.
--
-- Also `tracking_events."isOverride"`: true on a step an operator set by hand,
-- never on one the ordinary flow made. And `consignments."formerScanCodes"`:
-- barcodes an edit took off an order once it had a driver. They are still on the
-- parcel, and may be in a proof the phone has yet to send.
--
-- Additive and safe to re-run. The new index is built before the old one is
-- dropped, so "one current proof" is never unguarded.
-- ---------------------------------------------------------------------------
ALTER TABLE public.proofs_of_delivery ADD COLUMN IF NOT EXISTS "supersededAt" timestamp(3);
ALTER TABLE public.proofs_of_delivery ADD COLUMN IF NOT EXISTS "supersededReason" text;
ALTER TABLE public.order_document_signatures ADD COLUMN IF NOT EXISTS "supersededAt" timestamp(3);
ALTER TABLE public.tracking_events ADD COLUMN IF NOT EXISTS "isOverride" boolean NOT NULL DEFAULT false;
ALTER TABLE public.consignments ADD COLUMN IF NOT EXISTS "formerScanCodes" text[] DEFAULT ARRAY[]::text[];

ALTER TABLE public.proofs_of_delivery ADD COLUMN IF NOT EXISTS "lateAs" text;
ALTER TABLE public.proofs_of_delivery ADD COLUMN IF NOT EXISTS "lateTimeKnown" boolean NOT NULL DEFAULT false;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'proofs_late_as_known') THEN
    ALTER TABLE public.proofs_of_delivery ADD CONSTRAINT proofs_late_as_known
      CHECK ("lateAs" IN ('COUNTED', 'HISTORY'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS proofs_one_current_per_leg
  ON public.proofs_of_delivery ("consignmentId", "leg") WHERE "supersededAt" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS document_signatures_one_current_per_leg
  ON public.order_document_signatures ("documentId", "leg") WHERE "supersededAt" IS NULL;

-- A phone that sends the same proof twice must find the first copy, archived or
-- not. Null keys never clash, so this holds only for proofs that carry one.
CREATE UNIQUE INDEX IF NOT EXISTS "proofs_of_delivery_consignmentId_leg_idempotencyKey_key"
  ON public.proofs_of_delivery ("consignmentId", "leg", "idempotencyKey");

-- `db push` made these as indexes; a hand-made copy may be a constraint.
ALTER TABLE public.proofs_of_delivery DROP CONSTRAINT IF EXISTS "proofs_of_delivery_consignmentId_leg_key";
DROP INDEX IF EXISTS public."proofs_of_delivery_consignmentId_leg_key";
ALTER TABLE public.order_document_signatures DROP CONSTRAINT IF EXISTS "order_document_signatures_documentId_leg_key";
DROP INDEX IF EXISTS public."order_document_signatures_documentId_leg_key";

-- An old rule left under another name would refuse every second proof, and only
-- when a driver is at the door. Fail here instead.
DO $$
DECLARE leftover text;
BEGIN
  SELECT string_agg(i.indexrelid::regclass::text, ', ') INTO leftover
  FROM pg_index i
  WHERE i.indisunique AND i.indpred IS NULL AND i.indnkeyatts = 2
    AND i.indrelid IN ('public.proofs_of_delivery'::regclass, 'public.order_document_signatures'::regclass)
    AND EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) AND a.attname = 'leg');
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'proofHistory.sql: the old one-proof-per-stop rule still exists as %, drop it and run again', leftover;
  END IF;
END $$;
