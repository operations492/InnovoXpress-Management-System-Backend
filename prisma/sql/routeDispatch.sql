-- Route dispatch: when a planned route was sent to the driver's app. Additive
-- and nullable; existing routes read as not sent (Draft). Apply before
-- deploying the backend that reads these columns.
--
-- sentAt is when the operator sent it, sentById who sent it (a users id, kept
-- as plain text with no FK, like routes."createdById"), and sentVersion the
-- route's optimistic-concurrency version at that moment, so a route reordered
-- after sending can be told apart from the one the driver received.
--
-- Idempotent and additive only: no DROP, no data changes. A nullable ADD
-- COLUMN with no DEFAULT is a catalogue-only change (no table rewrite).

ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "sentAt"      timestamp(3);
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "sentById"    text;
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "sentVersion" integer;
