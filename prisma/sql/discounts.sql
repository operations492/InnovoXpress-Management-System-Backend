-- Discount % on the TOTAL (after tax) for quotes and invoices. Additive:
-- existing rows read 0, so every existing number is unchanged. Must be applied
-- before deploying the backend that reads these columns.
--
-- Percentage only: 0–100 with at most two decimals (numeric(5,2) holds the
-- precision, the CHECK holds the range). discountAmount is the money the
-- percentage took off, stored to the cent like every other total.
--
-- Idempotent and additive only: no DROP, no data changes. A constant DEFAULT
-- on ADD COLUMN is a catalogue-only change (no table rewrite), and the CHECK
-- validates against rows that all read 0.

ALTER TABLE public.quotes   ADD COLUMN IF NOT EXISTS "discountPct"    numeric(5,2)  NOT NULL DEFAULT 0;
ALTER TABLE public.quotes   ADD COLUMN IF NOT EXISTS "discountAmount" numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS "discountPct"    numeric(5,2)  NOT NULL DEFAULT 0;
ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS "discountAmount" numeric(12,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'quotes_discount_pct_range') THEN
    ALTER TABLE public.quotes
      ADD CONSTRAINT quotes_discount_pct_range
      CHECK ("discountPct" >= 0 AND "discountPct" <= 100);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_discount_pct_range') THEN
    ALTER TABLE public.invoices
      ADD CONSTRAINT invoices_discount_pct_range
      CHECK ("discountPct" >= 0 AND "discountPct" <= 100);
  END IF;
END
$$;
