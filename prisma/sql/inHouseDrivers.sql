-- ---------------------------------------------------------------------------
-- inHouseDrivers.sql: two flags for the Drivers page.
--
-- 1. drivers."inHouse": our own driver, not an outside one. The phone app shows
--    the vehicle inspection form to in-house drivers only.
--
-- 2. users."defaultPassword": this login still has the default password
--    (src/constants/drivers.ts). The backend writes it wherever it writes a
--    password, so the console can say who still has to change it.
--
-- The run that adds the second column also marks the logins that have the default
-- password today. Later runs must not: by then the backend keeps the flag itself.
-- It only READS auth.users, and does nothing where Supabase Auth or pgcrypto does
-- not exist.
--
-- Mirrored in schema.prisma (Driver.inHouse, User.defaultPassword).
-- Additive and idempotent.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  ids text[];
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'defaultPassword'
  ) THEN
    RETURN;
  END IF;

  -- Found before the column is added: checking a bcrypt hash is slow on purpose, and
  -- the ALTER locks users, which every request reads.
  IF to_regclass('auth.users') IS NOT NULL
     AND to_regprocedure('extensions.crypt(text,text)') IS NOT NULL THEN
    SELECT array_agg(u.id) INTO ids
      FROM public.users u
      JOIN auth.users a ON a.id::text = u.id::text
     WHERE u.role = 'driver'
       -- CASE, so that crypt() never sees an empty or foreign hash, which it refuses.
       AND CASE WHEN a.encrypted_password LIKE '$2%'
                THEN a.encrypted_password = extensions.crypt('test1234', a.encrypted_password)
           END;
  END IF;

  ALTER TABLE public.users ADD COLUMN "defaultPassword" boolean NOT NULL DEFAULT false;
  UPDATE public.users SET "defaultPassword" = true WHERE id = ANY (ids);
END $$;

-- After the block above, so that drivers is not locked while the hashes are checked.
ALTER TABLE public.drivers ADD COLUMN IF NOT EXISTS "inHouse" boolean NOT NULL DEFAULT false;
