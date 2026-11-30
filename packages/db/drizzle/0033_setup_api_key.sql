-- IRI-185 (ADR-0026): per-setup bearer token for Irori's own calls to the engine, stored as an AES-256-GCM envelope. Additive; null = no token.
-- Rollback = ALTER TABLE setups DROP COLUMN api_key_enc.
ALTER TABLE "setups" ADD COLUMN IF NOT EXISTS "api_key_enc" text;
