-- Saved route line and sent snapshot: the line and km/time are stored when
-- calculated, so reading a route never calls Google; sentStops is the order
-- last sent to the driver. Additive and nullable.
--
-- calculatedVersion is the route's optimistic-concurrency version the stored
-- line and totals (plannedDistanceM / plannedDurationS) were calculated for, and
-- calculatedAt when. plannedLine is that calculation's road line as
-- [[lat,lng],...]. sentStops is [{consignmentId,lat,lng}] in the order last
-- sent to the driver's app.
--
-- Idempotent and additive only: no DROP, no data changes. A nullable ADD
-- COLUMN with no DEFAULT is a catalogue-only change (no table rewrite).

ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "calculatedVersion" integer;
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "calculatedAt"      timestamp(3);
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "plannedLine"       jsonb;
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "sentStops"         jsonb;
