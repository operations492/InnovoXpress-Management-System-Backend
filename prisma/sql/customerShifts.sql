-- Customer shifts: a driver works a whole shift at a customer (Dynacare) and the
-- customer is invoiced for the hours, not for orders. README §4.21.
--
-- Additive, and safe to run again. Needs btree_gist (financeGuards.sql) and the
-- `ops:alerts` topic policy (alerts.sql), so it runs after both.
--
-- This is NOT drivers."onShift" (clocked in on the phone). Nothing here reads or
-- writes that column.

-- ---------------------------------------------------------------- customers

ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS "billByHours" boolean NOT NULL DEFAULT false;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS "shiftHourlyRate" numeric(12, 2);

DO $$ BEGIN
  ALTER TABLE public.clients ADD CONSTRAINT "clients_shiftHourlyRate_check"
    CHECK ("shiftHourlyRate" IS NULL OR "shiftHourlyRate" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ------------------------------------------------------------------- shifts

CREATE TABLE IF NOT EXISTS public.customer_shifts (
  "id"                 TEXT             NOT NULL,
  "clientId"           TEXT             NOT NULL,
  "driverId"           TEXT             NOT NULL,
  "origin"             TEXT             NOT NULL,
  "status"             TEXT             NOT NULL,
  "plannedStartAt"     TIMESTAMP(3),
  "expiresAt"          TIMESTAMP(3),
  "note"               TEXT,

  "requestedAt"        TIMESTAMP(3)     NOT NULL,
  "requestedByUserId"  TEXT             NOT NULL,
  "requestedByName"    TEXT             NOT NULL,
  -- The operator who stands behind the shift: asked for it, approved it, or added it.
  "approvedAt"         TIMESTAMP(3),
  "approvedByUserId"   TEXT,
  "approvedByName"     TEXT,
  -- When the driver was allowed to start: on accepting, or on being approved.
  "readyAt"            TIMESTAMP(3),

  -- startedAt / endedAt are billed. The Tapped pair is what the phone said, and a
  -- correction never changes it.
  "startedAt"          TIMESTAMP(3),
  "startTappedAt"      TIMESTAMP(3),
  "startedBy"          TEXT,
  "startedByName"      TEXT,
  "startLat"           DOUBLE PRECISION,
  "startLng"           DOUBLE PRECISION,
  "startAccuracyM"     DOUBLE PRECISION,
  "startFixAt"         TIMESTAMP(3),

  "endedAt"            TIMESTAMP(3),
  "endTappedAt"        TIMESTAMP(3),
  "endedBy"            TEXT,
  "endedByName"        TEXT,
  "endLat"             DOUBLE PRECISION,
  "endLng"             DOUBLE PRECISION,
  "endAccuracyM"       DOUBLE PRECISION,
  "endFixAt"           TIMESTAMP(3),

  "breakSeconds"       INTEGER          NOT NULL DEFAULT 0,

  "correctedAt"        TIMESTAMP(3),
  "correctedByName"    TEXT,
  "correctReason"      TEXT,

  "closedAt"           TIMESTAMP(3),
  "closedBy"           TEXT,
  "closedByName"       TEXT,
  "closeReason"        TEXT,

  "issueAt"            TIMESTAMP(3),
  "issueFrom"          TEXT,
  "issueText"          TEXT,
  "issueResolvedAt"    TIMESTAMP(3),
  "issueResolvedByName" TEXT,
  "issueResolution"    TEXT,

  "remindedAt"         TIMESTAMP(3),
  -- Kept by the trigger on invoice_shift_lines below, never by hand.
  "onInvoice"          BOOLEAN          NOT NULL DEFAULT false,
  -- Every change adds one. A write names the version it was decided on, so of two
  -- people acting at once the first counts and the second is told.
  "version"            INTEGER          NOT NULL DEFAULT 1,
  "createdAt"          TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_shifts_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN ALTER TABLE public.customer_shifts ADD CONSTRAINT "customer_shifts_clientId_fkey"
  FOREIGN KEY ("clientId") REFERENCES public.clients("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.customer_shifts ADD CONSTRAINT "customer_shifts_driverId_fkey"
  FOREIGN KEY ("driverId") REFERENCES public.drivers("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.customer_shifts ADD CONSTRAINT "customer_shifts_origin_check"
  CHECK ("origin" IN ('DISPATCH', 'DRIVER', 'MANUAL'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.customer_shifts ADD CONSTRAINT "customer_shifts_status_check"
  CHECK ("status" IN ('ASKED', 'WAITING', 'READY', 'RUNNING', 'ENDED',
                      'DECLINED', 'REFUSED', 'CANCELLED', 'EXPIRED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A status and its times can never disagree.
DO $$ BEGIN ALTER TABLE public.customer_shifts ADD CONSTRAINT "customer_shifts_times_check" CHECK (
  CASE
    WHEN "status" = 'RUNNING' THEN "startedAt" IS NOT NULL AND "endedAt" IS NULL
    WHEN "status" = 'ENDED' THEN "startedAt" IS NOT NULL AND "endedAt" IS NOT NULL
    WHEN "status" IN ('ASKED', 'WAITING', 'READY') THEN "startedAt" IS NULL AND "endedAt" IS NULL
    ELSE "endedAt" IS NULL OR "startedAt" IS NOT NULL
  END
  AND ("endedAt" IS NULL OR "endedAt" >= "startedAt"));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.customer_shifts ADD CONSTRAINT "customer_shifts_break_check" CHECK (
  "breakSeconds" >= 0
  AND ("endedAt" IS NULL OR "breakSeconds" <= EXTRACT(EPOCH FROM ("endedAt" - "startedAt"))));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.customer_shifts ADD CONSTRAINT "customer_shifts_points_check" CHECK (
  num_nulls("startLat", "startLng") IN (0, 2) AND num_nulls("endLat", "endLng") IN (0, 2));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- One driver cannot be in two places: worked times of one driver never overlap.
-- A running shift has no end yet, so its range is open and reaches past any later one.
DO $$ BEGIN ALTER TABLE public.customer_shifts ADD CONSTRAINT "customer_shifts_no_overlap"
  EXCLUDE USING gist ("driverId" WITH =, tsrange("startedAt", "endedAt") WITH &&)
  WHERE ("status" IN ('RUNNING', 'ENDED'));
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL; END $$;

-- One open shift per driver. Also the index every live read uses: it only ever
-- holds the few shifts that are open now, however long the history grows.
CREATE UNIQUE INDEX IF NOT EXISTS "customer_shifts_one_open_per_driver"
  ON public.customer_shifts ("driverId")
  WHERE "status" IN ('ASKED', 'WAITING', 'READY', 'RUNNING');

CREATE INDEX IF NOT EXISTS "customer_shifts_open_issue_idx"
  ON public.customer_shifts ("issueAt")
  WHERE "issueAt" IS NOT NULL AND "issueResolvedAt" IS NULL;

-- The list of past shifts, newest first, read a page at a time.
CREATE INDEX IF NOT EXISTS "customer_shifts_history_idx"
  ON public.customer_shifts ((COALESCE("startedAt", "plannedStartAt", "requestedAt")) DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "customer_shifts_driverId_requestedAt_idx"
  ON public.customer_shifts ("driverId", "requestedAt" DESC);

CREATE INDEX IF NOT EXISTS "customer_shifts_clientId_idx"
  ON public.customer_shifts ("clientId");

-- What an invoice can still be given.
CREATE INDEX IF NOT EXISTS "customer_shifts_to_bill_idx"
  ON public.customer_shifts ("clientId", "startedAt")
  WHERE "status" = 'ENDED' AND NOT "onInvoice";

-- ------------------------------------------------------------------ history

CREATE TABLE IF NOT EXISTS public.customer_shift_events (
  "id"          TEXT          NOT NULL,
  "shiftId"     TEXT          NOT NULL,
  "at"          TIMESTAMP(3)  NOT NULL,
  "kind"        TEXT          NOT NULL,
  "actorUserId" TEXT,
  "actorName"   TEXT          NOT NULL,
  "actorRole"   TEXT          NOT NULL,
  "reason"      TEXT,
  "before"      JSONB,
  "after"       JSONB,
  CONSTRAINT "customer_shift_events_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN ALTER TABLE public.customer_shift_events ADD CONSTRAINT "customer_shift_events_shiftId_fkey"
  FOREIGN KEY ("shiftId") REFERENCES public.customer_shifts("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "customer_shift_events_shiftId_at_idx"
  ON public.customer_shift_events ("shiftId", "at");

-- "What happened in the last minutes", for the pop-ups.
CREATE INDEX IF NOT EXISTS "customer_shift_events_at_idx"
  ON public.customer_shift_events ("at");

-- Written once, never changed. No DELETE guard, as in consignment_notes: clearing
-- test data removes a shift together with its history.
CREATE OR REPLACE FUNCTION public.customer_shift_events_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
BEGIN
  RAISE EXCEPTION 'customer_shift_events is append-only'
    USING ERRCODE = 'insufficient_privilege';
END;
$fn$;
REVOKE ALL ON FUNCTION public.customer_shift_events_append_only() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS customer_shift_events_append_only ON public.customer_shift_events;
CREATE TRIGGER customer_shift_events_append_only
  BEFORE UPDATE ON public.customer_shift_events
  FOR EACH ROW EXECUTE FUNCTION public.customer_shift_events_append_only();

-- ----------------------------------------------------------------- invoices

ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS "shiftTotal" numeric(12, 2) NOT NULL DEFAULT 0;

-- A table of its own: an invoice_lines row must have an order, and a shift has none.
-- Driver, times and places are copied, so an approved invoice never changes by itself.
CREATE TABLE IF NOT EXISTS public.invoice_shift_lines (
  "id"             TEXT              NOT NULL,
  "invoiceId"      TEXT              NOT NULL,
  "shiftId"        TEXT              NOT NULL,
  "driverName"     TEXT              NOT NULL,
  "startedAt"      TIMESTAMP(3)      NOT NULL,
  "endedAt"        TIMESTAMP(3)      NOT NULL,
  "startLat"       DOUBLE PRECISION,
  "startLng"       DOUBLE PRECISION,
  "endLat"         DOUBLE PRECISION,
  "endLng"         DOUBLE PRECISION,
  "workedSeconds"  INTEGER           NOT NULL,
  "breakSeconds"   INTEGER           NOT NULL DEFAULT 0,
  "billedSeconds"  INTEGER           NOT NULL,
  "hourlyRate"     NUMERIC(12, 2),
  "amount"         NUMERIC(12, 2)    NOT NULL DEFAULT 0,
  "taxPct"         NUMERIC(5, 2)     NOT NULL DEFAULT 0,
  "taxAmount"      NUMERIC(12, 2)    NOT NULL DEFAULT 0,
  "grandTotal"     NUMERIC(12, 2)    NOT NULL DEFAULT 0,
  "editedAt"       TIMESTAMP(3),
  "editedByName"   TEXT,
  "editReason"     TEXT,
  "createdAt"      TIMESTAMP(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "invoice_shift_lines_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN ALTER TABLE public.invoice_shift_lines ADD CONSTRAINT "invoice_shift_lines_invoiceId_fkey"
  FOREIGN KEY ("invoiceId") REFERENCES public.invoices("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.invoice_shift_lines ADD CONSTRAINT "invoice_shift_lines_shiftId_fkey"
  FOREIGN KEY ("shiftId") REFERENCES public.customer_shifts("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.invoice_shift_lines ADD CONSTRAINT "invoice_shift_lines_amounts_check" CHECK (
  "workedSeconds" >= 0 AND "breakSeconds" >= 0 AND "billedSeconds" >= 0
  AND ("hourlyRate" IS NULL OR "hourlyRate" >= 0));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A shift is billed once.
CREATE UNIQUE INDEX IF NOT EXISTS "invoice_shift_lines_shiftId_key"
  ON public.invoice_shift_lines ("shiftId");
CREATE INDEX IF NOT EXISTS "invoice_shift_lines_invoiceId_idx"
  ON public.invoice_shift_lines ("invoiceId");

-- customer_shifts."onInvoice" follows the lines, whichever way one appears or goes
-- (a deleted invoice takes its lines along). Changing the shift row, and its version,
-- is also what makes a correction that was under way at that moment fail.
CREATE OR REPLACE FUNCTION public.invoice_shift_lines_mark()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
BEGIN
  UPDATE public.customer_shifts s
     SET "onInvoice" = (TG_OP = 'INSERT'),
         "version"   = s."version" + 1,
         "updatedAt" = now() AT TIME ZONE 'utc'
    FROM changed_lines c
   WHERE s."id" = c."shiftId";
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.invoice_shift_lines_mark() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER invoice_shift_lines_mark_ins
AFTER INSERT ON public.invoice_shift_lines
REFERENCING NEW TABLE AS changed_lines
FOR EACH STATEMENT EXECUTE FUNCTION public.invoice_shift_lines_mark();

CREATE OR REPLACE TRIGGER invoice_shift_lines_mark_del
AFTER DELETE ON public.invoice_shift_lines
REFERENCING OLD TABLE AS changed_lines
FOR EACH STATEMENT EXECUTE FUNCTION public.invoice_shift_lines_mark();

-- ----------------------------------------------------------------- realtime

-- One small message per statement on the operators' topic: which shifts to read
-- again, never what changed. alerts.sql decides who may listen.
CREATE OR REPLACE FUNCTION public.customer_shifts_broadcast()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  ids text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(n."id") INTO ids FROM new_shifts n;
  ELSE
    SELECT array_agg(n."id") INTO ids
      FROM new_shifts n JOIN old_shifts o ON o."id" = n."id"
     WHERE n."version" <> o."version";
  END IF;

  IF ids IS NULL THEN RETURN NULL; END IF;

  PERFORM realtime.send(
    jsonb_build_object('id', ids[1], 'op', lower(TG_OP), 'ids', to_jsonb(ids[1:200])),
    'shifts.changed',
    'ops:alerts',
    true
  );
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.customer_shifts_broadcast() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER customer_shifts_broadcast_ins
AFTER INSERT ON public.customer_shifts
REFERENCING NEW TABLE AS new_shifts
FOR EACH STATEMENT EXECUTE FUNCTION public.customer_shifts_broadcast();

CREATE OR REPLACE TRIGGER customer_shifts_broadcast_upd
AFTER UPDATE ON public.customer_shifts
REFERENCING OLD TABLE AS old_shifts NEW TABLE AS new_shifts
FOR EACH STATEMENT EXECUTE FUNCTION public.customer_shifts_broadcast();

-- ----------------------------------------------------------------- security

-- RLS on, no policies, no grants: only the API reads these, as the table owner.
ALTER TABLE public.customer_shifts       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_shift_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_shift_lines   ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_shifts, public.customer_shift_events, public.invoice_shift_lines
  FROM anon, authenticated;
