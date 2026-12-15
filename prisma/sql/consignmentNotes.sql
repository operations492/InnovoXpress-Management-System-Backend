-- ---------------------------------------------------------------------------
-- consignmentNotes.sql — the Ops Log: internal, signed, timestamped notes per
-- consignment (Phase 1).
--
-- Why: operators need one place to record what happened on an order — a call
-- with the customer, an exception on the road, a cancellation the customer
-- asked for — signed by whoever wrote it and stamped with the order's status
-- and driver at that moment. Visible to operators and admins only; drivers get
-- 403 on every notes route and no note text ever reaches a driver payload.
--
-- A note never changes an order's status. There is no CANCELLED status and
-- none may be added: a CANCELLATION note that "stands" (not withdrawn, not
-- retracted) makes the API refuse assignment and the alerts sweep ignore the
-- order, and that is all. At most one cancellation stands per order (partial
-- unique index below).
--
-- Append-only. After the insert, the only legal write is filling ONE empty
-- close-out group, once, completely:
--   resolved*  (resolvedAt, resolvedByUserId, resolvedByName, resolution)
--   withdrawn* (withdrawnAt, withdrawnByUserId, withdrawnByName, withdrawReason)
--   retracted* (retractedAt, retractedByUserId, retractedByName, retractReason)
-- Every other column is frozen and a filled group is never edited or cleared.
-- A BEFORE UPDATE trigger refuses anything else with insufficient_privilege.
--
-- No DELETE or TRUNCATE guard, on purpose: the FK is ON DELETE CASCADE because
-- seed and test cleanup remove consignments wholesale (deleteMany / TRUNCATE
-- ... CASCADE) and must take their notes with them. The application has no
-- order delete, so in normal running a note is never removed. ON UPDATE
-- CASCADE is Prisma's default; consignment ids are cuids and never change (if
-- one did, the append-only guard would refuse the cascaded update).
--
-- Realtime: an AFTER INSERT OR UPDATE trigger reuses
-- public.map_broadcast_task_items() from map.sql, which reads
-- NEW."consignmentId" and sends {id, op} on dispatch:tasks — an invalidation
-- only, so no note text, author or contact ever rides the shared topic.
--
-- Additive and idempotent: one table, CHECKs, three indexes, two triggers.
-- Run after map.sql (needs map_broadcast_task_items) — last in applyConstraints.
-- ---------------------------------------------------------------------------

-- ------------------------------------------------------------------ table
CREATE TABLE IF NOT EXISTS public.consignment_notes (
  "id"                TEXT                        NOT NULL,
  "consignmentId"     TEXT                        NOT NULL,
  "kind"              TEXT                        NOT NULL DEFAULT 'NOTE',
  "body"              TEXT                        NOT NULL,
  "contactName"       TEXT,
  "contactChannel"    TEXT,
  "statusAtWrite"     public."ConsignmentStatus"  NOT NULL,
  "driverIdAtWrite"   TEXT,
  "driverNameAtWrite" TEXT,
  "needsAction"       BOOLEAN                     NOT NULL DEFAULT false,
  "authorUserId"      TEXT                        NOT NULL,
  "authorName"        TEXT                        NOT NULL,
  "authorRole"        TEXT                        NOT NULL,
  "createdAt"         TIMESTAMP(3)                NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt"        TIMESTAMP(3),
  "resolvedByUserId"  TEXT,
  "resolvedByName"    TEXT,
  "resolution"        TEXT,
  "withdrawnAt"       TIMESTAMP(3),
  "withdrawnByUserId" TEXT,
  "withdrawnByName"   TEXT,
  "withdrawReason"    TEXT,
  "retractedAt"       TIMESTAMP(3),
  "retractedByUserId" TEXT,
  "retractedByName"   TEXT,
  "retractReason"     TEXT,
  CONSTRAINT "consignment_notes_pkey" PRIMARY KEY ("id")
);

-- ------------------------------------------------------------ foreign key
DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_consignmentId_fkey" FOREIGN KEY ("consignmentId")
  REFERENCES public.consignments("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------- CHECKs
DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_kind_check" CHECK (
  "kind" IN ('NOTE','CUSTOMER','EXCEPTION','CANCELLATION'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_body_check" CHECK (
  char_length(btrim("body")) BETWEEN 1 AND 2000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_contact_name_check" CHECK (
  "contactName" IS NULL OR char_length("contactName") <= 120);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_contact_channel_check" CHECK (
  "contactChannel" IS NULL OR "contactChannel" IN ('PHONE','EMAIL','PORTAL','IN_PERSON','OTHER'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_author_role_check" CHECK (
  "authorRole" IN ('operator','admin'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A cancellation must say who asked and how.
DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_cancellation_contact_check" CHECK (
  "kind" <> 'CANCELLATION' OR ("contactName" IS NOT NULL AND "contactChannel" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- An exception is always something someone has to act on.
DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_exception_needs_action_check" CHECK (
  "kind" <> 'EXCEPTION' OR "needsAction");
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Only an action can be marked done.
DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_resolved_needs_action_check" CHECK (
  "resolvedAt" IS NULL OR "needsAction");
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Only a cancellation can be withdrawn ("Reinstate" in the console).
DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_withdrawn_cancellation_check" CHECK (
  "withdrawnAt" IS NULL OR "kind" = 'CANCELLATION');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Each close-out group is all-null or all-set: no half-signed close-out.
DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_resolved_group_check" CHECK (
  num_nulls("resolvedAt", "resolvedByUserId", "resolvedByName", "resolution") IN (0, 4));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_withdrawn_group_check" CHECK (
  num_nulls("withdrawnAt", "withdrawnByUserId", "withdrawnByName", "withdrawReason") IN (0, 4));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE public.consignment_notes ADD CONSTRAINT "consignment_notes_retracted_group_check" CHECK (
  num_nulls("retractedAt", "retractedByUserId", "retractedByName", "retractReason") IN (0, 4));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- --------------------------------------------------------------- indexes
-- The thread read: one order's notes, newest first. Same name Prisma gives
-- @@index([consignmentId, createdAt]).
CREATE INDEX IF NOT EXISTS "consignment_notes_consignmentId_createdAt_idx"
  ON public.consignment_notes ("consignmentId", "createdAt");

-- At most one standing cancellation per order. A second concurrent insert
-- fails with 23505, which the service maps to 409 CANCELLATION_ON_FILE. Also
-- what the assignment guard and the alerts sweep look up.
CREATE UNIQUE INDEX IF NOT EXISTS "consignment_notes_one_standing_cancellation"
  ON public.consignment_notes ("consignmentId")
  WHERE "kind" = 'CANCELLATION' AND "withdrawnAt" IS NULL AND "retractedAt" IS NULL;

-- Open actions, for the list's per-row counts and the opsFlag=open filter.
CREATE INDEX IF NOT EXISTS "consignment_notes_open_actions_idx"
  ON public.consignment_notes ("consignmentId")
  WHERE "needsAction" AND "resolvedAt" IS NULL AND "retractedAt" IS NULL;

-- ----------------------------------------------------------- append-only
-- Pinned to an empty search_path like every trigger function here; everything
-- it calls (to_jsonb, num_nulls, the jsonb - text[] operator) is pg_catalog.
-- Comparing the rows as jsonb minus the close-out keys means a column added
-- later is frozen by default rather than silently editable.
CREATE OR REPLACE FUNCTION public.consignment_notes_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  closeout CONSTANT text[] := ARRAY[
    'resolvedAt',  'resolvedByUserId',  'resolvedByName',  'resolution',
    'withdrawnAt', 'withdrawnByUserId', 'withdrawnByName', 'withdrawReason',
    'retractedAt', 'retractedByUserId', 'retractedByName', 'retractReason'
  ];
BEGIN
  -- 1. Nothing outside the three close-out groups may change.
  IF (to_jsonb(NEW) - closeout) IS DISTINCT FROM (to_jsonb(OLD) - closeout) THEN
    RAISE EXCEPTION 'consignment_notes is append-only'
      USING ERRCODE = 'insufficient_privilege',
            DETAIL  = 'Only an empty close-out group (resolved, withdrawn, retracted) may be filled.';
  END IF;

  -- 2. Each group is either untouched, or goes from all-null to all-set.
  IF ROW(NEW."resolvedAt", NEW."resolvedByUserId", NEW."resolvedByName", NEW."resolution")
       IS DISTINCT FROM ROW(OLD."resolvedAt", OLD."resolvedByUserId", OLD."resolvedByName", OLD."resolution")
     AND NOT (num_nulls(OLD."resolvedAt", OLD."resolvedByUserId", OLD."resolvedByName", OLD."resolution") = 4
              AND num_nulls(NEW."resolvedAt", NEW."resolvedByUserId", NEW."resolvedByName", NEW."resolution") = 0) THEN
    RAISE EXCEPTION 'consignment_notes is append-only'
      USING ERRCODE = 'insufficient_privilege',
            DETAIL  = 'The resolved close-out can be filled once and never edited or cleared.';
  END IF;

  IF ROW(NEW."withdrawnAt", NEW."withdrawnByUserId", NEW."withdrawnByName", NEW."withdrawReason")
       IS DISTINCT FROM ROW(OLD."withdrawnAt", OLD."withdrawnByUserId", OLD."withdrawnByName", OLD."withdrawReason")
     AND NOT (num_nulls(OLD."withdrawnAt", OLD."withdrawnByUserId", OLD."withdrawnByName", OLD."withdrawReason") = 4
              AND num_nulls(NEW."withdrawnAt", NEW."withdrawnByUserId", NEW."withdrawnByName", NEW."withdrawReason") = 0) THEN
    RAISE EXCEPTION 'consignment_notes is append-only'
      USING ERRCODE = 'insufficient_privilege',
            DETAIL  = 'The withdrawn close-out can be filled once and never edited or cleared.';
  END IF;

  IF ROW(NEW."retractedAt", NEW."retractedByUserId", NEW."retractedByName", NEW."retractReason")
       IS DISTINCT FROM ROW(OLD."retractedAt", OLD."retractedByUserId", OLD."retractedByName", OLD."retractReason")
     AND NOT (num_nulls(OLD."retractedAt", OLD."retractedByUserId", OLD."retractedByName", OLD."retractReason") = 4
              AND num_nulls(NEW."retractedAt", NEW."retractedByUserId", NEW."retractedByName", NEW."retractReason") = 0) THEN
    RAISE EXCEPTION 'consignment_notes is append-only'
      USING ERRCODE = 'insufficient_privilege',
            DETAIL  = 'The retracted close-out can be filled once and never edited or cleared.';
  END IF;

  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION public.consignment_notes_append_only() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS consignment_notes_append_only ON public.consignment_notes;
CREATE TRIGGER consignment_notes_append_only
  BEFORE UPDATE ON public.consignment_notes
  FOR EACH ROW EXECUTE FUNCTION public.consignment_notes_append_only();

-- -------------------------------------------------------------- realtime
-- Reuses map.sql's item broadcaster: it reads NEW."consignmentId" and sends
-- {id, op: 'upsert'} on dispatch:tasks. Consoles refetch the order (and its
-- Ops Log); the note itself never travels on the shared topic.
DROP TRIGGER IF EXISTS consignment_notes_changed ON public.consignment_notes;
CREATE TRIGGER consignment_notes_changed
  AFTER INSERT OR UPDATE ON public.consignment_notes
  FOR EACH ROW EXECUTE FUNCTION public.map_broadcast_task_items();

-- -------------------------------------------------------------- security
-- Same lockdown as every application table: RLS on, no policies, no grants.
-- The backend connects as postgres and bypasses RLS; anon/authenticated get
-- nothing, so PostgREST cannot read a note with the public key.
ALTER TABLE public.consignment_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.consignment_notes FROM anon, authenticated;
