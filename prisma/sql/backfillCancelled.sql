-- ---------------------------------------------------------------------------
-- One-time: orders whose customer cancelled before CANCELLED was a status.
--
-- They carry a standing cancellation in the Ops Log but still read Unassigned,
-- Assigned and so on. This gives them the status the note already describes,
-- with a history line, and leaves the note standing so Reinstate still works.
-- Delivered and Failed orders are left alone. Then it takes every cancelled order
-- off the driver's plan and closes a plan with nothing left to do, as cancelling
-- one does now.
--
-- Opt-in (see OPT_IN in applyConstraints.ts): run it only once the backend that
-- knows CANCELLED is live. An older one fails on every list containing the row.
-- Safe to re-run: the second run finds nothing.
-- ---------------------------------------------------------------------------
WITH standing AS (
  SELECT c.id, c.status, c."driverId", n."authorUserId", n."body"
  FROM public.consignments c
  JOIN public.consignment_notes n ON n."consignmentId" = c.id
  WHERE n.kind = 'CANCELLATION' AND n."withdrawnAt" IS NULL AND n."retractedAt" IS NULL
    AND c.status NOT IN ('DELIVERED', 'FAILED', 'CANCELLED')
  FOR UPDATE OF c
), moved AS (
  UPDATE public.consignments c
  SET status = 'CANCELLED', "updatedAt" = (now() AT TIME ZONE 'UTC')
  FROM standing s WHERE c.id = s.id
  RETURNING c.id
)
INSERT INTO public.tracking_events
  (id, "consignmentId", "fromStatus", "toStatus", "driverId", "actorUserId", note, "isOverride", "recordedAt")
SELECT gen_random_uuid()::text, s.id, s.status, 'CANCELLED', s."driverId", s."authorUserId", left(s."body", 500), true,
       (now() AT TIME ZONE 'UTC')
FROM standing s JOIN moved m ON m.id = s.id;

WITH gone AS (
  DELETE FROM public.route_stops s
  USING public.routes r, public.consignments c
  WHERE r.id = s."routeId" AND r.status = 'ACTIVE'
    AND c.id = s."consignmentId" AND c.status = 'CANCELLED'
  RETURNING s.id, s."routeId"
), kept AS (
  SELECT s.id, s."routeId", row_number() OVER (PARTITION BY s."routeId" ORDER BY s.seq) AS seq,
         -- An order that went to another driver is not this route's work.
         CASE WHEN c."driverId" = r."driverId" THEN c.status::text END AS status
  FROM public.route_stops s
  JOIN public.routes r ON r.id = s."routeId"
  JOIN public.consignments c ON c.id = s."consignmentId"
  WHERE s."routeId" IN (SELECT "routeId" FROM gone) AND s.id NOT IN (SELECT id FROM gone)
), renumbered AS (
  UPDATE public.route_stops s SET seq = k.seq
  FROM kept k WHERE s.id = k.id AND s.seq <> k.seq
)
UPDATE public.routes r
SET version = r.version + 1,
    status = CASE
      WHEN r.id IN (SELECT "routeId" FROM kept WHERE status NOT IN ('DELIVERED', 'FAILED')) THEN r.status
      WHEN r.id IN (SELECT "routeId" FROM kept WHERE status = 'DELIVERED') THEN 'COMPLETED'
      -- An empty plan is no plan.
      ELSE 'SUPERSEDED'
    END,
    "updatedAt" = (now() AT TIME ZONE 'UTC')
WHERE r.id IN (SELECT "routeId" FROM gone);

-- And off the copy the phone reads, or reinstating one would put it back there.
UPDATE public.routes r
SET "sentStops" = left_on.stops
FROM (
  SELECT x.id, coalesce(jsonb_agg(e.stop ORDER BY e.n) FILTER (WHERE c.id IS NULL), '[]'::jsonb) AS stops
  FROM (
    SELECT id, "sentStops" FROM public.routes
    WHERE status = 'ACTIVE' AND jsonb_typeof("sentStops") = 'array'
  ) x
  CROSS JOIN LATERAL jsonb_array_elements(x."sentStops") WITH ORDINALITY AS e(stop, n)
  LEFT JOIN public.consignments c ON c.id = e.stop->>'consignmentId' AND c.status = 'CANCELLED'
  GROUP BY x.id
  HAVING count(c.id) > 0
) left_on
WHERE r.id = left_on.id;
