-- No walk-in: every order belongs to a real, existing customer, so the
-- free-text consignments."customerName" (added by the retired walkIn.sql) goes.
-- Apply only AFTER the code that stops reading and writing it is deployed:
-- this file is opt-in, run by `npm run db:removeWalkIn` and skipped by every
-- other db:* script (see applyConstraints.ts).
-- Schema only and idempotent; no data statements. The legacy WLK "Walk-in"
-- client row is deactivated from the Clients page, not here (README §4.12).

ALTER TABLE public.consignments DROP COLUMN IF EXISTS "customerName";
