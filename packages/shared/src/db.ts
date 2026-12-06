import path from "node:path";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { bigserial, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import pg from "pg";
import { log } from "./log.ts";

/** Transactional outbox. Every service includes this table in its schema. */
export const outboxTable = pgTable(
  "outbox",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    id: uuid("id").notNull().unique(),
    type: text("type").notNull(),
    version: integer("version").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "string" }).notNull(),
    correlationId: text("correlation_id").notNull(),
    data: jsonb("data").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [index("outbox_unpublished_idx").on(t.seq).where(sql`${t.publishedAt} is null`)],
);

/** Consumer-side dedupe: one row per (event, consumer). */
export const inboxTable = pgTable(
  "inbox",
  {
    eventId: uuid("event_id").notNull(),
    consumer: text("consumer").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.consumer] })],
);

export type Db = NodePgDatabase<Record<string, unknown>> & { $client: pg.Pool };
/** A transaction handle as passed to `db.transaction(async (tx) => …)`. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function createDb<S extends Record<string, unknown> = Record<string, unknown>>(
  url: string = process.env.DATABASE_URL ?? "",
  schema?: S,
) {
  if (!url) throw new Error("DATABASE_URL is not set");
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.DB_POOL_MAX ?? 10) });
  // Idle-client errors come through the pool; a checked-out client (e.g. mid-transaction
  // while the relay awaits Redis) emits on itself, and an unhandled 'error' would crash.
  pool.on("error", (err) => log.error({ err }, "pg pool error"));
  pool.on("connect", (c) => c.on("error", (err) => log.error({ err }, "pg client error")));
  return drizzle({ client: pool, schema: schema ?? ({} as S) });
}

const MIGRATION_LOCK = 7_242_026;

/**
 * Apply drizzle migrations from `folder` under a Postgres advisory lock, so several
 * replicas starting together migrate exactly once. Uses its own connection.
 */
export async function runMigrations(folder: string, url: string = process.env.DATABASE_URL ?? ""): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", (err) => log.error({ err }, "pg migration client error"));
  await client.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await migrate(drizzle({ client }), { migrationsFolder: path.resolve(folder) });
    log.info({ folder }, "migrations applied");
  } finally {
    await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    await client.end();
  }
}
