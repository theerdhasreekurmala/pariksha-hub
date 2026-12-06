import { sql } from "drizzle-orm";
import {
  closeQueues,
  createApp,
  listen,
  log,
  makeWorker,
  onShutdown,
  redis,
  startRelay,
} from "@ph/shared";
import { ensureCard, processChunk, type ChunkJob } from "./cards.ts";
import { QUEUE_ALLOCATION, QUEUE_CARDS, db } from "./db.ts";
import { reconcilePending } from "./payments.ts";
import { runAllocation, type AllocationJob } from "./runs.ts";

const SERVICE = "admissions";

// Outbox -> BullMQ relay for RosterChunk / AdmitCardInvalidated.
const stopRelay = startRelay(db, SERVICE);

const workers = [
  makeWorker<AllocationJob>(QUEUE_ALLOCATION, (job) => runAllocation(job.data), { concurrency: 1 }),
  makeWorker(
    QUEUE_CARDS,
    async (job) => {
      if (job.name === "chunk") return processChunk(job.data as ChunkJob);
      // photo / reissue: one candidate, urgent priority
      const { candidateId, reason } = job.data as { candidateId: string; reason?: string };
      return { candidateId, result: await ensureCard(candidateId, reason ?? "superseded") };
    },
    { concurrency: 4 },
  ),
];

// Payment reconcile loop: re-query pending orders (callback lost, timeouts, disagreements).
let reconciling = false;
const reconcileTimer = setInterval(async () => {
  if (reconciling) return;
  reconciling = true;
  try {
    await reconcilePending();
  } catch (err) {
    log.warn({ err }, "payment reconcile failed");
  } finally {
    reconciling = false;
  }
}, 2000);

const app = createApp(`${SERVICE}-worker`, {
  health: async () => {
    await db.execute(sql`select 1`);
    await redis().ping();
    return { queues: [QUEUE_ALLOCATION, QUEUE_CARDS] };
  },
});
const server = await listen(app);
log.info("admissions worker started");

onShutdown(async () => {
  clearInterval(reconcileTimer);
  await stopRelay();
  await Promise.allSettled(workers.map((w) => w.close()));
  await new Promise((r) => server.close(r));
  await closeQueues();
  await db.$client.end();
});
