ALTER TABLE "opencode_go_models" ADD COLUMN "data_change_note" text;--> statement-breakpoint
ALTER TABLE "r4_models" ADD COLUMN "data_change_note" text;--> statement-breakpoint
ALTER TABLE "source_configs" ADD COLUMN "sort_order" integer DEFAULT 0 NOT NULL;