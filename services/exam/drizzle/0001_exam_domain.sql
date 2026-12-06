CREATE TABLE "answer_keys" (
	"shift" text NOT NULL,
	"version" integer NOT NULL,
	"answers" text NOT NULL,
	"multi" jsonb NOT NULL,
	"dropped" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "answer_keys_shift_version_pk" PRIMARY KEY("shift","version")
);
--> statement-breakpoint
CREATE TABLE "hub_batch_sheets" (
	"batch_id" text NOT NULL,
	"sheet_no" integer NOT NULL,
	"sha256" text NOT NULL,
	"sheet_id" text,
	"received_at" timestamp with time zone,
	CONSTRAINT "hub_batch_sheets_batch_id_sheet_no_pk" PRIMARY KEY("batch_id","sheet_no")
);
--> statement-breakpoint
CREATE TABLE "hub_batches" (
	"batch_id" text PRIMARY KEY NOT NULL,
	"hub" text NOT NULL,
	"sheet_count" integer NOT NULL,
	"manifest_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"sheet_id" text NOT NULL,
	"scoring_run_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"shift" text NOT NULL,
	"key_version" integer NOT NULL,
	"image_key" text NOT NULL,
	"quarter_points" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scores_sheet_id_scoring_run_id_pk" PRIMARY KEY("sheet_id","scoring_run_id")
);
--> statement-breakpoint
CREATE TABLE "scoring_chunks" (
	"run_id" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"completed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scoring_chunks_run_id_chunk_no_pk" PRIMARY KEY("run_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "scoring_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"key_versions" jsonb NOT NULL,
	"final" boolean NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"total_chunks" integer NOT NULL,
	"sheet_count" integer NOT NULL,
	"pending_review" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"id" text PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"exam" text DEFAULT 'main' NOT NULL,
	"candidate_id" text NOT NULL,
	"shift" text NOT NULL,
	"image_key" text NOT NULL,
	"answers" text NOT NULL,
	"status" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "sheets_sha256_uidx" ON "sheets" USING btree ("sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "sheets_candidate_exam_uidx" ON "sheets" USING btree ("candidate_id","exam");