// Drizzle schema for the admissions database. Every service carries the shared outbox/inbox tables.
// Add tables here, then run `npm run db:generate -w @ph/admissions` to create a migration in ../drizzle.
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export { outboxTable, inboxTable } from "@ph/shared";

export const centresTable = pgTable(
  "centres",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    city: text("city").notNull(),
    capacity: integer("capacity").notNull(),
    accessibleSeats: integer("accessible_seats").notNull().default(0),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [index("centres_city_active_idx").on(t.city, t.active)],
);

export const applicationsTable = pgTable(
  "applications",
  {
    id: text("id").primaryKey(),
    candidateId: text("candidate_id").notNull().unique(),
    fullName: text("full_name").notNull(),
    dob: text("dob").notNull(),
    category: text("category").notNull().default("GEN"),
    feeWaived: boolean("fee_waived").notNull().default(false),
    feeAmount: integer("fee_amount").notNull().default(5000),
    pref1: text("pref1").notNull(),
    pref2: text("pref2").notNull(),
    pref3: text("pref3").notNull(),
    needsAccessible: boolean("needs_accessible").notNull().default(false),
    photoKey: text("photo_key"),
    photoVersion: integer("photo_version").notNull().default(1),
    status: text("status").notNull().default("submitted"),
    paymentStatus: text("payment_status").notNull().default("unpaid"),
    appliedAt: timestamp("applied_at", { withTimezone: true, mode: "string" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    index("applications_eligible_order_idx").on(t.paymentStatus, t.needsAccessible, t.appliedAt, t.candidateId),
  ],
);

export const paymentOrdersTable = pgTable(
  "payment_orders",
  {
    orderId: text("order_id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .unique()
      .references(() => applicationsTable.id, { onDelete: "cascade" }),
    amount: integer("amount").notNull(),
    status: text("status").notNull().default("pending"),
    gatewayStatus: text("gateway_status"),
    callbackStatus: text("callback_status"),
    disagreement: boolean("disagreement").notNull().default(false),
    reconcileAttempts: integer("reconcile_attempts").notNull().default(0),
    settledAt: timestamp("settled_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [index("payment_orders_pending_idx").on(t.status, t.updatedAt)],
);

export const paymentLedgerTable = pgTable(
  "payment_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => applicationsTable.id, { onDelete: "cascade" }),
    orderId: text("order_id").notNull(),
    kind: text("kind").notNull(),
    amount: integer("amount").notNull(),
    source: text("source").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [uniqueIndex("payment_ledger_app_kind_uidx").on(t.applicationId, t.kind)],
);

export const allocationRunsTable = pgTable("allocation_runs", {
  id: text("id").primaryKey(),
  status: text("status").notNull().default("queued"),
  dryRun: boolean("dry_run").notNull().default(false),
  publishRoster: boolean("publish_roster").notNull().default(true),
  shifts: jsonb("shifts").$type<string[]>().notNull(),
  totalCandidates: integer("total_candidates").notNull().default(0),
  allocatedCount: integer("allocated_count").notNull().default(0),
  unallocatedCount: integer("unallocated_count").notNull().default(0),
  digest: text("digest"),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
});

export const seatAllocationsTable = pgTable(
  "seat_allocations",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => allocationRunsTable.id, { onDelete: "cascade" }),
    candidateId: text("candidate_id").notNull(),
    centreId: text("centre_id")
      .notNull()
      .references(() => centresTable.id),
    shift: text("shift").notNull(),
    seatNo: integer("seat_no").notNull(),
    isAccessible: boolean("is_accessible").notNull().default(false),
    preferenceMatched: integer("preference_matched").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    uniqueIndex("seat_allocations_run_candidate_uidx").on(t.runId, t.candidateId),
    uniqueIndex("seat_allocations_run_seat_uidx").on(t.runId, t.centreId, t.shift, t.seatNo),
    uniqueIndex("seat_allocations_active_seat_uidx")
      .on(t.centreId, t.shift, t.seatNo)
      .where(sql`${t.isActive} = true`),
    uniqueIndex("seat_allocations_active_candidate_uidx")
      .on(t.candidateId)
      .where(sql`${t.isActive} = true`),
    index("seat_allocations_run_centre_idx").on(t.runId, t.centreId),
  ],
);

export const admitCardBatchesTable = pgTable("admit_card_batches", {
  id: text("id").primaryKey(),
  runId: text("run_id")
    .notNull()
    .references(() => allocationRunsTable.id, { onDelete: "cascade" }),
  chunkSize: integer("chunk_size").notNull().default(500),
  totalCandidates: integer("total_candidates").notNull().default(0),
  totalChunks: integer("total_chunks").notNull().default(0),
  completedChunks: integer("completed_chunks").notNull().default(0),
  status: text("status").notNull().default("queued"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
});

export const admitCardsTable = pgTable(
  "admit_cards",
  {
    cardId: text("card_id").primaryKey(),
    candidateId: text("candidate_id").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => allocationRunsTable.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    status: text("status").notNull().default("valid"),
    objectKey: text("object_key").notNull(),
    centreId: text("centre_id")
      .notNull()
      .references(() => centresTable.id),
    shift: text("shift").notNull(),
    seatNo: integer("seat_no").notNull(),
    photoVersion: integer("photo_version").notNull().default(1),
    invalidatedReason: text("invalidated_reason"),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    uniqueIndex("admit_cards_candidate_version_uidx").on(t.candidateId, t.version),
    index("admit_cards_candidate_status_idx").on(t.candidateId, t.status),
    index("admit_cards_run_status_idx").on(t.runId, t.status),
  ],
);
