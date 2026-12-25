-- ============================================================================
-- Operator alerts, Phase 1 (src/modules/alerts).
--
-- Additive only: three new tables, one trigger on the new `alerts` table and
-- one Realtime read policy. Nothing that already exists is altered.
-- Re-runnable: applyConstraints.ts applies every file on each run, so every
-- statement here is idempotent.
--
-- No foreign keys to consignments / drivers, on purpose: `npm run seed` and the
-- test helpers clear those tables, and a reference from here would make a
-- TRUNCATE of them fail. An alert whose order is gone simply stops being wanted
-- and the next sweep resolves it.
--
-- Mirrored in schema.prisma (models Alert, AlertEvent, AlertEngineState) so
-- `prisma db push` never wants to drop these tables. The CHECKs and the partial
-- unique index live only here, like the other partial indexes in this folder.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.alerts (
  "id"             text         NOT NULL,
  "rule"           text         NOT NULL,
  "severity"       text         NOT NULL,
  "status"         text         NOT NULL DEFAULT 'OPEN',
  "consignmentId"  text,
  "driverId"       text,
  "dedupKey"       text         NOT NULL,
  "facts"          jsonb        NOT NULL,
  "openedAt"       timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "notifiedAt"     timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claimedById"    text,
  "claimedAt"      timestamp(3),
  "snoozedUntil"   timestamp(3),
  "resolvedAt"     timestamp(3),
  "resolution"     text,
  "resolvedById"   text,
  "resolutionNote" text,
  "lateMinutes"    integer,
  "updatedAt"      timestamp(3) NOT NULL,
  CONSTRAINT "alerts_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN
  ALTER TABLE public.alerts ADD CONSTRAINT alerts_severity_check
    CHECK ("severity" IN ('WARNING', 'CRITICAL'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.alerts ADD CONSTRAINT alerts_status_check
    CHECK ("status" IN ('OPEN', 'CLAIMED', 'SNOOZED', 'RESOLVED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.alerts ADD CONSTRAINT alerts_resolution_check
    CHECK ("resolution" IS NULL OR "resolution" IN ('AUTO', 'SUPERSEDED', 'DISMISSED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Resolved exactly when it carries a resolution time and kind.
DO $$ BEGIN
  ALTER TABLE public.alerts ADD CONSTRAINT alerts_resolved_agree
    CHECK (("status" = 'RESOLVED') = ("resolvedAt" IS NOT NULL AND "resolution" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A claim names who; a snooze says until when.
DO $$ BEGIN
  ALTER TABLE public.alerts ADD CONSTRAINT alerts_claim_agree
    CHECK ("status" <> 'CLAIMED' OR "claimedById" IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.alerts ADD CONSTRAINT alerts_snooze_agree
    CHECK ("status" <> 'SNOOZED' OR "snoozedUntil" IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- One live alert per situation. Resolved rows keep their key for history and
-- for "dismissed stays dismissed", so the uniqueness is partial.
CREATE UNIQUE INDEX IF NOT EXISTS alerts_open_dedup_key
  ON public.alerts ("dedupKey") WHERE "status" <> 'RESOLVED';

CREATE INDEX IF NOT EXISTS "alerts_status_idx"        ON public.alerts ("status");
CREATE INDEX IF NOT EXISTS "alerts_dedupKey_idx"      ON public.alerts ("dedupKey");
CREATE INDEX IF NOT EXISTS "alerts_consignmentId_idx" ON public.alerts ("consignmentId");
CREATE INDEX IF NOT EXISTS "alerts_driverId_idx"      ON public.alerts ("driverId");
CREATE INDEX IF NOT EXISTS "alerts_resolvedAt_idx"    ON public.alerts ("resolvedAt");

-- ---------------------------------------------------------------------------
-- What happened to each alert, for the order's Task History. Append-only by
-- convention (the API only ever inserts).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.alert_events (
  "id"            text         NOT NULL,
  "alertId"       text         NOT NULL,
  "consignmentId" text,
  "kind"          text         NOT NULL,
  "actorUserId"   text,
  "actorName"     text,
  "note"          text,
  "at"            timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "alert_events_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN
  ALTER TABLE public.alert_events ADD CONSTRAINT "alert_events_alertId_fkey"
    FOREIGN KEY ("alertId") REFERENCES public.alerts ("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.alert_events ADD CONSTRAINT alert_events_kind_check
    CHECK ("kind" IN ('OPENED', 'ESCALATED', 'CLAIMED', 'SNOOZED', 'REOPENED', 'DISMISSED', 'RESOLVED'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "alert_events_alertId_idx"          ON public.alert_events ("alertId");
CREATE INDEX IF NOT EXISTS "alert_events_consignmentId_at_idx" ON public.alert_events ("consignmentId", "at");

-- ---------------------------------------------------------------------------
-- The checker's heartbeat: one row. The console shows "alerts not checked
-- since …" when lastRunAt falls behind, so a stopped checker is never silent.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.alert_engine_state (
  "id"        integer      NOT NULL DEFAULT 1,
  "lastRunAt" timestamp(3),
  "lastError" text,
  "updatedAt" timestamp(3) NOT NULL,
  CONSTRAINT "alert_engine_state_pkey" PRIMARY KEY ("id"),
  CONSTRAINT alert_engine_state_single_row CHECK ("id" = 1)
);

INSERT INTO public.alert_engine_state ("id", "updatedAt")
VALUES (1, now() AT TIME ZONE 'utc')
ON CONFLICT ("id") DO NOTHING;

-- Same lockdown as every application table: RLS on, no policies, no grants.
ALTER TABLE public.alerts             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alert_events       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alert_engine_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.alerts, public.alert_events, public.alert_engine_state FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- Realtime: `ops:alerts` carries { id, op } only — an invalidation, never data,
-- like dispatch:tasks. The console refetches GET /api/alerts on each event and
-- keeps a slow poll underneath, because realtime.send is best-effort.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.alerts_broadcast()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
BEGIN
  PERFORM realtime.send(
    jsonb_build_object('id', NEW.id, 'op', lower(TG_OP)),
    'alerts.changed',
    'ops:alerts',
    true
  );
  RETURN NULL;
END;
$fn$;

REVOKE ALL ON FUNCTION public.alerts_broadcast() FROM PUBLIC;

CREATE OR REPLACE TRIGGER alerts_broadcast_ins
AFTER INSERT ON public.alerts
FOR EACH ROW EXECUTE FUNCTION public.alerts_broadcast();

-- Split from the insert trigger because a WHEN that reads OLD is invalid on
-- INSERT. updatedAt is excluded so a write that changed nothing stays quiet.
CREATE OR REPLACE TRIGGER alerts_broadcast_upd
AFTER UPDATE ON public.alerts
FOR EACH ROW
WHEN (to_jsonb(OLD) - 'updatedAt' IS DISTINCT FROM to_jsonb(NEW) - 'updatedAt')
EXECUTE FUNCTION public.alerts_broadcast();

-- Operators and admins may listen; drivers may not. is_ops_user() comes from map.sql.
DROP POLICY IF EXISTS "ops alerts read" ON realtime.messages;
CREATE POLICY "ops alerts read" ON realtime.messages
FOR SELECT TO authenticated
USING (
  realtime.messages.extension = 'broadcast'
  AND realtime.topic() = 'ops:alerts'
  AND public.is_ops_user()
);

-- ---------------------------------------------------------------------------
-- GET /api/alerts/updates reads the day's proofs by time. In schema.prisma too.
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS "proofs_of_delivery_capturedAt_idx"
  ON public.proofs_of_delivery ("capturedAt");
