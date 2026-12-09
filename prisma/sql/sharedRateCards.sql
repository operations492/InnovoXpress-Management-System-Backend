-- ---------------------------------------------------------------------
-- Shared rate cards, the Generic card, and card revisions
-- ---------------------------------------------------------------------
--
-- A rate card used to belong to exactly one customer (rate_cards."clientId").
-- It is now a price book that any number of customers can share, through the
-- link table rate_card_clients. One card - the Generic card - has no customers
-- at all: it prices any job that the customer's own card cannot.
--
-- What this file does, in order:
--   (a) creates rate_card_clients (RLS on, no policies, like every app table);
--   (b) moves each card's old "clientId" into a link, then drops the column
--       together with the old per-card overlap constraint and index;
--   (c) makes rate_cards."zoneListId" optional and adds "isGeneric" and
--       revision, with at most one Generic card;
--   (d) keeps each link's copy of the card's validFrom / validTo / active in
--       step with the card, and refuses links to the Generic card;
--   (e) one ACTIVE card per customer per day: an exclusion constraint on the
--       link table (it replaces financeGuards.sql's rate_cards_no_overlap);
--   (f) the Generic card cannot be deleted and the flag can never be flipped;
--   (g) bumps rate_cards.revision whenever the card's prices could change, so
--       an invoice line can say "the card changed since this was priced";
--   (h) invoice_lines gains the card revision and each side's terms;
--   (i) seeds the Generic card and its own zone list, once.
--
-- Idempotent: every step is guarded, so applyConstraints can re-run it every
-- time. applyConstraints sends the whole file as one multi-statement query,
-- which Postgres runs as one implicit transaction - all or nothing.
--
-- Needs btree_gist (created by financeGuards.sql, in schema extensions) for
-- the "clientId" WITH = part of the exclusion constraint.
--
-- Caveat: row triggers do not fire on TRUNCATE. A seed that truncates
-- rate_cards removes the Generic card too; re-run this file (npm run
-- db:constraints) afterwards to seed it again.

/* ------------------------------------------------- (a) the link table */

CREATE TABLE IF NOT EXISTS public.rate_card_clients (
  "rateCardId" text         NOT NULL,
  "clientId"   text         NOT NULL,
  -- Copies of the card's own values, written only by the triggers in (d).
  "validFrom"  date,
  "validTo"    date,
  active       boolean      NOT NULL DEFAULT true,
  "createdAt"  timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT rate_card_clients_pkey PRIMARY KEY ("rateCardId", "clientId"),
  CONSTRAINT "rate_card_clients_rateCardId_fkey" FOREIGN KEY ("rateCardId")
    REFERENCES public.rate_cards (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "rate_card_clients_clientId_fkey" FOREIGN KEY ("clientId")
    REFERENCES public.clients (id) ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "rate_card_clients_clientId_idx"
  ON public.rate_card_clients ("clientId");

-- Enabled with no policies: it shuts the PostgREST door the public key opens.
-- The backend connects as postgres, which bypasses RLS.
ALTER TABLE public.rate_card_clients ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rate_card_clients FROM anon, authenticated;

/* ------------------------- (b) move rate_cards."clientId" into the links */

-- Runs once: after it, the column is gone and the block does nothing. The
-- copied links get their dates and active flag from the backfill in (d).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name   = 'rate_cards'
       AND column_name  = 'clientId'
  ) THEN
    INSERT INTO public.rate_card_clients ("rateCardId", "clientId")
    SELECT id, "clientId"
      FROM public.rate_cards
     WHERE "clientId" IS NOT NULL
    ON CONFLICT DO NOTHING;

    ALTER TABLE public.rate_cards DROP CONSTRAINT IF EXISTS rate_cards_no_overlap;
    DROP INDEX IF EXISTS public."rate_cards_clientId_active_idx";
    ALTER TABLE public.rate_cards DROP CONSTRAINT IF EXISTS "rate_cards_clientId_fkey";
    ALTER TABLE public.rate_cards DROP COLUMN "clientId";
  END IF;
END $$;

/* ------------------------------------- (c) zone list, Generic, revision */

-- A card may exist before its zone list is chosen; it then matches nothing.
ALTER TABLE public.rate_cards ALTER COLUMN "zoneListId" DROP NOT NULL;

ALTER TABLE public.rate_cards ADD COLUMN IF NOT EXISTS "isGeneric" boolean NOT NULL DEFAULT false;
ALTER TABLE public.rate_cards ADD COLUMN IF NOT EXISTS revision    integer NOT NULL DEFAULT 1;

-- At most one Generic card: pricing asks for "the" one.
CREATE UNIQUE INDEX IF NOT EXISTS rate_cards_one_generic
  ON public.rate_cards ("isGeneric")
  WHERE "isGeneric";

/* --------------------------------------------- (d) keep the links in step */

-- A link's validFrom / validTo / active are always the card's. Application
-- code inserts just { rateCardId, clientId }; this fills in the rest.
-- FOR SHARE holds the card still until the link commits, so a concurrent
-- change of the card's dates cannot slip past the sync trigger below.
CREATE OR REPLACE FUNCTION public.rate_card_clients_copy_card()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  card record;
BEGIN
  SELECT c."validFrom", c."validTo", c.active, c."isGeneric"
    INTO card
    FROM public.rate_cards c
   WHERE c.id = NEW."rateCardId"
     FOR SHARE;

  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports the missing card
  END IF;

  IF card."isGeneric" THEN
    RAISE EXCEPTION 'The Generic card applies to every customer without a matching card; customers can''t be added to it.';
  END IF;

  NEW."validFrom" := card."validFrom";
  NEW."validTo"   := card."validTo";
  NEW.active      := card.active;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rate_card_clients_copy_card_trg ON public.rate_card_clients;
CREATE TRIGGER rate_card_clients_copy_card_trg
  BEFORE INSERT OR UPDATE ON public.rate_card_clients
  FOR EACH ROW
  EXECUTE FUNCTION public.rate_card_clients_copy_card();

-- When a card's dates or active flag move, its links' copies move with it.
-- If that makes a customer's cards overlap, the exclusion constraint in (e)
-- fails the card update itself (SQLSTATE 23P01).
CREATE OR REPLACE FUNCTION public.rate_cards_sync_client_links()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.rate_card_clients l
     SET "validFrom" = NEW."validFrom",
         "validTo"   = NEW."validTo",
         active      = NEW.active
   WHERE l."rateCardId" = NEW.id;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS rate_cards_sync_client_links_trg ON public.rate_cards;
CREATE TRIGGER rate_cards_sync_client_links_trg
  AFTER UPDATE OF "validFrom", "validTo", active ON public.rate_cards
  FOR EACH ROW
  WHEN ((OLD."validFrom", OLD."validTo", OLD.active)
        IS DISTINCT FROM (NEW."validFrom", NEW."validTo", NEW.active))
  EXECUTE FUNCTION public.rate_cards_sync_client_links();

-- Backfill: the links copied in (b), or any written before these triggers.
UPDATE public.rate_card_clients l
   SET "validFrom" = c."validFrom",
       "validTo"   = c."validTo",
       active      = c.active
  FROM public.rate_cards c
 WHERE c.id = l."rateCardId"
   AND (l."validFrom", l."validTo", l.active)
       IS DISTINCT FROM (c."validFrom", c."validTo", c.active);

/* ------------------- (e) one active card per customer per day, enforced */

-- The service checks first so the admin is told which card is in the way;
-- this is the guarantee behind that message. Violations are SQLSTATE 23P01.
DO $$ BEGIN
  ALTER TABLE public.rate_card_clients
    ADD CONSTRAINT rate_card_clients_no_overlap EXCLUDE USING gist (
      "clientId" WITH =,
      daterange("validFrom", "validTo", '[]') WITH &&
    ) WHERE (active);
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL;
END $$;

/* --------------------------------------------------- (f) Generic guards */

CREATE OR REPLACE FUNCTION public.rate_cards_guard_generic_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD."isGeneric" THEN
    RAISE EXCEPTION 'The Generic rate card can''t be deleted. Deactivate it instead.';
  END IF;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS rate_cards_guard_generic_delete_trg ON public.rate_cards;
CREATE TRIGGER rate_cards_guard_generic_delete_trg
  BEFORE DELETE ON public.rate_cards
  FOR EACH ROW
  EXECUTE FUNCTION public.rate_cards_guard_generic_delete();

-- Neither way: an ordinary card cannot become the Generic card, and the
-- Generic card cannot become an ordinary one (and so gain customers).
CREATE OR REPLACE FUNCTION public.rate_cards_guard_generic_flag()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD."isGeneric" IS DISTINCT FROM NEW."isGeneric" THEN
    RAISE EXCEPTION 'A rate card''s Generic flag can''t be changed.';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rate_cards_guard_generic_flag_trg ON public.rate_cards;
CREATE TRIGGER rate_cards_guard_generic_flag_trg
  BEFORE UPDATE ON public.rate_cards
  FOR EACH ROW
  EXECUTE FUNCTION public.rate_cards_guard_generic_flag();

/* ------------------------------------------------- (g) revision bumps */

-- The card's own pricing columns. Skipped when the revision is already
-- moving in this update (a bump from one of the child triggers below).
CREATE OR REPLACE FUNCTION public.rate_cards_bump_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.revision = OLD.revision
     AND (NEW."levyPct", NEW."zoneListId", NEW."validFrom", NEW."validTo", NEW.active, NEW.currency)
         IS DISTINCT FROM
         (OLD."levyPct", OLD."zoneListId", OLD."validFrom", OLD."validTo", OLD.active, OLD.currency)
  THEN
    NEW.revision := OLD.revision + 1;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS rate_cards_bump_revision_trg ON public.rate_cards;
CREATE TRIGGER rate_cards_bump_revision_trg
  BEFORE UPDATE ON public.rate_cards
  FOR EACH ROW
  EXECUTE FUNCTION public.rate_cards_bump_revision();

-- route_rates and rate_card_services: bump the card(s) the row belongs to.
-- An UPDATE that changed nothing but "updatedAt" (an unchanged re-save) is
-- not a price change and bumps nothing.
CREATE OR REPLACE FUNCTION public.rate_cards_bump_revision_by_card()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.rate_cards SET revision = revision + 1
     WHERE id = NEW."rateCardId";
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.rate_cards SET revision = revision + 1
     WHERE id = OLD."rateCardId";
  ELSE
    IF (to_jsonb(NEW) - 'updatedAt') = (to_jsonb(OLD) - 'updatedAt') THEN
      RETURN NULL;
    END IF;
    UPDATE public.rate_cards SET revision = revision + 1
     WHERE id IN (OLD."rateCardId", NEW."rateCardId");
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS route_rates_bump_card_revision_trg ON public.route_rates;
CREATE TRIGGER route_rates_bump_card_revision_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.route_rates
  FOR EACH ROW
  EXECUTE FUNCTION public.rate_cards_bump_revision_by_card();

DROP TRIGGER IF EXISTS rate_card_services_bump_card_revision_trg ON public.rate_card_services;
CREATE TRIGGER rate_card_services_bump_card_revision_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.rate_card_services
  FOR EACH ROW
  EXECUTE FUNCTION public.rate_cards_bump_revision_by_card();

-- zones and zone_postal_rules: bump every card that uses the zone list.
CREATE OR REPLACE FUNCTION public.rate_cards_bump_revision_by_zone_list()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.rate_cards SET revision = revision + 1
     WHERE "zoneListId" = NEW."zoneListId";
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.rate_cards SET revision = revision + 1
     WHERE "zoneListId" = OLD."zoneListId";
  ELSE
    IF (to_jsonb(NEW) - 'updatedAt') = (to_jsonb(OLD) - 'updatedAt') THEN
      RETURN NULL;
    END IF;
    UPDATE public.rate_cards SET revision = revision + 1
     WHERE "zoneListId" IN (OLD."zoneListId", NEW."zoneListId");
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS zones_bump_card_revision_trg ON public.zones;
CREATE TRIGGER zones_bump_card_revision_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.zones
  FOR EACH ROW
  EXECUTE FUNCTION public.rate_cards_bump_revision_by_zone_list();

DROP TRIGGER IF EXISTS zone_postal_rules_bump_card_revision_trg ON public.zone_postal_rules;
CREATE TRIGGER zone_postal_rules_bump_card_revision_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.zone_postal_rules
  FOR EACH ROW
  EXECUTE FUNCTION public.rate_cards_bump_revision_by_zone_list();

/* --------------------------------------------- (h) invoice line columns */

-- The card revision a line was priced at, and each side's distance and
-- waiting terms (the free waiting minutes already have their own columns).
ALTER TABLE public.invoice_lines
  ADD COLUMN IF NOT EXISTS "cardRevision"            integer,
  ADD COLUMN IF NOT EXISTS "cardFreeKm"              numeric(10, 2),
  ADD COLUMN IF NOT EXISTS "cardRatePerKm"           numeric(12, 4),
  ADD COLUMN IF NOT EXISTS "cardWaitRatePerMinute"   numeric(12, 4),
  ADD COLUMN IF NOT EXISTS "quotedFreeKm"            numeric(10, 2),
  ADD COLUMN IF NOT EXISTS "quotedRatePerKm"         numeric(12, 4),
  ADD COLUMN IF NOT EXISTS "quotedWaitRatePerMinute" numeric(12, 4);

/* ------------------------------------------------- (i) the Generic card */

-- Seeded once, with its own (empty) zone list for the admin to fill in. Only
-- when no Generic card exists, so a renamed or deactivated one is left alone.
-- Timestamps are written in UTC, as Prisma writes them.
DO $$
DECLARE
  list_id   text := gen_random_uuid()::text;
  list_name text := 'Generic';
BEGIN
  IF EXISTS (SELECT 1 FROM public.rate_cards WHERE "isGeneric") THEN
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM public.zone_lists WHERE lower(name) = 'generic') THEN
    list_name := 'Generic zones';
  END IF;

  INSERT INTO public.zone_lists (id, name, description, active, "createdAt", "updatedAt")
  VALUES (
    list_id,
    list_name,
    'Zones for the Generic fallback rate card',
    true,
    now() AT TIME ZONE 'UTC',
    now() AT TIME ZONE 'UTC'
  );

  INSERT INTO public.rate_cards (
    id, name, "zoneListId", "validFrom", "validTo", currency, active,
    "levyPct", "isGeneric", revision, "createdAt", "updatedAt"
  )
  VALUES (
    gen_random_uuid()::text,
    'Generic',
    list_id,
    DATE '2000-01-01',
    DATE '2099-12-31',
    'CAD',
    true,
    0,
    true,
    1,
    now() AT TIME ZONE 'UTC',
    now() AT TIME ZONE 'UTC'
  );
END $$;
