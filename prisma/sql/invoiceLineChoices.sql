-- ---------------------------------------------------------------------------
-- invoiceLineChoices.sql — what an invoice line was told to price from, and the
-- tax rate typed for it.
--
-- Why: an admin may choose which saved version of a job's quote prices its
-- invoice line, or "Rate card" to ignore quotes, and an operator may type a tax
-- % for one line. All three are stored on the line so Reprice, the totals and
-- the PDF keep using the choice instead of falling back to the defaults.
--
--   "pickedQuoteId"  the quote version chosen for this line; null = the job's
--                    current version. SET NULL on delete, so a removed version
--                    quietly falls back to the current one.
--   "cardOnly"       true = quotes ignored, priced from the rate card only,
--                    exactly as if the job had no quote.
--   "taxPct"         tax % typed for this line; null = the invoice's taxPct.
--                    A rate, never an amount: the tax amount stays computed.
--
-- Additive and idempotent: three columns, a CHECK, an FK and an index. Nothing
-- is updated or dropped, so existing lines read exactly as before (null, false,
-- null). Runs after quotes.sql, which creates public.quotes.
-- ---------------------------------------------------------------------------

ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "pickedQuoteId" TEXT;
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "cardOnly"      BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.invoice_lines ADD COLUMN IF NOT EXISTS "taxPct"        DECIMAL(5,2);

DO $$ BEGIN ALTER TABLE public.invoice_lines ADD CONSTRAINT "invoice_lines_tax_pct_check" CHECK (
  "taxPct" IS NULL OR "taxPct" BETWEEN 0 AND 100);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.invoice_lines ADD CONSTRAINT "invoice_lines_pickedQuoteId_fkey" FOREIGN KEY ("pickedQuoteId")
  REFERENCES public.quotes("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS "invoice_lines_pickedQuoteId_idx" ON public.invoice_lines ("pickedQuoteId");
