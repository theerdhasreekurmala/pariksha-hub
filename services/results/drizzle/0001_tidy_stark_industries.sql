CREATE TABLE "admit_card_invalidations" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"card_id" text NOT NULL,
	"reason" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "admit_card_invalidations_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "candidate_scores" (
	"scoring_run_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"shift" text NOT NULL,
	"sheet_id" text NOT NULL,
	"image_key" text NOT NULL,
	"key_version" integer NOT NULL,
	"quarter_points" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	CONSTRAINT "candidate_scores_scoring_run_id_candidate_id_pk" PRIMARY KEY("scoring_run_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "normalisation_versions" (
	"version" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"formula" text NOT NULL,
	"params" jsonb NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"channel" text NOT NULL,
	"target" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"receipt_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "publication_schedules" (
	"id" serial PRIMARY KEY NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"roster_run_id" text,
	"scoring_run_id" text,
	"normalisation_version" integer,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"revision" integer,
	"gate_failure_reasons" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "published_results" (
	"revision" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"shift" text NOT NULL,
	"centre_id" text NOT NULL,
	"seat_no" text NOT NULL,
	"dob" text NOT NULL,
	"sheet_id" text NOT NULL,
	"image_key" text NOT NULL,
	"key_version" integer NOT NULL,
	"scoring_run_id" text NOT NULL,
	"normalisation_version" integer NOT NULL,
	"quarter_points" integer NOT NULL,
	"raw_score" numeric(10, 2) NOT NULL,
	"normalised_score" numeric(10, 2) NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"rank" integer NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "published_results_revision_candidate_id_pk" PRIMARY KEY("revision","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"revision" integer PRIMARY KEY NOT NULL,
	"roster_run_id" text NOT NULL,
	"scoring_run_id" text NOT NULL,
	"normalisation_version" integer NOT NULL,
	"key_versions" jsonb NOT NULL,
	"reason" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"stats" jsonb NOT NULL,
	"candidate_count" integer NOT NULL,
	"changed_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "roster_chunks" (
	"run_id" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"row_count" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roster_chunks_run_id_chunk_no_pk" PRIMARY KEY("run_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "roster_entries" (
	"run_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"shift" text NOT NULL,
	"centre_id" text NOT NULL,
	"seat_no" text NOT NULL,
	"dob" text NOT NULL,
	CONSTRAINT "roster_entries_run_id_candidate_id_pk" PRIMARY KEY("run_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "roster_runs" (
	"run_id" text PRIMARY KEY NOT NULL,
	"total_chunks" integer NOT NULL,
	"received_chunks" integer DEFAULT 0 NOT NULL,
	"row_count" integer DEFAULT 0 NOT NULL,
	"complete" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scoring_chunks" (
	"scoring_run_id" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"row_count" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scoring_chunks_scoring_run_id_chunk_no_pk" PRIMARY KEY("scoring_run_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "scoring_runs" (
	"scoring_run_id" text PRIMARY KEY NOT NULL,
	"final" boolean DEFAULT false NOT NULL,
	"key_versions" jsonb NOT NULL,
	"total_chunks" integer DEFAULT 0 NOT NULL,
	"received_chunks" integer DEFAULT 0 NOT NULL,
	"row_count" integer DEFAULT 0 NOT NULL,
	"sheet_count" integer,
	"pending_review" integer,
	"completed_event_received" boolean DEFAULT false NOT NULL,
	"complete" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "candidate_scores" ADD CONSTRAINT "candidate_scores_scoring_run_id_scoring_runs_scoring_run_id_fk" FOREIGN KEY ("scoring_run_id") REFERENCES "public"."scoring_runs"("scoring_run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_revision_result_revisions_revision_fk" FOREIGN KEY ("revision") REFERENCES "public"."result_revisions"("revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_results" ADD CONSTRAINT "published_results_revision_result_revisions_revision_fk" FOREIGN KEY ("revision") REFERENCES "public"."result_revisions"("revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_results" ADD CONSTRAINT "published_results_normalisation_version_normalisation_versions_version_fk" FOREIGN KEY ("normalisation_version") REFERENCES "public"."normalisation_versions"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_revisions" ADD CONSTRAINT "result_revisions_normalisation_version_normalisation_versions_version_fk" FOREIGN KEY ("normalisation_version") REFERENCES "public"."normalisation_versions"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roster_chunks" ADD CONSTRAINT "roster_chunks_run_id_roster_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."roster_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roster_entries" ADD CONSTRAINT "roster_entries_run_id_roster_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."roster_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scoring_chunks" ADD CONSTRAINT "scoring_chunks_scoring_run_id_scoring_runs_scoring_run_id_fk" FOREIGN KEY ("scoring_run_id") REFERENCES "public"."scoring_runs"("scoring_run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admit_card_invalidations_candidate_idx" ON "admit_card_invalidations" USING btree ("candidate_id");--> statement-breakpoint
CREATE INDEX "candidate_scores_run_shift_idx" ON "candidate_scores" USING btree ("scoring_run_id","shift");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_deliveries_rev_chan_target_uidx" ON "notification_deliveries" USING btree ("revision","channel","target");--> statement-breakpoint
CREATE INDEX "published_results_rev_rank_idx" ON "published_results" USING btree ("revision","rank");--> statement-breakpoint
CREATE INDEX "published_results_cand_rev_idx" ON "published_results" USING btree ("candidate_id","revision");--> statement-breakpoint
CREATE INDEX "roster_entries_run_shift_idx" ON "roster_entries" USING btree ("run_id","shift");