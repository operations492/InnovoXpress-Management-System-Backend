-- No longer used: nothing reads or writes this column. It held a sealed copy of
-- a driver's app password so an admin could read it back; the opt-in
-- clearDriverPasswords.sql empties it. The column stays, matching schema.prisma.
-- Additive and idempotent. Applied by prisma/applyConstraints.ts after
-- billableDistance.sql.

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS "appPasswordEnc" text;
