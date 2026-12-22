CREATE TYPE "public"."proxy_status" AS ENUM('new', 'working', 'failed');--> statement-breakpoint
ALTER TYPE "public"."source_type" ADD VALUE IF NOT EXISTS 'github_trends';--> statement-breakpoint
CREATE TABLE "proxies" (
	"id" serial PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"source" text DEFAULT 'free-proxy-list' NOT NULL,
	"status" "proxy_status" DEFAULT 'new' NOT NULL,
	"fail_count" integer DEFAULT 0 NOT NULL,
	"success_count" integer DEFAULT 0 NOT NULL,
	"last_scraped_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"last_error" text,
	"last_status_code" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "feed_items" ADD COLUMN IF NOT EXISTS "viewed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "proxies_url_unique" ON "proxies" USING btree ("url");--> statement-breakpoint
CREATE INDEX "proxies_status_idx" ON "proxies" USING btree ("status");--> statement-breakpoint
CREATE INDEX "proxies_working_last_used_idx" ON "proxies" USING btree ("status","last_used_at");--> statement-breakpoint
CREATE INDEX "proxies_scraped_idx" ON "proxies" USING btree ("last_scraped_at");--> statement-breakpoint
CREATE INDEX "proxies_checked_idx" ON "proxies" USING btree ("last_checked_at");