-- ---------------------------------------------------------------------------
-- quotes.sql — saved price estimates ("quotes") and the immutable price log.
--
-- Why: operators price phone enquiries and orders from the customer's rate card,
-- may change any value with a reason, and the invoice later prices a quoted job
-- from the quote's final values. Every quote save, every changed value and
-- every invoice-line price switch is written to price_log, which nobody can
-- edit or delete: a trigger refuses UPDATE, DELETE and TRUNCATE.
--
-- Additive and idempotent: a sequence, four tables, indexes, constraints, a
-- trigger, and nullable columns on invoice_lines / invoice_price_lines.
-- Nothing here touches consignments, so no dispatch broadcast fires.
-- ---------------------------------------------------------------------------

CREATE SEQUENCE IF NOT EXISTS public.quote_ref_seq AS BIGINT START WITH 1 INCREMENT BY 1;

-- ---------------------------------------------------------------- quotes
CREATE TABLE IF NOT EXISTS public.quotes (
  "id"                    TEXT             NOT NULL,
  "ref"                   TEXT             NOT NULL,
  "version"               INTEGER          NOT NULL,
  "isCurrent"             BOOLEAN          NOT NULL DEFAULT true,
  "consignmentId"         TEXT,
  "fromQuickQuote"        BOOLEAN          NOT NULL DEFAULT false,
  "sourceQuoteId"         TEXT,
  "clientId"              TEXT,
  "clientName"            TEXT             NOT NULL,
  "clientCode"            TEXT             NOT NULL,
  "taxExempt"             BOOLEAN          NOT NULL DEFAULT false,
  "serviceLevelId"        TEXT,
  "serviceLevelName"      TEXT             NOT NULL,
  "pickupLine1"           TEXT             NOT NULL,
  "pickupCity"            TEXT             NOT NULL,
  "pickupProvince"        TEXT,
  "pickupPostcode"        TEXT,
  "pickupLat"             DOUBLE PRECISION NOT NULL,
  "pickupLng"             DOUBLE PRECISION NOT NULL,
  "dropLine1"             TEXT             NOT NULL,
  "dropCity"              TEXT             NOT NULL,
  "dropProvince"          TEXT,
  "dropPostcode"          TEXT             NOT NULL,
  "dropLat"               DOUBLE PRECISION NOT NULL,
  "dropLng"               DOUBLE PRECISION NOT NULL,
  "pickupAfter"           TIMESTAMP(3),
  "deliverBefore"         TIMESTAMP(3),
  "distanceKm"            DECIMAL(10,2)    NOT NULL,
  "distanceM"             INTEGER,
  "distanceSource"        TEXT             NOT NULL,
  "distanceNote"          TEXT,
  "match"                 TEXT             NOT NULL,
  "matchReason"           TEXT,
  "matchMessage"          TEXT,
  "pricedOn"              DATE             NOT NULL,
  "rateCardId"            TEXT,
  "rateCardName"          TEXT,
  "zoneListName"          TEXT,
  "zoneId"                TEXT,
  "zoneName"              TEXT,
  "zoneMatched"           TEXT,
  "zoneVia"               TEXT,
  "routeRateId"           TEXT,
  "cardBase"              DECIMAL(12,2),
  "cardFreeKm"            DECIMAL(8,2),
  "cardRatePerKm"         DECIMAL(12,4),
  "cardFreeWaitMinutes"   INTEGER,
  "cardWaitRatePerMinute" DECIMAL(12,4),
  "cardLevyPct"           DECIMAL(5,2),
  "base"                  DECIMAL(12,2)    NOT NULL,
  "freeKm"                DECIMAL(8,2)     NOT NULL,
  "ratePerKm"             DECIMAL(12,4)    NOT NULL,
  "freeWaitMinutes"       INTEGER          NOT NULL,
  "waitRatePerMinute"     DECIMAL(12,4)    NOT NULL,
  "levyPct"               DECIMAL(5,2)     NOT NULL,
  "afterHoursSuggested"   BOOLEAN,
  "afterHoursIncluded"    BOOLEAN          NOT NULL DEFAULT false,
  "afterHoursInside"      BOOLEAN,
  "afterHoursNote"        TEXT,
  "taxPct"                DECIMAL(5,2)     NOT NULL,
  "currency"              TEXT             NOT NULL DEFAULT 'CAD',
  "cardBaseAmount"        DECIMAL(12,2),
  "cardDistanceAmount"    DECIMAL(12,2),
  "cardServiceAmount"     DECIMAL(12,2),
  "cardLevyAmount"        DECIMAL(12,2),
  "cardSubTotal"          DECIMAL(12,2),
  "cardTaxAmount"         DECIMAL(12,2),
  "cardTotal"             DECIMAL(12,2),
  "baseAmount"            DECIMAL(12,2)    NOT NULL,
  "distanceAmount"        DECIMAL(12,2)    NOT NULL,
  "serviceAmount"         DECIMAL(12,2)    NOT NULL,
  "levyAmount"            DECIMAL(12,2)    NOT NULL,
  "subTotal"              DECIMAL(12,2)    NOT NULL,
  "taxAmount"             DECIMAL(12,2)    NOT NULL,
  "total"                 DECIMAL(12,2)    NOT NULL,
  "inputsKey"             TEXT             NOT NULL,
  "calcHash"              TEXT             NOT NULL,
  "warnings"              TEXT[]           NOT NULL DEFAULT '{}',
  "createdById"           TEXT,
  "createdByName"         TEXT,
  "createdByEmail"        TEXT             NOT NULL,
  "createdAt"             TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "quotes_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_ref_format_check" CHECK ("ref" ~ '^Q-[0-9]{6,}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_version_check" CHECK ("version" >= 1);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_distance_check" CHECK (
  "distanceSource" IN ('GOOGLE','TYPED') AND "distanceKm" >= 0
  AND ("distanceSource" = 'TYPED' OR "distanceM" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_match_check" CHECK (
  ("match" = 'MATCHED' AND "matchReason" IS NULL)
  OR ("match" = 'NO_MATCH' AND "matchMessage" IS NOT NULL AND "matchReason" IN
      ('NO_CARD','CARD_NOT_IN_FORCE','INVALID_POSTCODE','POSTCODE_NOT_IN_ZONE','NO_RATE_FOR_LEVEL')));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Only NOT-NULL-forever columns here: FK columns are SET NULL on delete and must stay out.
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_card_values_check" CHECK (
  "match" = 'NO_MATCH' OR (
    "cardBase" IS NOT NULL AND "cardFreeKm" IS NOT NULL AND "cardRatePerKm" IS NOT NULL
    AND "cardFreeWaitMinutes" IS NOT NULL AND "cardWaitRatePerMinute" IS NOT NULL
    AND "cardLevyPct" IS NOT NULL AND "cardTotal" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_values_check" CHECK (
  "base" >= 0 AND "freeKm" >= 0 AND "ratePerKm" >= 0 AND "freeWaitMinutes" >= 0
  AND "waitRatePerMinute" >= 0 AND "levyPct" BETWEEN 0 AND 100 AND "taxPct" BETWEEN 0 AND 100);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_after_hours_check" CHECK (
  NOT "afterHoursIncluded" OR ("pickupAfter" IS NOT NULL AND "deliverBefore" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_zone_via_check" CHECK (
  "zoneVia" IS NULL OR "zoneVia" IN ('FULL','FSA'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_consignmentId_fkey" FOREIGN KEY ("consignmentId")
  REFERENCES public.consignments("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_sourceQuoteId_fkey" FOREIGN KEY ("sourceQuoteId")
  REFERENCES public.quotes("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_clientId_fkey" FOREIGN KEY ("clientId")
  REFERENCES public.clients("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_serviceLevelId_fkey" FOREIGN KEY ("serviceLevelId")
  REFERENCES public.service_levels("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_rateCardId_fkey" FOREIGN KEY ("rateCardId")
  REFERENCES public.rate_cards("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_routeRateId_fkey" FOREIGN KEY ("routeRateId")
  REFERENCES public.route_rates("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_zoneId_fkey" FOREIGN KEY ("zoneId")
  REFERENCES public.zones("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- SET NULL, not RESTRICT: deleting a user account must stay possible; name+email are snapshotted.
DO $$ BEGIN ALTER TABLE public.quotes ADD CONSTRAINT "quotes_createdById_fkey" FOREIGN KEY ("createdById")
  REFERENCES public.users("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "quotes_ref_version_key" ON public.quotes ("ref", "version");
CREATE UNIQUE INDEX IF NOT EXISTS "quotes_one_current_per_ref" ON public.quotes ("ref") WHERE "isCurrent";
CREATE UNIQUE INDEX IF NOT EXISTS "quotes_one_current_per_consignment" ON public.quotes ("consignmentId")
  WHERE "isCurrent" AND "consignmentId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "quotes_consignmentId_createdAt_idx" ON public.quotes ("consignmentId", "createdAt");
CREATE INDEX IF NOT EXISTS "quotes_createdAt_idx" ON public.quotes ("createdAt");
CREATE INDEX IF NOT EXISTS "quotes_clientId_createdAt_idx" ON public.quotes ("clientId", "createdAt");
CREATE INDEX IF NOT EXISTS "quotes_sourceQuoteId_idx" ON public.quotes ("sourceQuoteId");
CREATE INDEX IF NOT EXISTS "quotes_current_no_match_idx" ON public.quotes ("createdAt")
  WHERE "isCurrent" AND "match" = 'NO_MATCH';

-- ------------------------------------------------------- quote_services
CREATE TABLE IF NOT EXISTS public.quote_services (
  "id"                  TEXT          NOT NULL,
  "quoteId"             TEXT          NOT NULL,
  "additionalServiceId" TEXT,
  "name"                TEXT          NOT NULL,
  "isAfterHours"        BOOLEAN       NOT NULL DEFAULT false,
  "cardPrice"           DECIMAL(12,2) NOT NULL,
  "cardSource"          TEXT          NOT NULL,
  "price"               DECIMAL(12,2) NOT NULL,
  "sortOrder"           INTEGER       NOT NULL DEFAULT 0,
  CONSTRAINT "quote_services_pkey" PRIMARY KEY ("id")
);
DO $$ BEGIN ALTER TABLE public.quote_services ADD CONSTRAINT "quote_services_values_check" CHECK (
  "cardSource" IN ('CARD','STANDARD','NONE') AND "cardPrice" >= 0 AND "price" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quote_services ADD CONSTRAINT "quote_services_quoteId_fkey" FOREIGN KEY ("quoteId")
  REFERENCES public.quotes("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quote_services ADD CONSTRAINT "quote_services_additionalServiceId_fkey"
  FOREIGN KEY ("additionalServiceId") REFERENCES public.additional_services("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "quote_services_quoteId_additionalServiceId_key"
  ON public.quote_services ("quoteId", "additionalServiceId");
CREATE INDEX IF NOT EXISTS "quote_services_quoteId_sortOrder_idx" ON public.quote_services ("quoteId", "sortOrder");

-- -------------------------------------------------------- quote_changes
CREATE TABLE IF NOT EXISTS public.quote_changes (
  "id"        TEXT          NOT NULL,
  "quoteId"   TEXT          NOT NULL,
  "field"     TEXT          NOT NULL,
  "label"     TEXT          NOT NULL,
  "fromValue" TEXT,
  "toValue"   TEXT          NOT NULL,
  "reason"    TEXT          NOT NULL,
  "automatic" BOOLEAN       NOT NULL DEFAULT false,
  "impact"    DECIMAL(12,2),
  "sortOrder" INTEGER       NOT NULL DEFAULT 0,
  CONSTRAINT "quote_changes_pkey" PRIMARY KEY ("id")
);
DO $$ BEGIN ALTER TABLE public.quote_changes ADD CONSTRAINT "quote_changes_reason_check" CHECK (length(btrim("reason")) >= 3);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.quote_changes ADD CONSTRAINT "quote_changes_quoteId_fkey" FOREIGN KEY ("quoteId")
  REFERENCES public.quotes("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "quote_changes_quoteId_field_key" ON public.quote_changes ("quoteId", "field");

-- ------------------------------------------------------------ price_log
-- No foreign keys on purpose: the log must outlive anything it mentions.
CREATE TABLE IF NOT EXISTS public.price_log (
  "id"            TEXT          NOT NULL,
  "at"            TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "event"         TEXT          NOT NULL,
  "actorUserId"   TEXT,
  "actorName"     TEXT,
  "actorEmail"    TEXT,
  "quoteId"       TEXT,
  "quoteRef"      TEXT,
  "quoteVersion"  INTEGER,
  "consignmentId" TEXT,
  "orderNo"       TEXT,
  "invoiceId"     TEXT,
  "invoiceNumber" TEXT,
  "invoiceLineId" TEXT,
  "clientId"      TEXT,
  "clientName"    TEXT,
  "field"         TEXT,
  "label"         TEXT,
  "fromValue"     TEXT,
  "toValue"       TEXT,
  "reason"        TEXT,
  "amount"        DECIMAL(12,2),
  "message"       TEXT          NOT NULL,
  CONSTRAINT "price_log_pkey" PRIMARY KEY ("id")
);
DO $$ BEGIN ALTER TABLE public.price_log ADD CONSTRAINT "price_log_event_check" CHECK (
  "event" IN ('QUOTE_SAVED','VALUE_CHANGED','LINE_SOURCE_SWITCHED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS "price_log_consignmentId_at_idx" ON public.price_log ("consignmentId", "at");
CREATE INDEX IF NOT EXISTS "price_log_quoteRef_at_idx" ON public.price_log ("quoteRef", "at");
CREATE INDEX IF NOT EXISTS "price_log_invoiceLineId_at_idx" ON public.price_log ("invoiceLineId", "at");
CREATE INDEX IF NOT EXISTS "price_log_at_idx" ON public.price_log ("at");

CREATE OR REPLACE FUNCTION public.price_log_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'price_log is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
REVOKE ALL ON FUNCTION public.price_log_append_only() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS price_log_no_update_delete ON public.price_log;
CREATE TRIGGER price_log_no_update_delete
  BEFORE UPDATE OR DELETE ON public.price_log
  FOR EACH ROW EXECUTE FUNCTION public.price_log_append_only();
DROP TRIGGER IF EXISTS price_log_no_truncate ON public.price_log;
CREATE TRIGGER price_log_no_truncate
  BEFORE TRUNCATE ON public.price_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.price_log_append_only();

-- ------------------------------------------- invoice lines: price source
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "priceSource"      TEXT NOT NULL DEFAULT 'CARD';
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "quoteId"          TEXT;
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "quoteNote"        TEXT;
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "cardLevyPct"      DECIMAL(5,2);
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "quotedLevyPct"    DECIMAL(5,2);
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "cardGrandTotal"   DECIMAL(12,2);
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "quotedGrandTotal" DECIMAL(12,2);
-- Each side's free waiting minutes, so switching the waiting row also switches
-- the free minutes behind "charged minutes" (invoice_lines.freeWaitMinutes).
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "cardFreeWaitMinutes"   INTEGER;
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "quotedFreeWaitMinutes" INTEGER;
DO $$ BEGIN ALTER TABLE public.invoice_lines ADD CONSTRAINT "invoice_lines_price_source_check" CHECK (
  "priceSource" IN ('CARD','QUOTE'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.invoice_lines ADD CONSTRAINT "invoice_lines_quoteId_fkey" FOREIGN KEY ("quoteId")
  REFERENCES public.quotes("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS "invoice_lines_quoteId_idx" ON public.invoice_lines ("quoteId");

ALTER TABLE public.invoice_price_lines ADD COLUMN IF NOT EXISTS "cardAmount"   DECIMAL(12,2);
ALTER TABLE public.invoice_price_lines ADD COLUMN IF NOT EXISTS "quotedAmount" DECIMAL(12,2);
ALTER TABLE public.invoice_price_lines ADD COLUMN IF NOT EXISTS "source"       TEXT;
ALTER TABLE public.invoice_price_lines ADD COLUMN IF NOT EXISTS "reason"       TEXT;
ALTER TABLE public.invoice_price_lines ADD COLUMN IF NOT EXISTS "reasonBy"     TEXT;
-- Each side's working ("30 km, 0 free x 2.5"), restored into "detail" on a switch:
-- the customer PDF parses that formula for base/distance/waiting rows.
ALTER TABLE public.invoice_price_lines ADD COLUMN IF NOT EXISTS "cardDetail"   TEXT;
ALTER TABLE public.invoice_price_lines ADD COLUMN IF NOT EXISTS "quotedDetail" TEXT;
DO $$ BEGIN ALTER TABLE public.invoice_price_lines ADD CONSTRAINT "invoice_price_lines_source_check" CHECK (
  "source" IS NULL OR "source" IN ('CARD','QUOTE'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- The "N price changes" count: quoted rows that carry a change reason.
CREATE INDEX IF NOT EXISTS "invoice_price_lines_changed_idx" ON public.invoice_price_lines ("invoiceLineId")
  WHERE "source" = 'QUOTE' AND "reason" IS NOT NULL;

-- ------------------------------------------------------------- security
-- Enabled with no policies, like every other application table. The backend
-- connects as postgres and bypasses RLS; anon/authenticated get nothing.
ALTER TABLE public.quotes         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quote_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quote_changes  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_log      ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.quotes, public.quote_services, public.quote_changes, public.price_log FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.quote_ref_seq FROM anon, authenticated;
