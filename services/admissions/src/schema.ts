// Drizzle schema for the admissions database. Every service carries the shared outbox/inbox tables.
// Add tables here, then run `npm run db:generate -w @ph/admissions` to create a migration in ../drizzle.
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export { outboxTable, inboxTable } from "@ph/shared";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

/** Exam centre. Every centre runs all three shifts with `seatsPerShift` seats; seats 1..accessibleSeats are ground-floor/scribe. */
export const centres = pgTable("centres", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  city: text("city").notNull(),
  seatsPerShift: integer("seats_per_shift").notNull(),
  accessibleSeats: integer("accessible_seats").notNull().default(0),
  active: boolean("active").notNull().default(true),
  cancelledReason: text("cancelled_reason"),
  createdAt: ts("created_at").notNull(),
});

export const applications = pgTable(
  "applications",
  {
    id: text("id").primaryKey(),
    candidateId: text("candidate_id").notNull().unique(),
    fullName: text("full_name").notNull(),
    dob: text("dob").notNull(),
    category: text("category").notNull().default("GEN"),
    feeWaived: boolean("fee_waived").notNull().default(false),
    feeAmount: integer("fee_amount").notNull(),
    pref1: text("pref1").notNull(),
    pref2: text("pref2").notNull(),
    pref3: text("pref3").notNull(),
    needsAccessible: boolean("needs_accessible").notNull().default(false),
    photoVersion: integer("photo_version").notNull().default(1),
    photoKey: text("photo_key"),
    status: text("status").notNull().default("submitted"),
    // unpaid -> pending -> paid ; or waived. Never moves backwards once paid.
    paymentStatus: text("payment_status").notNull().default("unpaid"),
    appliedAt: ts("applied_at").notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("applications_payment_idx").on(t.paymentStatus)],
);

/** One order per application, id `fee-<applicationId>`. */
export const paymentOrders = pgTable(
  "payment_orders",
  {
    orderId: text("order_id").primaryKey(),
    applicationId: text("application_id").notNull().unique(),
    amount: integer("amount").notNull(),
    status: text("status").notNull().default("pending"), // pending | paid
    gatewayStatus: text("gateway_status"),
    callbackCount: integer("callback_count").notNull().default(0),
    disagreement: boolean("disagreement").notNull().default(false),
    reconcileAttempts: integer("reconcile_attempts").notNull().default(0),
    settledBy: text("settled_by"),
    settledAt: ts("settled_at"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [index("payment_orders_status_idx").on(t.status, t.updatedAt)],
);

export const paymentLedger = pgTable(
  "payment_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    applicationId: text("application_id").notNull(),
    orderId: text("order_id").notNull(),
    kind: text("kind").notNull(), // fee
    amount: integer("amount").notNull(),
    source: text("source").notNull(), // callback | reconcile | create
    createdAt: ts("created_at").notNull(),
  },
  (t) => [uniqueIndex("payment_ledger_app_kind_uidx").on(t.applicationId, t.kind)],
);

export const allocationRuns = pgTable("allocation_runs", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull().default("full"), // full | centre-cancel
  parentRunId: text("parent_run_id"),
  status: text("status").notNull().default("queued"), // queued | running | done | failed
  dryRun: boolean("dry_run").notNull().default(false),
  totalCandidates: integer("total_candidates").notNull().default(0),
  allocated: integer("allocated").notNull().default(0),
  unallocated: integer("unallocated").notNull().default(0),
  digest: text("digest"),
  rosterChunks: integer("roster_chunks").notNull().default(0),
  error: text("error"),
  createdAt: ts("created_at").notNull(),
  completedAt: ts("completed_at"),
});

export const seatAllocations = pgTable(
  "seat_allocations",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: text("run_id").notNull(),
    candidateId: text("candidate_id").notNull(),
    centreId: text("centre_id").notNull(),
    shift: text("shift").notNull(),
    seatNo: integer("seat_no").notNull(),
    accessible: boolean("accessible").notNull().default(false),
    prefRound: integer("pref_round").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("seat_run_candidate_uidx").on(t.runId, t.candidateId),
    uniqueIndex("seat_run_seat_uidx").on(t.runId, t.centreId, t.shift, t.seatNo),
    // The live seating: a seat holds one candidate, a candidate holds one seat.
    uniqueIndex("seat_active_seat_uidx").on(t.centreId, t.shift, t.seatNo).where(sql`${t.isActive}`),
    uniqueIndex("seat_active_candidate_uidx").on(t.candidateId).where(sql`${t.isActive}`),
  ],
);

export const admitCardBatches = pgTable("admit_card_batches", {
  id: text("id").primaryKey(),
  totalCandidates: integer("total_candidates").notNull(),
  totalChunks: integer("total_chunks").notNull(),
  status: text("status").notNull().default("running"), // running | done
  createdAt: ts("created_at").notNull(),
  completedAt: ts("completed_at"),
});

/** One row per finished chunk; completion = count(*) so a re-run chunk is never double counted. */
export const admitCardChunks = pgTable(
  "admit_card_chunks",
  {
    batchId: text("batch_id").notNull(),
    chunkNo: integer("chunk_no").notNull(),
    generated: integer("generated").notNull(),
    completedAt: ts("completed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.chunkNo] })],
);

export const admitCards = pgTable(
  "admit_cards",
  {
    cardId: text("card_id").primaryKey(),
    candidateId: text("candidate_id").notNull(),
    version: integer("version").notNull(),
    status: text("status").notNull().default("valid"), // valid | invalid
    objectKey: text("object_key").notNull(),
    seatId: bigint("seat_id", { mode: "number" }).notNull(),
    centreId: text("centre_id").notNull(),
    shift: text("shift").notNull(),
    seatNo: integer("seat_no").notNull(),
    photoVersion: integer("photo_version").notNull(),
    invalidatedReason: text("invalidated_reason"),
    invalidatedAt: ts("invalidated_at"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("admit_cards_candidate_version_uidx").on(t.candidateId, t.version),
    uniqueIndex("admit_cards_one_valid_uidx").on(t.candidateId).where(sql`${t.status} = 'valid'`),
  ],
);
