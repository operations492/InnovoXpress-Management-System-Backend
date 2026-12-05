-- ---------------------------------------------------------------------
-- Per-customer business hours for the After hours charge
-- ---------------------------------------------------------------------
--
-- Applied here rather than by `prisma db push`, for the reason given in
-- prisma/sql/invoices.sql: a push against this database proposes dropping
-- `fsa_boundaries` and other things unrelated to the change.
--
-- A rate card may carry its customer's own working hours. A window left null
-- falls back to the After hours service's hours, the same way a blank price on
-- a card falls back to the standard price.
--
-- Additive and idempotent: four nullable columns and two CHECKs. Every
-- existing card gets nulls, which is "use the standard hours", so nothing
-- prices differently until someone sets hours on a card.

ALTER TABLE public.rate_cards ADD COLUMN IF NOT EXISTS "weekdayFrom" TEXT;
ALTER TABLE public.rate_cards ADD COLUMN IF NOT EXISTS "weekdayTo"   TEXT;
ALTER TABLE public.rate_cards ADD COLUMN IF NOT EXISTS "weekendFrom" TEXT;
ALTER TABLE public.rate_cards ADD COLUMN IF NOT EXISTS "weekendTo"   TEXT;

-- "HH:MM" on a 24-hour clock, and each window both ends or neither: half a
-- window cannot say when the working day ends.
DO $$ BEGIN
  ALTER TABLE public.rate_cards
    ADD CONSTRAINT "rate_cards_hours_format_chk" CHECK (
      ("weekdayFrom" IS NULL OR "weekdayFrom" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekdayTo"   IS NULL OR "weekdayTo"   ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekendFrom" IS NULL OR "weekendFrom" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekendTo"   IS NULL OR "weekendTo"   ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE public.rate_cards
    ADD CONSTRAINT "rate_cards_hours_pairs_chk" CHECK (
      ("weekdayFrom" IS NULL) = ("weekdayTo" IS NULL) AND
      ("weekendFrom" IS NULL) = ("weekendTo" IS NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
