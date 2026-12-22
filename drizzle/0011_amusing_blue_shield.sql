CREATE TYPE "public"."summary_status" AS ENUM('pending', 'ready', 'error');--> statement-breakpoint
CREATE TABLE "item_summaries" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_type" "source_type" NOT NULL,
	"external_id" text NOT NULL,
	"status" "summary_status" DEFAULT 'pending' NOT NULL,
	"summary" text,
	"error" text,
	"model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "item_summaries_source_external_unique" ON "item_summaries" USING btree ("source_type","external_id");