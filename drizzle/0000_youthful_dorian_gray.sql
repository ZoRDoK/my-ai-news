CREATE TYPE "public"."model_provider" AS ENUM('openrouter', 'ollama');--> statement-breakpoint
CREATE TYPE "public"."reddit_mode" AS ENUM('new', 'top_day', 'top_week');--> statement-breakpoint
CREATE TYPE "public"."source_type" AS ENUM('reddit', 'openrouter', 'ollama', 'x_rss');--> statement-breakpoint
CREATE TABLE "feed_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_config_id" integer NOT NULL,
	"external_id" text NOT NULL,
	"source_type" "source_type" NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"url" text NOT NULL,
	"score" integer,
	"comments_count" integer,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"published_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "models" (
	"id" serial PRIMARY KEY NOT NULL,
	"provider" "model_provider" NOT NULL,
	"source_config_id" integer,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"context_length" integer,
	"input_cost_per_million" double precision,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at_source" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_configs" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_key" text NOT NULL,
	"type" "source_type" NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"subreddit" text,
	"mode" "reddit_mode",
	"limit" integer DEFAULT 10 NOT NULL,
	"refresh_interval_minutes" integer DEFAULT 60 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"next_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_refresh_state" (
	"source_config_id" integer PRIMARY KEY NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_error" text,
	"last_duration_ms" integer,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "feed_items" ADD CONSTRAINT "feed_items_source_config_id_source_configs_id_fk" FOREIGN KEY ("source_config_id") REFERENCES "public"."source_configs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_source_config_id_source_configs_id_fk" FOREIGN KEY ("source_config_id") REFERENCES "public"."source_configs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_refresh_state" ADD CONSTRAINT "source_refresh_state_source_config_id_source_configs_id_fk" FOREIGN KEY ("source_config_id") REFERENCES "public"."source_configs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "feed_items_source_external_unique" ON "feed_items" USING btree ("source_config_id","external_id");--> statement-breakpoint
CREATE INDEX "feed_items_source_sort_idx" ON "feed_items" USING btree ("source_config_id","sort_order");--> statement-breakpoint
CREATE INDEX "feed_items_source_published_idx" ON "feed_items" USING btree ("source_config_id","published_at");--> statement-breakpoint
CREATE UNIQUE INDEX "models_provider_external_unique" ON "models" USING btree ("provider","external_id");--> statement-breakpoint
CREATE INDEX "models_provider_sort_idx" ON "models" USING btree ("provider","sort_order");--> statement-breakpoint
CREATE INDEX "models_provider_created_idx" ON "models" USING btree ("provider","created_at_source");--> statement-breakpoint
CREATE UNIQUE INDEX "source_configs_source_key_unique" ON "source_configs" USING btree ("source_key");--> statement-breakpoint
CREATE INDEX "source_configs_next_run_idx" ON "source_configs" USING btree ("enabled","next_run_at");--> statement-breakpoint
CREATE INDEX "source_configs_type_idx" ON "source_configs" USING btree ("type");