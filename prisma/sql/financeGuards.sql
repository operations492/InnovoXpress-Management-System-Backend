-- ---------------------------------------------------------------------
-- Finance guards, RLS on the newer tables, and the storage buckets
-- ---------------------------------------------------------------------
--
-- Everything here already existed on the original development database, but
-- had been added by hand and never written down, so a database built from
-- schema.prisma (the Render project) came up without it. Prisma cannot
-- express CHECKs, exclusion constraints, partial indexes, RLS or buckets, so
-- they live here.
--
-- Additive and idempotent: each statement is a no-op where it already holds.
-- Nothing is dropped and no row is changed. A CHECK that existing rows break
-- fails the whole file (applyConstraints runs it as one statement batch), so
-- apply it in a transaction to get all-or-nothing.

/* ------------------------------------------------------------ extension */

-- The overlap rule below compares a text column with `=` inside a GiST index,
-- which needs btree_gist. Supabase keeps extensions in their own schema.
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

/* ----------------------------------------------------------- rate cards */

DO $$ BEGIN
  ALTER TABLE public.rate_cards
    ADD CONSTRAINT rate_cards_dates_ck CHECK ("validTo" >= "validFrom");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE public.rate_cards
    ADD CONSTRAINT rate_cards_levy_pct_range CHECK ("levyPct" >= 0 AND "levyPct" <= 100);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Two ACTIVE cards for one customer may not cover the same day. The service
-- checks first so the operator is told which card is in the way; this is the
-- guarantee behind that message.
DO $$ BEGIN
  ALTER TABLE public.rate_cards
    ADD CONSTRAINT rate_cards_no_overlap EXCLUDE USING gist (
      "clientId" WITH =,
      daterange("validFrom", "validTo", '[]') WITH &&
    ) WHERE (active);
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE public.route_rates
    ADD CONSTRAINT route_rates_nonneg_ck CHECK (
      "baseRate" >= 0 AND "freeKm" >= 0 AND "ratePerKm" >= 0 AND
      "freeWaitMinutes" >= 0 AND "waitRatePerMinute" >= 0
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE public.rate_card_services
    ADD CONSTRAINT rate_card_services_nonneg_ck CHECK (rate >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

/* -------------------------------------------------- additional services */

DO $$ BEGIN
  ALTER TABLE public.additional_services
    ADD CONSTRAINT additional_services_hours_format CHECK (
      ("weekdayFrom" IS NULL OR "weekdayFrom" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekdayTo"   IS NULL OR "weekdayTo"   ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekendFrom" IS NULL OR "weekendFrom" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AND
      ("weekendTo"   IS NULL OR "weekendTo"   ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE public.additional_services
    ADD CONSTRAINT additional_services_hours_paired CHECK (
      ("weekdayFrom" IS NULL) = ("weekdayTo" IS NULL) AND
      ("weekendFrom" IS NULL) = ("weekendTo" IS NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- At most one After hours service: pricing asks for "the" one.
CREATE UNIQUE INDEX IF NOT EXISTS additional_services_one_after_hours
  ON public.additional_services ((1))
  WHERE (trigger = 'AFTER_HOURS'::"ServiceTrigger");

/* ---------------------------------------------------------------- zones */

-- A Canadian FSA (A1A) or full postcode (A1A1A1), stored without the space.
DO $$ BEGIN
  ALTER TABLE public.zone_postal_rules
    ADD CONSTRAINT zone_postal_rules_code_ck CHECK (
      code ~ '^[ABCEGHJ-NPRSTVXY][0-9][ABCEGHJ-NPRSTV-Z]([0-9][ABCEGHJ-NPRSTV-Z][0-9])?$'
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE public.zone_postal_rules
    ADD CONSTRAINT zone_postal_rules_len_ck CHECK (
      (length(code) = 3 AND "codeType" = 'FSA'::"ZoneCodeType") OR
      (length(code) = 6 AND "codeType" = 'FULL'::"ZoneCodeType")
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- One drawn shape per zone.
DO $$ BEGIN
  ALTER TABLE public.zone_map_shapes
    ADD CONSTRAINT "zone_map_shapes_zoneId_key" UNIQUE ("zoneId");
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL;
END $$;

/* ------------------------------------------------------------------ RLS */

-- Enabled with no policies, like every other application table: it shuts the
-- PostgREST door the public key opens. The backend connects as postgres,
-- which bypasses RLS, so the app is unaffected.
ALTER TABLE public.zone_lists                ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.zones                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.zone_postal_rules         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.zone_map_shapes           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rate_cards                ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.route_rates               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rate_card_services        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.freight_items             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.additional_services       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_documents           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_document_signatures ENABLE ROW LEVEL SECURITY;

/* -------------------------------------------------------------- buckets */

-- Created here so a new project no longer needs them made by hand. All
-- private: object paths are guessable and reads go through signed URLs. The
-- limits back up the checks the API already makes (magic bytes, multer
-- sizes); they are not the only line of defence.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('pod',              'pod',              false, 10485760,
     ARRAY['image/jpeg', 'image/png', 'image/webp']),
  ('order-docs',       'order-docs',       false, 10485760,
     ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp']),
  ('chat-attachments', 'chat-attachments', false, 5242880, NULL),
  ('driver-docs',      'driver-docs',      false, NULL, NULL)
ON CONFLICT (id) DO UPDATE SET
  public             = false,
  file_size_limit    = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;
