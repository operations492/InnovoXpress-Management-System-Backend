-- Run once against the database after `prisma db push` / `prisma migrate deploy`.
-- Safe to re-run: each constraint is dropped first.
--
-- Why this lives in SQL and not in application code: a guard that exists only in
-- the service layer disappears the moment anyone writes through the Supabase SQL
-- editor, a seed script, or a future worker.

-- A driver and the status must agree. An order is UNASSIGNED if and only if it
-- has no driver, so "assigned but driverless" and "unassigned but has a driver"
-- are both unrepresentable. FAILED and CANCELLED are exempt: they keep the
-- driver they had, and an order nobody was assigned to can be cancelled too.
-- (Both values come from orderStatuses.sql, which runs first.)
ALTER TABLE consignments DROP CONSTRAINT IF EXISTS consignments_driver_status_agree;
ALTER TABLE consignments ADD CONSTRAINT consignments_driver_status_agree
  CHECK (status IN ('FAILED', 'CANCELLED') OR ("driverId" IS NULL) = (status = 'UNASSIGNED'));

-- Quantities are positive.
ALTER TABLE items DROP CONSTRAINT IF EXISTS items_qty_positive;
ALTER TABLE items ADD CONSTRAINT items_qty_positive
  CHECK (qty >= 1);

-- Weight, when supplied, is never negative.
ALTER TABLE items DROP CONSTRAINT IF EXISTS items_weight_non_negative;
ALTER TABLE items ADD CONSTRAINT items_weight_non_negative
  CHECK ("weightLb" IS NULL OR "weightLb" >= 0);

-- Dimensions, when given, are positive; a zero-length box is a data-entry error.
ALTER TABLE items DROP CONSTRAINT IF EXISTS items_dimensions_positive;
ALTER TABLE items ADD CONSTRAINT items_dimensions_positive
  CHECK (
    ("lengthIn" IS NULL OR "lengthIn" > 0) AND
    ("widthIn"  IS NULL OR "widthIn"  > 0) AND
    ("heightIn" IS NULL OR "heightIn" > 0)
  );

-- The four planning windows, all NOT NULL, all ordered.
--
-- Three rules rather than one: each window must not close before it opens, and
-- the delivery deadline cannot fall before collection is even permitted to
-- start. No NULL guards, because the columns are mandatory — the console always
-- sends four values and the pickers cannot be cleared.
ALTER TABLE consignments DROP CONSTRAINT IF EXISTS consignments_window_ordered;

ALTER TABLE consignments DROP CONSTRAINT IF EXISTS consignments_pickup_window_ordered;
ALTER TABLE consignments ADD CONSTRAINT consignments_pickup_window_ordered
  CHECK ("pickupBefore" >= "pickupAfter");

ALTER TABLE consignments DROP CONSTRAINT IF EXISTS consignments_deliver_window_ordered;
ALTER TABLE consignments ADD CONSTRAINT consignments_deliver_window_ordered
  CHECK ("deliverBefore" >= "deliverAfter");

ALTER TABLE consignments DROP CONSTRAINT IF EXISTS consignments_windows_sequential;
ALTER TABLE consignments ADD CONSTRAINT consignments_windows_sequential
  CHECK ("deliverBefore" >= "pickupAfter");

-- Address text (city / province / postal code) is deliberately unconstrained.
-- The console fills it from the geocoder and lets the operator overrule it; the
-- coordinate is what the system routes on, so a CHECK here would only block a
-- dispatcher who knows better than TomTom does.

-- ---------------------------------------------------------------------------
-- Lock the public schema down (Supabase)
-- ---------------------------------------------------------------------------
-- Supabase exposes every table in the `public` schema through PostgREST, which
-- accepts the anon/publishable key — a key that is public by design and ships in
-- any frontend bundle. Without this block, all consignment, client and user data
-- is readable and writable by anyone who knows the project URL.
--
-- This app does not use PostgREST, Supabase Auth, or RLS-based authorization:
-- everything goes through the Express backend as the `postgres` role, which has
-- rolbypassrls = true. So enabling RLS with NO policies is a total deny for
-- outside clients and a complete no-op for us.
--
-- Supabase's linter will report these tables as "RLS enabled, no policy" at INFO
-- level. That is the intended state here, not an oversight.

ALTER TABLE clients            ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_levels     ENABLE ROW LEVEL SECURITY;
ALTER TABLE drivers            ENABLE ROW LEVEL SECURITY;
ALTER TABLE users              ENABLE ROW LEVEL SECURITY;
ALTER TABLE consignments       ENABLE ROW LEVEL SECURITY;
ALTER TABLE items              ENABLE ROW LEVEL SECURITY;
ALTER TABLE proofs_of_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracking_events    ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_counters     ENABLE ROW LEVEL SECURITY;

-- Defence in depth: even if RLS were later switched off on some table by
-- accident, the PostgREST roles hold no privileges on it at all.
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;

-- Same treatment for anything created in this schema later.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- GPS trail — REMOVED
-- ---------------------------------------------------------------------------
-- The append-only trail (driver_locations), its prune_driver_locations()
-- function and the 'prune-driver-locations' pg_cron job are gone. Nothing here
-- references them any more, so this file re-runs cleanly before and after the
-- table is dropped. The drop itself is opt-in: `npm run db:dropTrail`
-- (prisma/sql/dropDriverLocations.sql), run only once the backend that no longer
-- writes the trail is deployed. Live positions (driver_positions) are unaffected.

-- Still needed: the unschedule of 'reset-driver-shifts' below reads cron.job.
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- ---------------------------------------------------------------------------
-- Clock everyone off overnight
-- ---------------------------------------------------------------------------
-- Closing forgotten shifts — NO LONGER SCHEDULED.
--
-- This used to run every night at 04:00 (pg_cron) and clock off every driver
-- still on shift. It was removed on purpose: shifts now end only when the
-- driver clocks off (or an admin deactivates them), so a driver who forgets to
-- clock off stays on shift, and assignable, until they do. The schedule is
-- removed below so re-running this file can never bring it back.
--
-- The function is kept as a manual tool: `SELECT reset_driver_shifts();` closes
-- every open shift at each driver's last GPS ping, if that is ever wanted.

-- The close time is stamped here too, so an auto-closed shift is still a shift
-- with two ends. 04:00 is a fiction — nobody stopped working then — so prefer the
-- driver's last GPS ping, which is the last moment we have evidence they were
-- actually out there, and fall back to now() for a driver who reported nothing
-- this shift. The ping is the live row in driver_positions (its device fix time,
-- "recordedAt"); there is no GPS history table any more.
--
-- `shiftStartedAt` is left alone: clearing it would leave a close time with no
-- matching open time, which cannot answer "how long was that shift?".
--
-- Written UTC-explicitly because these columns are `timestamp` without time zone
-- and Prisma stores UTC wall-clock in them; a bare now() would depend on the
-- session TimeZone.
CREATE OR REPLACE FUNCTION reset_driver_shifts()
RETURNS void
LANGUAGE sql
-- Empty search_path with every name qualified: the linter flags a mutable one,
-- and a cron job running as `postgres` is exactly where resolution should not
-- depend on whoever's session settings happen to apply.
SET search_path = ''
AS $$
  UPDATE public.drivers d
  SET "onShift" = false,
      "shiftEndedAt" = COALESCE(
        (SELECT p."recordedAt"
           FROM public.driver_positions p
          WHERE p."driverId" = d.id
            AND p."recordedAt" >= COALESCE(d."shiftStartedAt", now() AT TIME ZONE 'utc' - interval '1 day')),
        now() AT TIME ZONE 'utc'
      ),
      "updatedAt" = now() AT TIME ZONE 'utc'
  WHERE d."onShift" = true;
$$;

-- Removed on purpose (see above). Unschedule rather than schedule, idempotently:
-- a database that still has the job loses it, one that never had it is unchanged.
SELECT cron.unschedule(jobid)
  FROM cron.job
 WHERE jobname = 'reset-driver-shifts';
