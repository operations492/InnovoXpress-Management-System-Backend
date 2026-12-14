-- Removes the GPS trail. Run only after the backend that no longer writes it is deployed.
-- Deletes GPS history only (where drivers went). Live positions (driver_positions) are untouched.
--
-- Opt-in: runs only via `npm run db:dropTrail` (applyConstraints.ts --drop-trail),
-- never on a routine `npm run db:constraints`. Idempotent and safe to re-run.

-- The prune job first, so it cannot fire against a missing table. Two nested IFs
-- rather than one `AND`: a single condition referencing cron.job is planned as a
-- whole and fails outright on a database without pg_cron.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid)
       FROM cron.job
      WHERE jobname = 'prune-driver-locations';
  END IF;
END $$;

DROP FUNCTION IF EXISTS public.prune_driver_locations();

-- No CASCADE: if something unexpectedly depends on this table the drop must fail
-- loudly rather than silently take the dependant with it.
DROP TABLE IF EXISTS public.driver_locations;
