-- Rating v2. Four rule changes, applied once each, safe to re-run.
--
-- applyConstraints runs every SQL file on every `npm run db:constraints`, so a
-- data step here must not repeat. Each one is guarded by the column it adds or
-- drops: the step runs only while the schema still has its old shape.
--
-- 1. A route rate is priced by service level + delivery zone. Freight items stay
--    in the catalogue and on orders, but no longer key a rate: two rows that
--    differed only by freight item are collapsed to the one the old loose match
--    would have picked (freight item order, then name, then newest edit).
-- 2. Additional-service prices are set per service level inside a card, not once
--    per card. Each existing card-wide price is copied to every service level the
--    card already prices, then the card-wide rows are removed.
-- 3. Hours are stored as the AFTER-HOURS range itself, not working hours. A range
--    may cross midnight (22:00-08:00); its start is inside, its end is not. The
--    weekend can be after hours all day. Saved working hours [a, b] become the
--    after-hours range [b, a] — the same minutes, apart from the boundary minute.
-- 4. Waiting is billed on pickup + delivery combined, so the per-order choice of
--    one stop (`waitBasis`, from waitBasis.sql) goes. Invoice lines remember the
--    free minutes they were priced with, so the screen can show the charged ones.

-- 1. Route rates ---------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'route_rates' AND column_name = 'freightItemId'
  ) THEN
    DELETE FROM public.route_rates r
    USING (
      SELECT rr.id,
             row_number() OVER (
               PARTITION BY rr."rateCardId", rr."serviceLevelId", rr."toZoneId"
               ORDER BY rr.active DESC, fi."sortOrder" ASC, fi.name ASC, rr."updatedAt" DESC
             ) AS n
      FROM public.route_rates rr
      JOIN public.freight_items fi ON fi.id = rr."freightItemId"
    ) d
    WHERE r.id = d.id AND d.n > 1;

    -- Drops its foreign key and the old four-column unique index with it.
    ALTER TABLE public.route_rates DROP COLUMN "freightItemId";
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "route_rates_rateCardId_serviceLevelId_toZoneId_key"
  ON public.route_rates ("rateCardId", "serviceLevelId", "toZoneId");

-- 2. Additional-service prices per service level ------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'rate_card_services' AND column_name = 'serviceLevelId'
  ) THEN
    ALTER TABLE public.rate_card_services DROP CONSTRAINT IF EXISTS "rate_card_services_rateCardId_additionalServiceId_key";
    DROP INDEX IF EXISTS public."rate_card_services_rateCardId_additionalServiceId_key";

    ALTER TABLE public.rate_card_services ADD COLUMN "serviceLevelId" TEXT;

    INSERT INTO public.rate_card_services
      (id, "rateCardId", "additionalServiceId", rate, "createdAt", "updatedAt", "serviceLevelId")
    SELECT 'rcs' || md5(s.id || ':' || l."serviceLevelId"),
           s."rateCardId", s."additionalServiceId", s.rate, now(), now(), l."serviceLevelId"
    FROM public.rate_card_services s
    JOIN (SELECT DISTINCT "rateCardId", "serviceLevelId" FROM public.route_rates) l
      ON l."rateCardId" = s."rateCardId"
    WHERE s."serviceLevelId" IS NULL;

    DELETE FROM public.rate_card_services WHERE "serviceLevelId" IS NULL;

    ALTER TABLE public.rate_card_services ALTER COLUMN "serviceLevelId" SET NOT NULL;
    ALTER TABLE public.rate_card_services
      ADD CONSTRAINT "rate_card_services_serviceLevelId_fkey"
      FOREIGN KEY ("serviceLevelId") REFERENCES public.service_levels(id)
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "rate_card_services_rateCardId_serviceLevelId_additionalServiceId_key"
  ON public.rate_card_services ("rateCardId", "serviceLevelId", "additionalServiceId");

-- 3. After-hours ranges --------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'additional_services' AND column_name = 'weekendAllDay'
  ) THEN
    ALTER TABLE public.additional_services ADD COLUMN "weekendAllDay" BOOLEAN NOT NULL DEFAULT false;
    -- Right-hand sides read the old row, so this swaps in one statement.
    UPDATE public.additional_services
       SET "weekdayFrom" = "weekdayTo", "weekdayTo" = "weekdayFrom",
           "weekendFrom" = "weekendTo", "weekendTo" = "weekendFrom";
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'rate_cards' AND column_name = 'weekendAllDay'
  ) THEN
    ALTER TABLE public.rate_cards ADD COLUMN "weekendAllDay" BOOLEAN NOT NULL DEFAULT false;
    UPDATE public.rate_cards
       SET "weekdayFrom" = "weekdayTo", "weekdayTo" = "weekdayFrom",
           "weekendFrom" = "weekendTo", "weekendTo" = "weekendFrom";
  END IF;
END $$;

-- All day and a weekend range are alternatives, never both.
DO $$
BEGIN
  ALTER TABLE public.additional_services
    ADD CONSTRAINT additional_services_weekend_all_day_ck
    CHECK (NOT "weekendAllDay" OR ("weekendFrom" IS NULL AND "weekendTo" IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.rate_cards
    ADD CONSTRAINT rate_cards_weekend_all_day_ck
    CHECK (NOT "weekendAllDay" OR ("weekendFrom" IS NULL AND "weekendTo" IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 4. Waiting -------------------------------------------------------------------
ALTER TABLE public.consignments DROP COLUMN IF EXISTS "waitBasis";
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "freeWaitMinutes" INTEGER;
