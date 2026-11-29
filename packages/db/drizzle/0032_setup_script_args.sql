-- IRI-184: argv entries passed after a setup's start/stop script path. Additive; existing rows read as no arguments.
-- Rollback = ALTER TABLE setups DROP COLUMN script_start_args, DROP COLUMN script_stop_args.
-- Before rolling the hub or an agent back, stop every setup that carries arguments: older code runs its bare script.
ALTER TABLE "setups" ADD COLUMN IF NOT EXISTS "script_start_args" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "setups" ADD COLUMN IF NOT EXISTS "script_stop_args" jsonb DEFAULT '[]'::jsonb NOT NULL;
