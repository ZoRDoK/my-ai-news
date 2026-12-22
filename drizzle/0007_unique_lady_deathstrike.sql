ALTER TYPE "public"."source_type" ADD VALUE IF NOT EXISTS 'opencode_go';--> statement-breakpoint
CREATE TABLE "opencode_go_models" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_config_id" integer,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"monthly_limit_usd" double precision,
	"monthly_limit_original_usd" double precision,
	"monthly_limit_note" text,
	"output_prices" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"requests_per_5h" integer,
	"requests_per_5h_original" integer,
	"cost_per_session" double precision,
	"visible" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "opencode_go_models" ADD CONSTRAINT "opencode_go_models_source_config_id_source_configs_id_fk" FOREIGN KEY ("source_config_id") REFERENCES "public"."source_configs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "opencode_go_models_external_id_unique" ON "opencode_go_models" USING btree ("external_id");--> statement-breakpoint
CREATE INDEX "opencode_go_models_visible_sort_idx" ON "opencode_go_models" USING btree ("visible","sort_order");