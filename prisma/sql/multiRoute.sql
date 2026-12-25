-- ---------------------------------------------------------------------------
-- Several numbered routes per driver.
--
-- "routeNo" is 1, 2, 3... for each driver on each "routeDate" (the business
-- calendar day the route was made). A number is never reused, so cancelling
-- Route 2 leaves Route 3 as Route 3. Both are null only on a route written by a
-- backend from before this file; running it again numbers those.
-- "meetDeadlines" is how the route was planned. Older routes ignored delivery
-- times, so they get false.
-- "firstSentAt" is the first Send and never moves. "sentAt" moves on every
-- Resend, so it cannot say which route a phone has been working on.
--
-- Safe to run twice. The first ALTER locks the table until the end, so no stop
-- can join a route between the look at its stops and the closing of it.
-- COMPLETED comes from orderStatuses.sql.
-- ---------------------------------------------------------------------------
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "routeNo"       integer;
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "routeDate"     date;
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "meetDeadlines" boolean NOT NULL DEFAULT false;
ALTER TABLE public.routes ADD COLUMN IF NOT EXISTS "firstSentAt"   timestamp(3);

-- One live route per driver is no longer the rule. It is gone from routes.sql too:
-- that file runs earlier and would fail on a driver with two live routes.
DROP INDEX IF EXISTS public.routes_one_active_per_driver;

-- A finished route used to stay ACTIVE until the next one replaced it. Nothing
-- replaces a route any more, so close them here, or an old one stays first in line.
-- "updatedAt" of a completed route is read as the time it was finished: today's stay
-- on the phone until the end of the day.
UPDATE public.routes r
SET status = (CASE WHEN done.stops > 0 THEN 'COMPLETED' ELSE 'SUPERSEDED' END)::public."RouteStatus",
    "updatedAt" = GREATEST(r."updatedAt", done.at)
FROM (
  SELECT x.id,
         count(*) FILTER (WHERE c.status = 'DELIVERED') AS stops,
         max(c."deliveredAt") FILTER (WHERE c.status = 'DELIVERED') AS at
  FROM public.routes x
  LEFT JOIN public.route_stops s ON s."routeId" = x.id
  LEFT JOIN public.consignments c ON c.id = s."consignmentId" AND c."driverId" = x."driverId"
  WHERE x.status = 'ACTIVE'
  GROUP BY x.id
  HAVING count(*) FILTER (WHERE c.status NOT IN ('DELIVERED', 'FAILED', 'CANCELLED')) = 0
) done
WHERE done.id = r.id;

UPDATE public.routes SET "firstSentAt" = "sentAt"
WHERE "firstSentAt" IS NULL AND "sentAt" IS NOT NULL;

-- Superseded routes are never shown, so they keep no number. The day is read in
-- the default BUSINESS_TIME_ZONE; createdAt is stored in UTC.
WITH todo AS (
  SELECT id, "driverId", "createdAt",
         (("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Toronto')::date AS day
  FROM public.routes
  WHERE "routeNo" IS NULL AND status <> 'SUPERSEDED'
), numbered AS (
  SELECT t.id, t.day,
         COALESCE((SELECT max(x."routeNo") FROM public.routes x
                   WHERE x."driverId" = t."driverId" AND x."routeDate" = t.day), 0)
         + row_number() OVER (PARTITION BY t."driverId", t.day ORDER BY t."createdAt", t.id) AS no
  FROM todo t
)
UPDATE public.routes r
SET "routeNo" = n.no, "routeDate" = n.day
FROM numbered n
WHERE n.id = r.id;

CREATE UNIQUE INDEX IF NOT EXISTS "routes_driverId_routeDate_routeNo_key"
  ON public.routes ("driverId", "routeDate", "routeNo");
