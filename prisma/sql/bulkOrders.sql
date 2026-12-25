-- ---------------------------------------------------------------------------
-- bulkOrders.sql: orders written in blocks (Excel import, bulk assign,
-- unassign, status, pins).
--
-- 1. consignments."importKey": the retry key of one imported row, so sending
--    the same block again after a lost connection finds the orders it already
--    made instead of creating them twice. NULL for every order not imported.
--
-- 2. One change signal per STATEMENT on consignments and items, in place of the
--    one per row that map.sql used to set up: a block of 100 orders was 100
--    messages plus one per item, and is now two.
--
-- The message on dispatch:tasks stays an invalidation, never data (see the
-- warning at the top of map.sql):
--    one order:  { id, op }                exactly as before
--    several:    { id, op, ids: [...] }    `id` is the first of `ids`
-- `id` is always there because a console opened before this change reads only
-- that, and because realtime.send invents an `id` for a payload without one.
-- A statement over more than 500 orders sends several messages.
--
-- public.map_broadcast_task_items() stays as it is in map.sql: the Ops Log's
-- trigger (consignmentNotes.sql) uses it.
--
-- Additive and idempotent. Run after map.sql, which defines the topic's policy.
-- ---------------------------------------------------------------------------

-- ------------------------------------------------------------- retry key
ALTER TABLE public.consignments ADD COLUMN IF NOT EXISTS "importKey" TEXT;

-- Same name Prisma gives @unique. NULLs are distinct, so ordinary orders are
-- not limited by it.
CREATE UNIQUE INDEX IF NOT EXISTS "consignments_importKey_key"
  ON public.consignments ("importKey");

-- -------------------------------------------------- one signal per statement
-- One function for all six triggers, so the payload has one definition. Each
-- branch names only the transition table its trigger declares; plpgsql plans a
-- statement when it first runs it, so the other branches are never looked at.
CREATE OR REPLACE FUNCTION public.map_broadcast_tasks()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  -- Columns whose change alone is not worth waking every open console:
  -- updatedAt is set by Prisma on every write, and the billable distance is
  -- measured in the background, one order at a time, after the order is saved.
  quiet CONSTANT text[] := ARRAY['updatedAt', 'billableDistanceM'];
  -- Keeps one message around 14 KB, far from any limit of Realtime.
  most  CONSTANT int := 500;
  ids   text[];
  part  text[];
  op    text := 'upsert';
BEGIN
  IF TG_TABLE_NAME = 'items' THEN
    -- Always 'upsert' on the parent order: it still exists, unless its own
    -- deletion took the items along, and that sends a 'delete' as well.
    IF TG_OP = 'DELETE' THEN
      SELECT array_agg(DISTINCT o."consignmentId") INTO ids FROM old_rows o;
    ELSE
      SELECT array_agg(DISTINCT n."consignmentId") INTO ids FROM new_rows n;
    END IF;

  ELSIF TG_OP = 'INSERT' THEN
    SELECT array_agg(n.id ORDER BY n.id) INTO ids FROM new_rows n;

  ELSIF TG_OP = 'DELETE' THEN
    op := 'delete';
    SELECT array_agg(o.id ORDER BY o.id) INTO ids FROM old_rows o;

  ELSE
    -- Only the rows that really changed. EXCEPT, not a join of the two tables on
    -- id: plpgsql keeps the plan it made for the usual one-row update, which for
    -- a join is a nested loop, and 1,000 orders in one statement then take
    -- seconds instead of milliseconds.
    SELECT array_agg(d.id ORDER BY d.id) INTO ids
      FROM (
        SELECT n.id, to_jsonb(n) - quiet FROM new_rows n
        EXCEPT
        SELECT o.id, to_jsonb(o) - quiet FROM old_rows o
      ) AS d (id, changed);
  END IF;

  -- A statement trigger also fires when the statement touched no row: `ids` is
  -- NULL then, and there is nothing to say.
  FOR i IN 1 .. coalesce(cardinality(ids), 0) BY most LOOP
    part := ids[i : i + most - 1];
    PERFORM realtime.send(
      jsonb_build_object('id', part[1], 'op', op)
        || CASE WHEN cardinality(part) > 1
                THEN jsonb_build_object('ids', part)
                ELSE '{}'::jsonb END,
      'map.task.changed',
      'dispatch:tasks',
      true
    );
  END LOOP;
  RETURN NULL;
END;
$fn$;

REVOKE ALL ON FUNCTION public.map_broadcast_tasks() FROM PUBLIC, anon, authenticated;

-- The row triggers this replaces, dropped by name in the same transaction that
-- creates the new ones, so no change goes unannounced in between.
DROP TRIGGER IF EXISTS map_consignments_ins_del ON public.consignments;
DROP TRIGGER IF EXISTS map_consignments_upd     ON public.consignments;
DROP TRIGGER IF EXISTS map_items_changed        ON public.items;
DROP FUNCTION IF EXISTS public.map_broadcast_task();

-- One trigger per event: a trigger with transition tables may name only one.
CREATE OR REPLACE TRIGGER map_consignments_ins_stmt
AFTER INSERT ON public.consignments
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.map_broadcast_tasks();

CREATE OR REPLACE TRIGGER map_consignments_upd_stmt
AFTER UPDATE ON public.consignments
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.map_broadcast_tasks();

CREATE OR REPLACE TRIGGER map_consignments_del_stmt
AFTER DELETE ON public.consignments
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.map_broadcast_tasks();

CREATE OR REPLACE TRIGGER map_items_ins_stmt
AFTER INSERT ON public.items
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.map_broadcast_tasks();

CREATE OR REPLACE TRIGGER map_items_upd_stmt
AFTER UPDATE ON public.items
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.map_broadcast_tasks();

CREATE OR REPLACE TRIGGER map_items_del_stmt
AFTER DELETE ON public.items
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.map_broadcast_tasks();
