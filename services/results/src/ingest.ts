import { count, eq, sql } from "drizzle-orm";
import {
  QUEUES,
  log,
  now,
  once,
  type Envelope,
  type EventData,
} from "@ph/shared";
import type { Db } from "./db-types.ts";
import {
  admitCardInvalidationsTable,
  candidateScoresTable,
  rosterChunksTable,
  rosterEntriesTable,
  rosterRunsTable,
  scoringChunksTable,
  scoringRunsTable,
} from "./schema.ts";

const INSERT_CHUNK = 500;

/**
 * Idempotently handle any event delivered to `results.events`.
 * Uses inbox dedupe (`once`) plus per-run advisory xact lock so out-of-order
 * chunks and concurrent workers never race on completeness counters.
 */
export async function handleResultsEvent(
  db: Db,
  event: Envelope,
  consumer: string = QUEUES.resultsEvents,
): Promise<{ duplicate: boolean }> {
  return db.transaction(async (tx) => {
    if (!(await once(tx, event.id, consumer))) {
      log.debug({ eventId: event.id, type: event.type, consumer }, "duplicate event skipped");
      return { duplicate: true };
    }

    const nowIso = new Date(now()).toISOString();

    switch (event.type) {
      case "RosterChunk": {
        const data = event.data as EventData<"RosterChunk">;
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`roster:${data.runId}`}))`);

        await tx
          .insert(rosterRunsTable)
          .values({
            runId: data.runId,
            totalChunks: data.totalChunks,
            receivedChunks: 0,
            rowCount: 0,
            complete: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .onConflictDoUpdate({
            target: rosterRunsTable.runId,
            set: {
              totalChunks: sql`greatest(${rosterRunsTable.totalChunks}, ${data.totalChunks})`,
              updatedAt: nowIso,
            },
          });

        await tx
          .insert(rosterChunksTable)
          .values({
            runId: data.runId,
            chunkNo: data.chunkNo,
            rowCount: data.rows.length,
            receivedAt: nowIso,
          })
          .onConflictDoNothing();

        for (let i = 0; i < data.rows.length; i += INSERT_CHUNK) {
          const batch = data.rows.slice(i, i + INSERT_CHUNK).map((r) => ({
            runId: data.runId,
            candidateId: r.candidateId,
            shift: r.shift,
            centreId: r.centreId,
            seatNo: String(r.seatNo),
            dob: r.dob,
          }));
          if (batch.length === 0) continue;
          await tx
            .insert(rosterEntriesTable)
            .values(batch)
            .onConflictDoUpdate({
              target: [rosterEntriesTable.runId, rosterEntriesTable.candidateId],
              set: {
                shift: sql`excluded.shift`,
                centreId: sql`excluded.centre_id`,
                seatNo: sql`excluded.seat_no`,
                dob: sql`excluded.dob`,
              },
            });
        }

        const [chunkAgg] = await tx
          .select({ c: count() })
          .from(rosterChunksTable)
          .where(eq(rosterChunksTable.runId, data.runId));
        const [rowAgg] = await tx
          .select({ c: count() })
          .from(rosterEntriesTable)
          .where(eq(rosterEntriesTable.runId, data.runId));
        const [runRow] = await tx
          .select({ totalChunks: rosterRunsTable.totalChunks })
          .from(rosterRunsTable)
          .where(eq(rosterRunsTable.runId, data.runId));

        const receivedChunks = Number(chunkAgg?.c ?? 0);
        const rowCount = Number(rowAgg?.c ?? 0);
        const totalChunks = runRow?.totalChunks ?? data.totalChunks;
        const complete = totalChunks > 0 && receivedChunks >= totalChunks;

        await tx
          .update(rosterRunsTable)
          .set({ receivedChunks, rowCount, complete, updatedAt: nowIso })
          .where(eq(rosterRunsTable.runId, data.runId));

        log.info(
          { runId: data.runId, chunkNo: data.chunkNo, receivedChunks, totalChunks, rowCount, complete },
          "ingested RosterChunk",
        );
        return { duplicate: false };
      }

      case "AdmitCardInvalidated": {
        const data = event.data as EventData<"AdmitCardInvalidated">;
        await tx
          .insert(admitCardInvalidationsTable)
          .values({
            eventId: event.id,
            candidateId: data.candidateId,
            cardId: data.cardId,
            reason: data.reason,
            occurredAt: event.occurredAt,
          })
          .onConflictDoNothing();

        log.info(
          { candidateId: data.candidateId, cardId: data.cardId, reason: data.reason },
          "recorded AdmitCardInvalidated",
        );
        return { duplicate: false };
      }

      case "ScoresChunk": {
        const data = event.data as EventData<"ScoresChunk">;
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`scoring:${data.scoringRunId}`}))`,
        );

        await tx
          .insert(scoringRunsTable)
          .values({
            scoringRunId: data.scoringRunId,
            final: data.final,
            keyVersions: data.keyVersions,
            totalChunks: data.totalChunks,
            receivedChunks: 0,
            rowCount: 0,
            completedEventReceived: false,
            complete: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .onConflictDoUpdate({
            target: scoringRunsTable.scoringRunId,
            set: {
              // Keep `final` true if either chunk or completed marked it true; keep latest keyVersions
              final: sql`${scoringRunsTable.final} or ${data.final}`,
              keyVersions: data.keyVersions,
              totalChunks: sql`greatest(${scoringRunsTable.totalChunks}, ${data.totalChunks})`,
              updatedAt: nowIso,
            },
          });

        await tx
          .insert(scoringChunksTable)
          .values({
            scoringRunId: data.scoringRunId,
            chunkNo: data.chunkNo,
            rowCount: data.rows.length,
            receivedAt: nowIso,
          })
          .onConflictDoNothing();

        for (let i = 0; i < data.rows.length; i += INSERT_CHUNK) {
          const batch = data.rows.slice(i, i + INSERT_CHUNK).map((r) => ({
            scoringRunId: data.scoringRunId,
            candidateId: r.candidateId,
            shift: r.shift,
            sheetId: r.sheetId,
            imageKey: r.imageKey,
            keyVersion: data.keyVersions[r.shift] ?? 0,
            quarterPoints: r.quarterPoints,
            correct: r.correct,
            wrong: r.wrong,
            blank: r.blank,
          }));
          if (batch.length === 0) continue;
          await tx
            .insert(candidateScoresTable)
            .values(batch)
            .onConflictDoUpdate({
              target: [candidateScoresTable.scoringRunId, candidateScoresTable.candidateId],
              set: {
                shift: sql`excluded.shift`,
                sheetId: sql`excluded.sheet_id`,
                imageKey: sql`excluded.image_key`,
                keyVersion: sql`excluded.key_version`,
                quarterPoints: sql`excluded.quarter_points`,
                correct: sql`excluded.correct`,
                wrong: sql`excluded.wrong`,
                blank: sql`excluded.blank`,
              },
            });
        }

        const [chunkAgg] = await tx
          .select({ c: count() })
          .from(scoringChunksTable)
          .where(eq(scoringChunksTable.scoringRunId, data.scoringRunId));
        const [rowAgg] = await tx
          .select({ c: count() })
          .from(candidateScoresTable)
          .where(eq(candidateScoresTable.scoringRunId, data.scoringRunId));
        const [runRow] = await tx
          .select()
          .from(scoringRunsTable)
          .where(eq(scoringRunsTable.scoringRunId, data.scoringRunId));

        const receivedChunks = Number(chunkAgg?.c ?? 0);
        const rowCount = Number(rowAgg?.c ?? 0);
        const totalChunks = runRow?.totalChunks ?? data.totalChunks;
        const completedEventReceived = runRow?.completedEventReceived ?? false;
        const complete = completedEventReceived && receivedChunks >= totalChunks;

        await tx
          .update(scoringRunsTable)
          .set({ receivedChunks, rowCount, complete, updatedAt: nowIso })
          .where(eq(scoringRunsTable.scoringRunId, data.scoringRunId));

        log.info(
          {
            scoringRunId: data.scoringRunId,
            chunkNo: data.chunkNo,
            receivedChunks,
            totalChunks,
            rowCount,
            complete,
          },
          "ingested ScoresChunk",
        );
        return { duplicate: false };
      }

      case "ScoringRunCompleted": {
        const data = event.data as EventData<"ScoringRunCompleted">;
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`scoring:${data.scoringRunId}`}))`,
        );

        await tx
          .insert(scoringRunsTable)
          .values({
            scoringRunId: data.scoringRunId,
            final: data.final,
            keyVersions: data.keyVersions,
            totalChunks: data.totalChunks,
            receivedChunks: 0,
            rowCount: 0,
            sheetCount: data.sheetCount,
            pendingReview: data.pendingReview,
            completedEventReceived: true,
            complete: data.totalChunks === 0,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .onConflictDoUpdate({
            target: scoringRunsTable.scoringRunId,
            set: {
              final: data.final,
              keyVersions: data.keyVersions,
              totalChunks: data.totalChunks,
              sheetCount: data.sheetCount,
              pendingReview: data.pendingReview,
              completedEventReceived: true,
              updatedAt: nowIso,
            },
          });

        const [chunkAgg] = await tx
          .select({ c: count() })
          .from(scoringChunksTable)
          .where(eq(scoringChunksTable.scoringRunId, data.scoringRunId));
        const [rowAgg] = await tx
          .select({ c: count() })
          .from(candidateScoresTable)
          .where(eq(candidateScoresTable.scoringRunId, data.scoringRunId));

        const receivedChunks = Number(chunkAgg?.c ?? 0);
        const rowCount = Number(rowAgg?.c ?? 0);
        const complete = receivedChunks >= data.totalChunks;

        await tx
          .update(scoringRunsTable)
          .set({ receivedChunks, rowCount, complete, updatedAt: nowIso })
          .where(eq(scoringRunsTable.scoringRunId, data.scoringRunId));

        log.info(
          {
            scoringRunId: data.scoringRunId,
            final: data.final,
            pendingReview: data.pendingReview,
            sheetCount: data.sheetCount,
            receivedChunks,
            totalChunks: data.totalChunks,
            complete,
          },
          "ingested ScoringRunCompleted",
        );
        return { duplicate: false };
      }

      default:
        log.warn({ eventId: event.id, type: event.type }, "unhandled event type on results.events");
        return { duplicate: false };
    }
  });
}
