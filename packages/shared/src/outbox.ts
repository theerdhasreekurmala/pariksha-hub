import { randomUUID } from "node:crypto";
import { inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { now } from "./clock.ts";
import { currentCorrelationId } from "./context.ts";
import { inboxTable, outboxTable } from "./db.ts";
import { SUBSCRIPTIONS, isEventType, validateEventData, type Envelope, type EventData, type EventType } from "./events.ts";
import { log } from "./log.ts";
import { jobId, makeQueue } from "./queues.ts";

// Accept any drizzle node-postgres db or transaction, whatever its schema.
type AnyDb = NodePgDatabase<any>;
type AnyTx = Pick<AnyDb, "insert" | "execute" | "select" | "update">;

/**
 * Write an event to the outbox. Call it INSIDE the transaction that makes the
 * state change, so the event exists iff the change committed.
 */
export async function emit<T extends EventType>(
  tx: AnyTx,
  type: T,
  version: number,
  data: EventData<T>,
  correlationId: string = currentCorrelationId() ?? randomUUID(),
): Promise<Envelope<EventData<T>>> {
  const parsed = validateEventData(type, version, data);
  const envelope: Envelope<EventData<T>> = {
    id: randomUUID(),
    type,
    version,
    occurredAt: new Date(now()).toISOString(),
    correlationId,
    data: parsed,
  };
  await tx.insert(outboxTable).values({
    id: envelope.id,
    type,
    version,
    occurredAt: envelope.occurredAt,
    correlationId,
    data: parsed as object,
  });
  return envelope;
}

/**
 * Inbox dedupe. Returns true the first time (eventId, consumer) is seen, false after.
 * Use in the SAME transaction as the effect.
 */
export async function once(tx: AnyTx, eventId: string, consumer: string): Promise<boolean> {
  const rows = await tx
    .insert(inboxTable)
    .values({ eventId, consumer })
    .onConflictDoNothing()
    .returning({ eventId: inboxTable.eventId });
  return rows.length > 0;
}

interface OutboxRow {
  seq: string | number;
  id: string;
  type: string;
  version: number;
  occurred_at: string | Date;
  correlation_id: string;
  data: unknown;
}

const BATCH = 200;
const INTERVAL_MS = 200;

/** Publish one batch; returns the number of events relayed. */
export async function relayOnce(db: AnyDb, serviceName: string): Promise<number> {
  return db.transaction(async (tx) => {
    const res = await tx.execute(sql`
      select seq, id, type, version, occurred_at, correlation_id, data
      from outbox
      where published_at is null
      order by seq
      limit ${BATCH}
      for update skip locked`);
    const rows = res.rows as unknown as OutboxRow[];
    if (rows.length === 0) return 0;

    for (const row of rows) {
      const envelope: Envelope = {
        id: row.id,
        type: row.type,
        version: row.version,
        occurredAt: new Date(row.occurred_at).toISOString(),
        correlationId: row.correlation_id,
        data: row.data,
      };
      const targets = isEventType(row.type) ? SUBSCRIPTIONS[row.type] : [];
      if (targets.length === 0) log.warn({ service: serviceName, type: row.type }, "outbox event has no subscribers");
      for (const queue of targets) {
        // jobId (eventId__queue) makes a re-send after a crash a no-op in BullMQ while the
        // job is retained; consumers still dedupe via inbox.
        await makeQueue(queue).add(row.type, envelope, { jobId: jobId(row.id, queue) });
      }
    }

    await tx
      .update(outboxTable)
      .set({ publishedAt: sql`now()` })
      .where(inArray(outboxTable.seq, rows.map((r) => Number(r.seq))));
    return rows.length;
  });
}

/**
 * Relay loop: every 200 ms move unpublished outbox rows to the subscriber queues.
 * A crash between queue.add and the update re-sends; consumers dedupe. Returns a stop function.
 */
export function startRelay(db: AnyDb, serviceName: string): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  const tick = async () => {
    let next = INTERVAL_MS;
    try {
      const n = await relayOnce(db, serviceName);
      if (n === BATCH) next = 0; // backlog: keep draining
    } catch (err) {
      log.error({ err, service: serviceName }, "outbox relay failed");
      next = 1000;
    }
    if (!stopped) timer = setTimeout(() => (running = tick()), next);
  };
  running = tick();

  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await running;
  };
}
