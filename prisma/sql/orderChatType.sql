-- ---------------------------------------------------------------------------
-- A third kind of chat: ORDER, the thread inside one consignment.
--
-- In a file of its own, before chat.sql: Postgres refuses to USE a new enum value
-- in the transaction that adds it, each file here is one transaction, and the
-- shape rule in chat.sql names it.
--
-- Additive and safe to re-run.
-- ---------------------------------------------------------------------------
ALTER TYPE public."ChatConversationType" ADD VALUE IF NOT EXISTS 'ORDER';
