import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export { outboxTable, inboxTable } from "@ph/shared";

export interface NormalisationParams {
  sdType: "population" | "sample";
  roundMode: "half_away_from_zero" | "half_even";
  decimals: number;
  zeroSdFallback: "overall_mean" | "raw";
  scaleMultiplier?: number;
  offset?: number;
}

export interface ShiftStats {
  count: number;
  mean: number;
  sd: number;
  zeroSd: boolean;
}

export interface RevisionStats {
  overallCount: number;
  overallMean: number;
  overallSd: number;
  shifts: Record<string, ShiftStats>;
}

/** Tracks RosterChunk ingestion per allocation run. */
export const rosterRunsTable = pgTable("roster_runs", {
  runId: text("run_id").primaryKey(),
  totalChunks: integer("total_chunks").notNull(),
  receivedChunks: integer("received_chunks").notNull().default(0),
  rowCount: integer("row_count").notNull().default(0),
  complete: boolean("complete").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

/** Deduplicates individual roster chunks by (runId, chunkNo). */
export const rosterChunksTable = pgTable(
  "roster_chunks",
  {
    runId: text("run_id")
      .notNull()
      .references(() => rosterRunsTable.runId, { onDelete: "cascade" }),
    chunkNo: integer("chunk_no").notNull(),
    rowCount: integer("row_count").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.chunkNo] })],
);

/** Candidate roster records ingested from admissions RosterChunk events. */
export const rosterEntriesTable = pgTable(
  "roster_entries",
  {
    runId: text("run_id")
      .notNull()
      .references(() => rosterRunsTable.runId, { onDelete: "cascade" }),
    candidateId: text("candidate_id").notNull(),
    shift: text("shift").notNull(),
    centreId: text("centre_id").notNull(),
    seatNo: text("seat_no").notNull(),
    dob: text("dob").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.candidateId] }),
    index("roster_entries_run_shift_idx").on(t.runId, t.shift),
  ],
);

/** Audit trail of AdmitCardInvalidated events received from admissions. */
export const admitCardInvalidationsTable = pgTable(
  "admit_card_invalidations",
  {
    id: serial("id").primaryKey(),
    eventId: uuid("event_id").notNull().unique(),
    candidateId: text("candidate_id").notNull(),
    cardId: text("card_id").notNull(),
    reason: text("reason").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [index("admit_card_invalidations_candidate_idx").on(t.candidateId)],
);

/** Tracks ScoresChunk + ScoringRunCompleted ingestion per scoring run. */
export const scoringRunsTable = pgTable("scoring_runs", {
  scoringRunId: text("scoring_run_id").primaryKey(),
  final: boolean("final").notNull().default(false),
  keyVersions: jsonb("key_versions").$type<Record<string, number>>().notNull(),
  totalChunks: integer("total_chunks").notNull().default(0),
  receivedChunks: integer("received_chunks").notNull().default(0),
  rowCount: integer("row_count").notNull().default(0),
  sheetCount: integer("sheet_count"),
  pendingReview: integer("pending_review"),
  completedEventReceived: boolean("completed_event_received").notNull().default(false),
  complete: boolean("complete").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

/** Deduplicates individual score chunks by (scoringRunId, chunkNo). */
export const scoringChunksTable = pgTable(
  "scoring_chunks",
  {
    scoringRunId: text("scoring_run_id")
      .notNull()
      .references(() => scoringRunsTable.scoringRunId, { onDelete: "cascade" }),
    chunkNo: integer("chunk_no").notNull(),
    rowCount: integer("row_count").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.scoringRunId, t.chunkNo] })],
);

/** Candidate raw scores ingested from exam ScoresChunk events. */
export const candidateScoresTable = pgTable(
  "candidate_scores",
  {
    scoringRunId: text("scoring_run_id")
      .notNull()
      .references(() => scoringRunsTable.scoringRunId, { onDelete: "cascade" }),
    candidateId: text("candidate_id").notNull(),
    shift: text("shift").notNull(),
    sheetId: text("sheet_id").notNull(),
    imageKey: text("image_key").notNull(),
    keyVersion: integer("key_version").notNull(),
    quarterPoints: integer("quarter_points").notNull(),
    correct: integer("correct").notNull(),
    wrong: integer("wrong").notNull(),
    blank: integer("blank").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scoringRunId, t.candidateId] }),
    index("candidate_scores_run_shift_idx").on(t.scoringRunId, t.shift),
  ],
);

/** Versioned normalisation configuration (data, not hard-coded rules). */
export const normalisationVersionsTable = pgTable("normalisation_versions", {
  version: integer("version").primaryKey(),
  name: text("name").notNull(),
  formula: text("formula").notNull(),
  params: jsonb("params").$type<NormalisationParams>().notNull(),
  active: boolean("active").notNull().default(false),
  description: text("description").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

/** Immutable metadata row per published result revision. */
export const resultRevisionsTable = pgTable("result_revisions", {
  revision: integer("revision").primaryKey(),
  rosterRunId: text("roster_run_id").notNull(),
  scoringRunId: text("scoring_run_id").notNull(),
  normalisationVersion: integer("normalisation_version")
    .notNull()
    .references(() => normalisationVersionsTable.version),
  keyVersions: jsonb("key_versions").$type<Record<string, number>>().notNull(),
  reason: text("reason").notNull(),
  publishAt: timestamp("publish_at", { withTimezone: true, mode: "string" }).notNull(),
  stats: jsonb("stats").$type<RevisionStats>().notNull(),
  candidateCount: integer("candidate_count").notNull(),
  changedCount: integer("changed_count").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

/**
 * Immutable published candidate result rows per revision.
 * Stores full provenance (sheetId, imageKey, keyVersion, scoringRunId, normalisationVersion)
 * to satisfy invariant 5.
 */
export const publishedResultsTable = pgTable(
  "published_results",
  {
    revision: integer("revision")
      .notNull()
      .references(() => resultRevisionsTable.revision),
    candidateId: text("candidate_id").notNull(),
    shift: text("shift").notNull(),
    centreId: text("centre_id").notNull(),
    seatNo: text("seat_no").notNull(),
    dob: text("dob").notNull(),
    sheetId: text("sheet_id").notNull(),
    imageKey: text("image_key").notNull(),
    keyVersion: integer("key_version").notNull(),
    scoringRunId: text("scoring_run_id").notNull(),
    normalisationVersion: integer("normalisation_version")
      .notNull()
      .references(() => normalisationVersionsTable.version),
    quarterPoints: integer("quarter_points").notNull(),
    rawScore: numeric("raw_score", { precision: 10, scale: 2 }).notNull(),
    normalisedScore: numeric("normalised_score", { precision: 10, scale: 2 }).notNull(),
    correct: integer("correct").notNull(),
    wrong: integer("wrong").notNull(),
    blank: integer("blank").notNull(),
    rank: integer("rank").notNull(),
    reason: text("reason").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.revision, t.candidateId] }),
    index("published_results_rev_rank_idx").on(t.revision, t.rank),
    index("published_results_cand_rev_idx").on(t.candidateId, t.revision),
  ],
);

/** Tracks scheduled publication attempts (holds if gate is not ready at publishAt). */
export const publicationSchedulesTable = pgTable("publication_schedules", {
  id: serial("id").primaryKey(),
  publishAt: timestamp("publish_at", { withTimezone: true, mode: "string" }).notNull(),
  reason: text("reason").notNull(),
  rosterRunId: text("roster_run_id"),
  scoringRunId: text("scoring_run_id"),
  normalisationVersion: integer("normalisation_version"),
  status: text("status").notNull().default("scheduled"),
  revision: integer("revision"),
  gateFailureReasons: jsonb("gate_failure_reasons").$type<string[]>(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

/** Idempotent notification delivery log (department / sms / whatsapp) per revision. */
export const notificationDeliveriesTable = pgTable(
  "notification_deliveries",
  {
    id: serial("id").primaryKey(),
    revision: integer("revision")
      .notNull()
      .references(() => resultRevisionsTable.revision),
    channel: text("channel").notNull(),
    target: text("target").notNull(),
    status: text("status").notNull().default("pending"),
    receiptId: text("receipt_id"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("notification_deliveries_rev_chan_target_uidx").on(t.revision, t.channel, t.target)],
);
