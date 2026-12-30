-- ---------------------------------------------------------------------------
-- dashboard.sql: what GET /api/dashboard needs to stay fast, and the card
-- layout each person saves (src/modules/dashboard).
--
-- 1. Three partial indexes. Delivered and failed orders are history that only
--    grows, while the dashboard wants today's or the newest few. An index that
--    holds nothing but those rows reads them without touching the rest.
--
-- 2. dashboard_layouts: one row per person who changed the default layout. Its
--    own table and not a column on users, so a database without this file never
--    breaks sign-in. It goes with its user.
--
-- Mirrored in schema.prisma (model DashboardLayout). The indexes live only here,
-- like the other partial indexes in this folder.
--
-- Additive and idempotent. Needs only tables that `prisma db push` creates.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------- indexes
-- Delivered today, per customer, and completed per day; and the list those numbers open.
-- That list comes from Prisma, which sends the status as a parameter, and Postgres never
-- matches a parameter with `WHERE status = 'DELIVERED'`. So the status is a column here.
CREATE INDEX IF NOT EXISTS consignments_delivered_at
  ON public.consignments ("deliveredAt", "clientId") INCLUDE (status)
  WHERE "deliveredAt" IS NOT NULL;

-- Each driver's latest delivery.
CREATE INDEX IF NOT EXISTS consignments_driver_delivered_at
  ON public.consignments ("driverId", "deliveredAt" DESC)
  WHERE status = 'DELIVERED';

-- The latest failures. An order has no "failed at" of its own.
CREATE INDEX IF NOT EXISTS tracking_events_failed_at
  ON public.tracking_events ("recordedAt" DESC)
  WHERE "toStatus" = 'FAILED';

-- ------------------------------------------------------------------ table
CREATE TABLE IF NOT EXISTS public.dashboard_layouts (
  "userId"    TEXT         NOT NULL,
  "widgets"   JSONB        NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "dashboard_layouts_pkey" PRIMARY KEY ("userId")
);

DO $$ BEGIN ALTER TABLE public.dashboard_layouts ADD CONSTRAINT "dashboard_layouts_userId_fkey" FOREIGN KEY ("userId")
  REFERENCES public.users("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- -------------------------------------------------------------- security
-- Same lockdown as every application table: RLS on, no policies, no grants.
ALTER TABLE public.dashboard_layouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.dashboard_layouts FROM anon, authenticated;
