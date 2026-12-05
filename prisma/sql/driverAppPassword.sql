-- A driver's app password, kept so an admin can read it back on the Drivers page.
-- Additive and idempotent. Applied by prisma/applyConstraints.ts after
-- billableDistance.sql.
--
-- Never plaintext: the value is AES-256-GCM sealed by src/utils/secretBox.ts
-- with a key that lives only in the backend's environment, so a copy of the
-- database alone does not reveal any password. Null for staff, and for drivers
-- whose password was set before this existed (an admin generates a new one).

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS "appPasswordEnc" text;
