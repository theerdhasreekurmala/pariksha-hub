// Drizzle schema for the exam database. Every service carries the shared outbox/inbox tables.
// Add tables here, then run `npm run db:generate -w @ph/exam` to create a migration in ../drizzle.
import { boolean, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

export { outboxTable, inboxTable } from "@ph/shared";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

/** A hub's upload manifest (idempotent on batchId). */
export const hubBatches = pgTable("hub_batches", {
  batchId: text("batch_id").primaryKey(),
  hub: text("hub").notNull(),
  sheetCount: integer("sheet_count").notNull(),
  manifestHash: text("manifest_hash").notNull(),
  createdAt: ts("created_at").notNull(),
});

export const hubBatchSheets = pgTable(
  "hub_batch_sheets",
  {
    batchId: text("batch_id").notNull(),
    sheetNo: integer("sheet_no").notNull(),
    sha256: text("sha256").notNull(),
    sheetId: text("sheet_id"),
    receivedAt: ts("received_at"),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.sheetNo] })],
);

/** One stored sheet image. Unique by content hash and by (candidate, exam). */
export const sheets = pgTable(
  "sheets",
  {
    id: text("id").primaryKey(),
    sha256: text("sha256").notNull(),
    exam: text("exam").notNull().default("main"),
    candidateId: text("candidate_id").notNull(),
    shift: text("shift").notNull(),
    imageKey: text("image_key").notNull(),
    answers: text("answers").notNull(),
    status: text("status").notNull(), // ok | review (has '?')
    receivedAt: ts("received_at").notNull(),
  },
  (t) => [uniqueIndex("sheets_sha256_uidx").on(t.sha256), uniqueIndex("sheets_candidate_exam_uidx").on(t.candidateId, t.exam)],
);

/** Immutable answer key per (shift, version). */
export const answerKeys = pgTable(
  "answer_keys",
  {
    shift: text("shift").notNull(),
    version: integer("version").notNull(),
    answers: text("answers").notNull(), // 150 chars; accepted option(s) per question
    multi: jsonb("multi").$type<Record<string, string>>().notNull(), // question(1-based) -> all accepted options
    dropped: jsonb("dropped").$type<number[]>().notNull(), // 1-based question numbers
    createdAt: ts("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.shift, t.version] })],
);

export const scoringRuns = pgTable("scoring_runs", {
  id: text("id").primaryKey(),
  keyVersions: jsonb("key_versions").$type<Record<string, number>>().notNull(),
  final: boolean("final").notNull(),
  status: text("status").notNull().default("running"), // running | done
  totalChunks: integer("total_chunks").notNull(),
  sheetCount: integer("sheet_count").notNull(),
  pendingReview: integer("pending_review").notNull(),
  createdAt: ts("created_at").notNull(),
  completedAt: ts("completed_at"),
});

export const scoringChunks = pgTable(
  "scoring_chunks",
  {
    runId: text("run_id").notNull(),
    chunkNo: integer("chunk_no").notNull(),
    completedAt: ts("completed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.chunkNo] })],
);

export const scores = pgTable(
  "scores",
  {
    sheetId: text("sheet_id").notNull(),
    scoringRunId: text("scoring_run_id").notNull(),
    candidateId: text("candidate_id").notNull(),
    shift: text("shift").notNull(),
    keyVersion: integer("key_version").notNull(),
    imageKey: text("image_key").notNull(),
    quarterPoints: integer("quarter_points").notNull(),
    correct: integer("correct").notNull(),
    wrong: integer("wrong").notNull(),
    blank: integer("blank").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.scoringRunId] })],
);
