ALTER TYPE "public"."source_type" ADD VALUE 'r4';--> statement-breakpoint
CREATE TABLE "r4_models" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_config_id" integer,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"input_usd" double precision,
	"input_original_usd" double precision,
	"output_usd" double precision,
	"output_original_usd" double precision,
	"cache_read_usd" double precision,
	"cache_read_original_usd" double precision,
	"promo_note" text,
	"context_label" text,
	"max_output_tokens" integer,
	"tokens_per_second" double precision,
	"ttft_seconds" double precision,
	"data_changed_at" timestamp with time zone,
	"visible" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "r4_models" ADD CONSTRAINT "r4_models_source_config_id_source_configs_id_fk" FOREIGN KEY ("source_config_id") REFERENCES "public"."source_configs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "r4_models_external_id_unique" ON "r4_models" USING btree ("external_id");--> statement-breakpoint
CREATE INDEX "r4_models_visible_sort_idx" ON "r4_models" USING btree ("visible","sort_order");