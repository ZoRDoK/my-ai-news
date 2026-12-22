DROP INDEX IF EXISTS "feed_items_source_external_unique";--> statement-breakpoint
ALTER TABLE "feed_items" ADD COLUMN IF NOT EXISTS "mode" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "feed_items_source_external_mode_unique" ON "feed_items" USING btree ("source_config_id","external_id","mode");