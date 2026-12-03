ALTER TABLE "plans" ADD COLUMN "autopilot_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "autopilot_playbook_ids" jsonb;