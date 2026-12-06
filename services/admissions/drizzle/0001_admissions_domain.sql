CREATE TABLE "admit_card_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"total_candidates" integer NOT NULL,
	"total_chunks" integer NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "admit_card_chunks" (
	"batch_id" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"generated" integer NOT NULL,
	"completed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "admit_card_chunks_batch_id_chunk_no_pk" PRIMARY KEY("batch_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "admit_cards" (
	"card_id" text PRIMARY KEY NOT NULL,
	"candidate_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text DEFAULT 'valid' NOT NULL,
	"object_key" text NOT NULL,
	"seat_id" bigint NOT NULL,
	"centre_id" text NOT NULL,
	"shift" text NOT NULL,
	"seat_no" integer NOT NULL,
	"photo_version" integer NOT NULL,
	"invalidated_reason" text,
	"invalidated_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "allocation_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text DEFAULT 'full' NOT NULL,
	"parent_run_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"dry_run" boolean DEFAULT false NOT NULL,
	"total_candidates" integer DEFAULT 0 NOT NULL,
	"allocated" integer DEFAULT 0 NOT NULL,
	"unallocated" integer DEFAULT 0 NOT NULL,
	"digest" text,
	"roster_chunks" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "applications" (
	"id" text PRIMARY KEY NOT NULL,
	"candidate_id" text NOT NULL,
	"full_name" text NOT NULL,
	"dob" text NOT NULL,
	"category" text DEFAULT 'GEN' NOT NULL,
	"fee_waived" boolean DEFAULT false NOT NULL,
	"fee_amount" integer NOT NULL,
	"pref1" text NOT NULL,
	"pref2" text NOT NULL,
	"pref3" text NOT NULL,
	"needs_accessible" boolean DEFAULT false NOT NULL,
	"photo_version" integer DEFAULT 1 NOT NULL,
	"photo_key" text,
	"status" text DEFAULT 'submitted' NOT NULL,
	"payment_status" text DEFAULT 'unpaid' NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "applications_candidate_id_unique" UNIQUE("candidate_id")
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"city" text NOT NULL,
	"seats_per_shift" integer NOT NULL,
	"accessible_seats" integer DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"cancelled_reason" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_ledger" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"application_id" text NOT NULL,
	"order_id" text NOT NULL,
	"kind" text NOT NULL,
	"amount" integer NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_orders" (
	"order_id" text PRIMARY KEY NOT NULL,
	"application_id" text NOT NULL,
	"amount" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"gateway_status" text,
	"callback_count" integer DEFAULT 0 NOT NULL,
	"disagreement" boolean DEFAULT false NOT NULL,
	"reconcile_attempts" integer DEFAULT 0 NOT NULL,
	"settled_by" text,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "payment_orders_application_id_unique" UNIQUE("application_id")
);
--> statement-breakpoint
CREATE TABLE "seat_allocations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" text NOT NULL,
	"seat_no" integer NOT NULL,
	"accessible" boolean DEFAULT false NOT NULL,
	"pref_round" integer NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "admit_cards_candidate_version_uidx" ON "admit_cards" USING btree ("candidate_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "admit_cards_one_valid_uidx" ON "admit_cards" USING btree ("candidate_id") WHERE "admit_cards"."status" = 'valid';--> statement-breakpoint
CREATE INDEX "applications_payment_idx" ON "applications" USING btree ("payment_status");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_ledger_app_kind_uidx" ON "payment_ledger" USING btree ("application_id","kind");--> statement-breakpoint
CREATE INDEX "payment_orders_status_idx" ON "payment_orders" USING btree ("status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "seat_run_candidate_uidx" ON "seat_allocations" USING btree ("run_id","candidate_id");--> statement-breakpoint
CREATE UNIQUE INDEX "seat_run_seat_uidx" ON "seat_allocations" USING btree ("run_id","centre_id","shift","seat_no");--> statement-breakpoint
CREATE UNIQUE INDEX "seat_active_seat_uidx" ON "seat_allocations" USING btree ("centre_id","shift","seat_no") WHERE "seat_allocations"."is_active";--> statement-breakpoint
CREATE UNIQUE INDEX "seat_active_candidate_uidx" ON "seat_allocations" USING btree ("candidate_id") WHERE "seat_allocations"."is_active";