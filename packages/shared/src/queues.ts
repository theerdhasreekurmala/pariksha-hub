import { Queue, Worker, type Job, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import { withCorrelation } from "./context.ts";
import { log } from "./log.ts";

export const PRIORITY = { urgent: 1, bulk: 10 } as const;
export const DLQ = "dlq";

const redisUrl = () => process.env.REDIS_URL ?? "redis://localhost:6379";

/** BullMQ connection options (each Queue/Worker opens its own connections). */
export const connection = () => ({ url: redisUrl(), maxRetriesPerRequest: null });

let client: Redis | undefined;
/** Shared ioredis client for plain commands (clock, caches, read models). */
export function redis(): Redis {
  if (!client) {
    client = new Redis(redisUrl(), { maxRetriesPerRequest: null });
    client.on("error", (err) => log.warn({ err: err.message }, "redis client error"));
  }
  return client;
}

/**
 * Build a BullMQ custom job id. BullMQ 6 rejects ':' in custom ids (only a legacy
 * 3-part form passes, and that is slated for removal), so parts are joined with "__".
 * e.g. jobId(eventId, queue), jobId("cards", runId, chunk).
 */
export function jobId(...parts: Array<string | number>): string {
  return parts.map(String).join("__");
}

export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: "exponential", delay: 1000 },
  removeOnComplete: { count: 10_000 },
  removeOnFail: { count: 10_000 },
};

const queues = new Map<string, Queue>();

/** Cached BullMQ queue with the house defaults (5 attempts, exponential 1 s backoff). */
export function makeQueue(name: string): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, { connection: connection(), defaultJobOptions: DEFAULT_JOB_OPTIONS });
    queues.set(name, q);
  }
  return q;
}

export interface WorkerOptions {
  concurrency?: number;
}

function correlationOf(job: Job): string | undefined {
  const d = job.data as { correlationId?: unknown } | undefined;
  return typeof d?.correlationId === "string" ? d.correlationId : undefined;
}

/**
 * BullMQ worker. The handler runs inside the job's correlation context.
 * After the last failed attempt the job is copied to queue `dlq` and an ALERT is logged.
 */
export function makeWorker<T = any, R = any>(
  name: string,
  handler: (job: Job<T, R>) => Promise<R>,
  opts: WorkerOptions = {},
): Worker<T, R> {
  const worker = new Worker<T, R>(
    name,
    (job) => withCorrelation(correlationOf(job), () => handler(job)),
    { connection: connection(), concurrency: opts.concurrency ?? 1 },
  );

  worker.on("failed", (job, err) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < attempts) return;
    const correlationId = correlationOf(job);
    withCorrelation(correlationId, () => {
      log.error(
        { alert: true, queue: name, jobId: job.id, jobName: job.name, err: err.message },
        `ALERT job moved to ${DLQ}`,
      );
    });
    void makeQueue(DLQ)
      .add(
        `${name}/${job.name}`,
        {
          queue: name,
          jobId: job.id,
          name: job.name,
          data: job.data,
          error: err.message,
          correlationId,
          failedAt: new Date().toISOString(),
        },
        { jobId: jobId(name, job.id ?? "unknown"), attempts: 1 },
      )
      .catch((e) => log.error({ err: e }, "failed to write to dlq"));
  });

  worker.on("error", (err) => log.error({ err, queue: name }, "worker error"));
  return worker;
}

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([...queues.values()].map((q) => q.close()));
  queues.clear();
  if (client) {
    client.disconnect();
    client = undefined;
  }
}
