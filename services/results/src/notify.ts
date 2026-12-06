import { and, eq, inArray, sql } from "drizzle-orm";
import {
  CORRELATION_HEADER,
  QUEUES,
  currentCorrelationId,
  log,
  now,
  once,
  type Envelope,
  type EventData,
} from "@ph/shared";
import type { Db } from "./db-types.ts";
import { notificationDeliveriesTable, resultRevisionsTable } from "./schema.ts";

const MAX_CANDIDATE_NOTIFICATIONS = 200;

function simulatorsUrl(): string {
  return process.env.SIMULATORS_URL ?? process.env.PAYMENT_URL ?? "http://simulators:3000";
}

async function postJson(
  url: string,
  body: unknown,
  correlationId: string,
): Promise<{ status: number; json: Record<string, unknown> | null; retryAfter?: string | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [CORRELATION_HEADER]: correlationId,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  let json: Record<string, unknown> | null = null;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-json response
  }
  return { status: res.status, json, retryAfter: res.headers.get("retry-after") };
}

async function sendSmsWithBackoff(
  baseUrl: string,
  to: string,
  message: string,
  correlationId: string,
): Promise<{ receiptId: string; status: "accepted" | "delivered" }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await postJson(`${baseUrl}/sms/send`, { to, message }, correlationId);
    if (res.status === 429) {
      const waitSec = Number(res.retryAfter ?? 1);
      await new Promise((r) => setTimeout(r, Math.max(200, Math.min(waitSec, 3) * 1000)));
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`SMS simulator returned HTTP ${res.status}`);
    }
    const receiptId = String(res.json?.id ?? "");
    // Check receipt once (2% silent drop in simulator leaves status as "accepted")
    if (receiptId) {
      try {
        const rRes = await fetch(`${baseUrl}/sms/receipts/${encodeURIComponent(receiptId)}`, {
          headers: { [CORRELATION_HEADER]: correlationId },
          signal: AbortSignal.timeout(2_000),
        });
        if (rRes.ok) {
          await rRes.body?.cancel();
          return { receiptId, status: "delivered" };
        }
        await rRes.body?.cancel();
      } catch {
        // ignore receipt probe failure
      }
    }
    return { receiptId, status: "accepted" };
  }
  throw new Error("SMS simulator rate-limited after retries");
}

async function sendWhatsapp(
  baseUrl: string,
  to: string,
  message: string,
  correlationId: string,
): Promise<{ receiptId: string; status: "accepted" }> {
  const res = await postJson(`${baseUrl}/whatsapp/send`, { to, message }, correlationId);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`WhatsApp simulator returned HTTP ${res.status}`);
  }
  return { receiptId: String(res.json?.id ?? ""), status: "accepted" };
}

/**
 * Handle `ResultRevisionPublished` on `results.notify`.
 * 1. Idempotently seeds delivery rows once per event (`once`).
 * 2. Executes only pending/failed rows so retries never duplicate already-sent channels.
 * 3. Throws if department delivery (or any channel) fails so BullMQ retries with backoff.
 */
export async function handleResultPublishedNotification(
  db: Db,
  event: Envelope,
): Promise<void> {
  const data = event.data as EventData<"ResultRevisionPublished">;
  const correlationId = event.correlationId || currentCorrelationId() || "notify";
  const nowIso = new Date(now()).toISOString();

  await db.transaction(async (tx) => {
    if (!(await once(tx, event.id, QUEUES.resultsNotify))) return;

    const targets = data.changedCandidates.slice(0, MAX_CANDIDATE_NOTIFICATIONS);
    const rows: Array<{
      revision: number;
      channel: string;
      target: string;
      status: string;
      updatedAt: string;
    }> = [
      {
        revision: data.revision,
        channel: "department",
        target: "department",
        status: "pending",
        updatedAt: nowIso,
      },
    ];

    for (const candidateId of targets) {
      rows.push({
        revision: data.revision,
        channel: "sms",
        target: candidateId,
        status: "pending",
        updatedAt: nowIso,
      });
      rows.push({
        revision: data.revision,
        channel: "whatsapp",
        target: candidateId,
        status: "pending",
        updatedAt: nowIso,
      });
    }

    for (let i = 0; i < rows.length; i += 500) {
      await tx
        .insert(notificationDeliveriesTable)
        .values(rows.slice(i, i + 500))
        .onConflictDoNothing();
    }
  });

  const pending = await db
    .select()
    .from(notificationDeliveriesTable)
    .where(
      and(
        eq(notificationDeliveriesTable.revision, data.revision),
        inArray(notificationDeliveriesTable.status, ["pending", "failed"]),
      ),
    );

  if (pending.length === 0) return;

  const [revMeta] = await db
    .select()
    .from(resultRevisionsTable)
    .where(eq(resultRevisionsTable.revision, data.revision));

  const baseUrl = simulatorsUrl();
  const failures: string[] = [];

  for (const item of pending) {
    const ts = new Date(now()).toISOString();
    try {
      if (item.channel === "department") {
        const res = await postJson(
          `${baseUrl}/department/results`,
          {
            revision: data.revision,
            reason: data.reason,
            publishAt: data.publishAt,
            candidateCount: revMeta?.candidateCount ?? data.changedCandidates.length,
            changedCount: data.changedCandidates.length,
            keyVersions: revMeta?.keyVersions ?? {},
            normalisationVersion: revMeta?.normalisationVersion ?? 1,
          },
          correlationId,
        );
        if (res.status < 200 || res.status >= 300) {
          throw new Error(`Department endpoint returned HTTP ${res.status}`);
        }
        await db
          .update(notificationDeliveriesTable)
          .set({
            status: "delivered",
            attempts: sql`${notificationDeliveriesTable.attempts} + 1`,
            lastError: null,
            updatedAt: ts,
          })
          .where(eq(notificationDeliveriesTable.id, item.id));
      } else if (item.channel === "sms") {
        const msg = `ParikshaHub result revision ${data.revision} published (${data.reason}). Check portal at ${data.publishAt}.`;
        const { receiptId, status } = await sendSmsWithBackoff(baseUrl, item.target, msg, correlationId);
        await db
          .update(notificationDeliveriesTable)
          .set({
            status,
            receiptId,
            attempts: sql`${notificationDeliveriesTable.attempts} + 1`,
            lastError: null,
            updatedAt: ts,
          })
          .where(eq(notificationDeliveriesTable.id, item.id));
      } else if (item.channel === "whatsapp") {
        const msg = `ParikshaHub result revision ${data.revision}: ${data.reason}`;
        const { receiptId, status } = await sendWhatsapp(baseUrl, item.target, msg, correlationId);
        await db
          .update(notificationDeliveriesTable)
          .set({
            status,
            receiptId,
            attempts: sql`${notificationDeliveriesTable.attempts} + 1`,
            lastError: null,
            updatedAt: ts,
          })
          .where(eq(notificationDeliveriesTable.id, item.id));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push(`${item.channel}:${item.target} (${message})`);
      await db
        .update(notificationDeliveriesTable)
        .set({
          status: "failed",
          attempts: sql`${notificationDeliveriesTable.attempts} + 1`,
          lastError: message,
          updatedAt: ts,
        })
        .where(eq(notificationDeliveriesTable.id, item.id));
    }
  }

  if (failures.length > 0) {
    log.warn({ revision: data.revision, failureCount: failures.length, sample: failures.slice(0, 3) }, "notification deliveries failed; retrying");
    throw new Error(`notification delivery failures (${failures.length}): ${failures[0]}`);
  }

  log.info(
    { revision: data.revision, deliveredCount: pending.length },
    "completed notification deliveries for published revision",
  );
}
