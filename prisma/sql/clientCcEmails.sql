-- Extra invoice recipients per customer, copied into Cc when an invoice is sent.
-- Additive and idempotent. Applied by prisma/applyConstraints.ts after
-- driverAppPassword.sql. The main recipient stays in the existing "email" column.

ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS "ccEmails" text[] NOT NULL DEFAULT '{}';
