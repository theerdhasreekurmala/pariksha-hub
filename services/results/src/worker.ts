import { sql } from "drizzle-orm";
import {
  QUEUES,
  closeQueues,
  createApp,
  createDb,
  listen,
  log,
  makeWorker,
  onShutdown,
  once,
  parseEvent,
  redis,
  startRelay,
} from "@ph/shared";
import * as schema from "./schema.ts";

const SERVICE = "results";
const db = createDb(process.env.DATABASE_URL, schema);

// Outbox -> BullMQ relay for events this service emits.
const stopRelay = startRelay(db, SERVICE);

// Consumer queues for events this service subscribes to (hello-world: dedupe + log).
const consumerQueues: string[] = [QUEUES.resultsEvents, QUEUES.resultsNotify];
const workers = consumerQueues.map((queue) =>
  makeWorker(
    queue,
    async (job) => {
      const event = parseEvent(job.data);
      await db.transaction(async (tx) => {
        if (!(await once(tx, event.id, queue))) return;
        log.info({ queue, type: event.type, eventId: event.id }, "event received");
      });
    },
    { concurrency: 4 },
  ),
);

// Small health endpoint so compose can tell the worker is up.
const app = createApp(`${SERVICE}-worker`, {
  health: async () => {
    await db.execute(sql`select 1`);
    await redis().ping();
    return { queues: consumerQueues };
  },
});
const server = await listen(app);
log.info({ queues: consumerQueues }, "results worker started");

onShutdown(async () => {
  await stopRelay();
  await Promise.allSettled(workers.map((w) => w.close()));
  await new Promise((r) => server.close(r));
  await closeQueues();
  await db.$client.end();
});
