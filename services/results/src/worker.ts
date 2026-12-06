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
  parseEvent,
  redis,
  startRelay,
} from "@ph/shared";
import { handleResultsEvent } from "./ingest.ts";
import { handleResultPublishedNotification } from "./notify.ts";
import { ensureDefaultNormalisationVersion, processDueSchedules } from "./publish.ts";
import * as schema from "./schema.ts";

const SERVICE = "results";
const db = createDb(process.env.DATABASE_URL, schema);

await ensureDefaultNormalisationVersion(db);

// Outbox -> BullMQ relay for ResultRevisionPublished events emitted by results.
const stopRelay = startRelay(db, SERVICE);

const eventsWorker = makeWorker(
  QUEUES.resultsEvents,
  async (job) => {
    const event = parseEvent(job.data);
    await handleResultsEvent(db, event, QUEUES.resultsEvents);
  },
  { concurrency: 4 },
);

const notifyWorker = makeWorker(
  QUEUES.resultsNotify,
  async (job) => {
    const event = parseEvent(job.data);
    if (event.type === "ResultRevisionPublished") {
      await handleResultPublishedNotification(db, event);
    } else {
      log.warn({ type: event.type, eventId: event.id }, "unexpected event on results.notify");
    }
  },
  { concurrency: 2 },
);

// Periodically check scheduled publications (if not ready at announced time, holds them).
let scheduleStopped = false;
let scheduleTimer: NodeJS.Timeout | undefined;
let scheduleRunning: Promise<void> = Promise.resolve();

const tickSchedules = async () => {
  try {
    await processDueSchedules(db);
  } catch (err) {
    log.error({ err }, "scheduled publication tick failed");
  }
  if (!scheduleStopped) {
    scheduleTimer = setTimeout(() => {
      scheduleRunning = tickSchedules();
    }, 500);
  }
};
scheduleRunning = tickSchedules();

const app = createApp(`${SERVICE}-worker`, {
  health: async () => {
    await db.execute(sql`select 1`);
    await redis().ping();
    return { queues: [QUEUES.resultsEvents, QUEUES.resultsNotify] };
  },
});

const server = await listen(app);
log.info({ queues: [QUEUES.resultsEvents, QUEUES.resultsNotify] }, "results worker started");

onShutdown(async () => {
  scheduleStopped = true;
  if (scheduleTimer) clearTimeout(scheduleTimer);
  await scheduleRunning;
  await stopRelay();
  await Promise.allSettled([eventsWorker.close(), notifyWorker.close()]);
  await new Promise((r) => server.close(r));
  await closeQueues();
  await db.$client.end();
});
