-- ---------------------------------------------------------------------------
-- Two more order statuses, FAILED and CANCELLED, and one more route status,
-- COMPLETED.
--
-- First in applyConstraints.ts, in a file of its own: Postgres refuses to USE a
-- new enum value in the transaction that adds it, and each file here is one
-- transaction. constraints.sql, which runs next, names both order statuses.
--
-- Additive and safe to re-run.
-- ---------------------------------------------------------------------------
ALTER TYPE public."ConsignmentStatus" ADD VALUE IF NOT EXISTS 'FAILED';
ALTER TYPE public."ConsignmentStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';
ALTER TYPE public."RouteStatus" ADD VALUE IF NOT EXISTS 'COMPLETED';
