import { and, eq, inArray, sql } from "drizzle-orm";
import {
  QUEUES,
  closeQueues,
  createApp,
  createDb,
  emit,
  listen,
  log,
  makeWorker,
  now,
  onShutdown,
  once,
  parseEvent,
  redis,
  startRelay,
} from "@ph/shared";
import * as schema from "./schema.ts";
import { answerKeys, scores, scoringChunks, scoringRuns, sheets } from "./schema.ts";
import { scoreSheet, type Key } from "./scoring.ts";

const SERVICE = "exam";
const QUEUE_SCORING = "exam.scoring";
const db = createDb(process.env.DATABASE_URL, schema);
const iso = () => new Date(now()).toISOString();

// Outbox -> BullMQ relay for ScoresChunk / ScoringRunCompleted.
const stopRelay = startRelay(db, SERVICE);

interface ScoreJob {
  runId: string;
  chunkNo: number;
  sheetIds: string[];
}

/**
 * Score one chunk. Scores (unique (sheet_id, scoring_run_id)), the ScoresChunk event and the chunk
 * marker commit together, so a rerun after a crash is a no-op. The last chunk emits ScoringRunCompleted.
 */
async function scoreChunk({ runId, chunkNo, sheetIds }: ScoreJob) {
  const [run] = await db.select().from(scoringRuns).where(eq(scoringRuns.id, runId));
  if (!run) throw new Error(`unknown scoring run ${runId}`);
  const keyRows = await db.select().from(answerKeys);
  const keys = new Map<string, Key>();
  for (const [shift, version] of Object.entries(run.keyVersions)) {
    const k = keyRows.find((r) => r.shift === shift && r.version === version);
    if (!k) throw new Error(`missing key ${shift} v${version}`);
    keys.set(shift, k);
  }
  const rows = await db.select().from(sheets).where(inArray(sheets.id, sheetIds));
  const at = iso();
  const scored = rows.map((s) => {
    const r = scoreSheet(keys.get(s.shift)!, s.answers);
    return {
      sheetId: s.id,
      scoringRunId: runId,
      candidateId: s.candidateId,
      shift: s.shift,
      keyVersion: run.keyVersions[s.shift]!,
      imageKey: s.imageKey,
      quarterPoints: r.quarterPoints,
      correct: r.correct,
      wrong: r.wrong,
      blank: r.blank,
      createdAt: at,
    };
  });

  await db.transaction(async (tx) => {
    // Serialise chunks of one run so exactly one of them sees the full count.
    await tx.select({ id: scoringRuns.id }).from(scoringRuns).where(eq(scoringRuns.id, runId)).for("update");
    const fresh = await tx
      .insert(scoringChunks)
      .values({ runId, chunkNo, completedAt: at })
      .onConflictDoNothing()
      .returning({ chunkNo: scoringChunks.chunkNo });
    if (!fresh.length) return; // already done (job re-delivered)
    if (scored.length) await tx.insert(scores).values(scored).onConflictDoNothing();
    await emit(tx, "ScoresChunk", 1, {
      scoringRunId: runId,
      final: run.final,
      keyVersions: run.keyVersions,
      chunkNo,
      totalChunks: run.totalChunks,
      rows: scored.map((s) => ({
        candidateId: s.candidateId,
        shift: s.shift,
        sheetId: s.sheetId,
        imageKey: s.imageKey,
        quarterPoints: s.quarterPoints,
        correct: s.correct,
        wrong: s.wrong,
        blank: s.blank,
      })),
    });
    const [{ done }] = (await tx
      .select({ done: sql<number>`count(*)::int` })
      .from(scoringChunks)
      .where(eq(scoringChunks.runId, runId))) as [{ done: number }];
    if (done >= run.totalChunks) {
      await tx.update(scoringRuns).set({ status: "done", completedAt: at }).where(and(eq(scoringRuns.id, runId)));
      await emit(tx, "ScoringRunCompleted", 1, {
        scoringRunId: runId,
        final: run.final,
        keyVersions: run.keyVersions,
        totalChunks: run.totalChunks,
        sheetCount: run.sheetCount,
        pendingReview: run.pendingReview,
      });
      log.info({ runId, final: run.final }, "scoring run completed");
    }
  });
  return { scored: scored.length };
}

const workers = [
  makeWorker<ScoreJob>(QUEUE_SCORING, (job) => scoreChunk(job.data), { concurrency: 2 }),
  // Roster events from admissions: dedupe + log (roster cross-checks are future work).
  makeWorker(
    QUEUES.examEvents,
    async (job) => {
      const event = parseEvent(job.data);
      await db.transaction(async (tx) => {
        if (!(await once(tx, event.id, QUEUES.examEvents))) return;
        log.info({ type: event.type, eventId: event.id }, "event received");
      });
    },
    { concurrency: 4 },
  ),
];

const app = createApp(`${SERVICE}-worker`, {
  health: async () => {
    await db.execute(sql`select 1`);
    await redis().ping();
    return { queues: [QUEUE_SCORING, QUEUES.examEvents] };
  },
});
const server = await listen(app);
log.info("exam worker started");

onShutdown(async () => {
  await stopRelay();
  await Promise.allSettled(workers.map((w) => w.close()));
  await new Promise((r) => server.close(r));
  await closeQueues();
  await db.$client.end();
});
