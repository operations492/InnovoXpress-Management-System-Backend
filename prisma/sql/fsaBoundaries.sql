-- ---------------------------------------------------------------------
-- FSA boundary polygons (structure only)
-- ---------------------------------------------------------------------
--
-- Statistics Canada's forward sortation area outlines, read by the zone editor
-- to turn a drawn shape into postal codes (src/modules/zones). PostGIS is not
-- in the Prisma schema, which is why this table never was either, and why a
-- database built from schema.prisma came up without it.
--
-- This creates the empty table only. The rows come from
-- `npx tsx prisma/loadFsaBoundaries.ts path\to\fsa.geojson` (see that file for
-- where the data comes from), or by copying them from a database that has them.
--
-- Additive and idempotent. Requires PostGIS, which Supabase installs into the
-- `extensions` schema.

CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA extensions;

CREATE TABLE IF NOT EXISTS public.fsa_boundaries (
  code      TEXT                                   NOT NULL,
  province  TEXT,
  name      TEXT,
  geom      extensions.geometry(MultiPolygon, 4326) NOT NULL,
  loaded_at TIMESTAMPTZ                            NOT NULL DEFAULT now(),
  CONSTRAINT fsa_boundaries_pkey PRIMARY KEY (code)
);

-- Three characters, a real FSA: no D F I O Q U, and no W or Z in first place.
DO $$ BEGIN
  ALTER TABLE public.fsa_boundaries
    ADD CONSTRAINT fsa_boundaries_code_ck
    CHECK (code ~ '^[ABCEGHJ-NPRSTVXY][0-9][ABCEGHJ-NPRSTV-Z]$');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- "Which FSAs does this drawn shape touch" is a spatial search.
CREATE INDEX IF NOT EXISTS fsa_boundaries_geom_idx
  ON public.fsa_boundaries USING gist (geom);

-- Enabled with no policies, like every other application table.
ALTER TABLE public.fsa_boundaries ENABLE ROW LEVEL SECURITY;
