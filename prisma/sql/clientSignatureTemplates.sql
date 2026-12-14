-- ---------------------------------------------------------------------
-- Per-customer e-signature positions on consignment documents
-- ---------------------------------------------------------------------
--
-- Applied here rather than by `prisma db push`, for the reason given in
-- prisma/sql/invoices.sql: a push against this database proposes dropping
-- things unrelated to the change (see CLAUDE.md, schema drift).
--
-- client_signature_templates: where a customer's own release letter / BOL
-- wants the signature, printed name and date stamped. One row per customer
-- per document kind. order_document_signatures."signerName": the printed name
-- of whoever signed at the stop.
--
-- Additive and idempotent. The DDL is what `prisma migrate diff` produces for
-- the schema change, made re-runnable.

ALTER TABLE public.order_document_signatures ADD COLUMN IF NOT EXISTS "signerName" TEXT;

CREATE TABLE IF NOT EXISTS public.client_signature_templates (
  "id"              TEXT                NOT NULL,
  "clientId"        TEXT                NOT NULL,
  "kind"            "OrderDocumentKind" NOT NULL,
  "fields"          JSONB               NOT NULL DEFAULT '[]',
  "samplePath"      TEXT,
  "sampleMime"      TEXT,
  "updatedByUserId" TEXT,
  "createdAt"       TIMESTAMP(3)        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3)        NOT NULL,
  CONSTRAINT "client_signature_templates_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "client_signature_templates_clientId_kind_key"
  ON public.client_signature_templates("clientId", "kind");

-- Cascade: the positions belong to the customer.
DO $$ BEGIN
  ALTER TABLE public.client_signature_templates
    ADD CONSTRAINT "client_signature_templates_clientId_fkey"
    FOREIGN KEY ("clientId") REFERENCES public.clients("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Enabled with no policies, like every other application table.
ALTER TABLE public.client_signature_templates ENABLE ROW LEVEL SECURITY;
