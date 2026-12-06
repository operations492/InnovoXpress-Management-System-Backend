-- Rating v3: after-hours times belong to a service level, not to a card.
--
-- A rate_card_services row means "this additional service is added to this
-- service level on this card, at this price". The After Hour Charge row can
-- also carry its own after-hours times; all empty means "use the standard times"
-- from the After Hour Charge on the Additional Services page. Every other
-- service keeps these columns empty (enforced in the API).
--
-- The card-wide times (rate_cards.weekdayFrom … weekendAllDay) are retired. No
-- card had any set when this ran. Safe to re-run.

ALTER TABLE public.rate_card_services ADD COLUMN IF NOT EXISTS "weekdayFrom"   TEXT;
ALTER TABLE public.rate_card_services ADD COLUMN IF NOT EXISTS "weekdayTo"     TEXT;
ALTER TABLE public.rate_card_services ADD COLUMN IF NOT EXISTS "weekendFrom"   TEXT;
ALTER TABLE public.rate_card_services ADD COLUMN IF NOT EXISTS "weekendTo"     TEXT;
ALTER TABLE public.rate_card_services ADD COLUMN IF NOT EXISTS "weekendAllDay" BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  ALTER TABLE public.rate_card_services
    ADD CONSTRAINT rate_card_services_hours_format_ck CHECK (
      ("weekdayFrom" IS NULL OR "weekdayFrom" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekdayTo"   IS NULL OR "weekdayTo"   ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekendFrom" IS NULL OR "weekendFrom" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekendTo"   IS NULL OR "weekendTo"   ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.rate_card_services
    ADD CONSTRAINT rate_card_services_hours_pairs_ck CHECK (
      ("weekdayFrom" IS NULL) = ("weekdayTo" IS NULL) AND
      ("weekendFrom" IS NULL) = ("weekendTo" IS NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.rate_card_services
    ADD CONSTRAINT rate_card_services_weekend_all_day_ck
    CHECK (NOT "weekendAllDay" OR ("weekendFrom" IS NULL AND "weekendTo" IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Card-wide times retired (and the CHECKs that guarded them).
ALTER TABLE public.rate_cards DROP CONSTRAINT IF EXISTS rate_cards_weekend_all_day_ck;
ALTER TABLE public.rate_cards DROP CONSTRAINT IF EXISTS "rate_cards_hours_format_chk";
ALTER TABLE public.rate_cards DROP CONSTRAINT IF EXISTS "rate_cards_hours_pairs_chk";
ALTER TABLE public.rate_cards DROP COLUMN IF EXISTS "weekdayFrom";
ALTER TABLE public.rate_cards DROP COLUMN IF EXISTS "weekdayTo";
ALTER TABLE public.rate_cards DROP COLUMN IF EXISTS "weekendFrom";
ALTER TABLE public.rate_cards DROP COLUMN IF EXISTS "weekendTo";
ALTER TABLE public.rate_cards DROP COLUMN IF EXISTS "weekendAllDay";
