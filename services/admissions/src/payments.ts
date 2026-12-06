import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, lt, sql } from "drizzle-orm";
import { HttpError, currentCorrelationId, log, now } from "@ph/shared";
import { db } from "./db.ts";
import { applications, paymentLedger, paymentOrders } from "./schema.ts";

const PAYMENT_URL = () => process.env.PAYMENT_URL ?? "http://simulators:3000";
const secret = () => process.env.PAYMENT_SECRET ?? "";

export const orderIdFor = (applicationId: string) => `fee-${applicationId}`;

interface GatewayOrder {
  id: string;
  amount: number;
  status: string;
}

async function gateway(path: string, init?: RequestInit): Promise<{ status: number; body?: GatewayOrder }> {
  const res = await fetch(`${PAYMENT_URL()}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-correlation-id": currentCorrelationId() ?? "",
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let body: GatewayOrder | undefined;
  try {
    body = text ? (JSON.parse(text) as GatewayOrder) : undefined;
  } catch {
    body = undefined;
  }
  return { status: res.status, body };
}

/** Query the gateway; null when unreachable. */
export async function queryOrder(orderId: string): Promise<{ status: number; body?: GatewayOrder } | null> {
  try {
    return await gateway(`/orders/${encodeURIComponent(orderId)}`);
  } catch (err) {
    log.warn({ err: (err as Error).message, orderId }, "payment status query failed");
    return null;
  }
}

/**
 * Mark the order paid exactly once. Status only ever moves pending -> paid; the ledger row
 * is unique on (application_id, kind) so duplicate callbacks/reconciles cannot double count.
 */
export async function settle(orderId: string, amount: number, source: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.orderId, orderId)).for("update");
    if (!order) return false;
    if (order.amount !== amount) {
      await tx.update(paymentOrders).set({ disagreement: true, updatedAt: iso() }).where(eq(paymentOrders.orderId, orderId));
      log.warn({ orderId, expected: order.amount, got: amount }, "payment amount mismatch; staying pending");
      return false;
    }
    const at = iso();
    const inserted = await tx
      .insert(paymentLedger)
      .values({ applicationId: order.applicationId, orderId, kind: "fee", amount, source, createdAt: at })
      .onConflictDoNothing()
      .returning({ id: paymentLedger.id });
    if (order.status !== "paid") {
      await tx
        .update(paymentOrders)
        .set({ status: "paid", gatewayStatus: "paid", settledBy: source, settledAt: at, updatedAt: at })
        .where(eq(paymentOrders.orderId, orderId));
    }
    await tx
      .update(applications)
      .set({ paymentStatus: "paid", updatedAt: at })
      .where(and(eq(applications.id, order.applicationId), sql`${applications.paymentStatus} <> 'paid'`));
    if (inserted.length) log.info({ orderId, source }, "payment settled");
    return inserted.length > 0;
  });
}

const iso = () => new Date(now()).toISOString();

/** Candidate starts (or retries) payment. Idempotent: one order per application. */
export async function pay(applicationId: string) {
  const prepared = await db.transaction(async (tx) => {
    const [app] = await tx.select().from(applications).where(eq(applications.id, applicationId)).for("update");
    if (!app) throw new HttpError(404, "NOT_FOUND", "application not found");
    if (app.feeWaived || app.paymentStatus === "waived") {
      if (app.paymentStatus !== "waived") {
        await tx.update(applications).set({ paymentStatus: "waived", updatedAt: iso() }).where(eq(applications.id, app.id));
      }
      return { done: { status: "waived" as const, orderId: null, amount: 0 } };
    }
    const orderId = orderIdFor(app.id);
    if (app.paymentStatus === "paid") return { done: { status: "paid" as const, orderId, amount: app.feeAmount } };
    const at = iso();
    await tx
      .insert(paymentOrders)
      .values({ orderId, applicationId: app.id, amount: app.feeAmount, status: "pending", createdAt: at, updatedAt: at })
      .onConflictDoNothing();
    await tx.update(applications).set({ paymentStatus: "pending", updatedAt: at }).where(eq(applications.id, app.id));
    return { orderId, amount: app.feeAmount };
  });
  if ("done" in prepared && prepared.done) return prepared.done;
  const { orderId, amount } = prepared as { orderId: string; amount: number };

  // The order row is committed before the gateway call, so a timeout leaves a pending order
  // that the callback or the reconcile job settles later.
  try {
    const res = await gateway("/orders", { method: "POST", body: JSON.stringify({ id: orderId, amount }) });
    if ((res.status === 200 || res.status === 201) && res.body?.status === "paid") {
      await confirmWithGateway(orderId, "create");
    } else if (res.status >= 400) {
      log.warn({ orderId, status: res.status }, "payment gateway did not confirm order creation");
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, orderId }, "payment gateway request failed; order stays pending");
  }
  const [order] = await db.select().from(paymentOrders).where(eq(paymentOrders.orderId, orderId));
  return { status: order?.status ?? "pending", orderId, amount };
}

/** Ask the gateway for the truth and settle only if it agrees the order is paid for the right amount. */
export async function confirmWithGateway(orderId: string, source: string): Promise<"paid" | "pending" | "unknown"> {
  const res = await queryOrder(orderId);
  if (!res) return "unknown";
  if (res.status === 404) return "pending";
  if (res.status === 200 && res.body) {
    await db
      .update(paymentOrders)
      .set({ gatewayStatus: res.body.status, updatedAt: iso() })
      .where(and(eq(paymentOrders.orderId, orderId), sql`${paymentOrders.status} <> 'paid'`));
    if (res.body.status === "paid") {
      await settle(orderId, res.body.amount, source);
      return "paid";
    }
    return "pending";
  }
  return "unknown";
}

export function verifySignature(raw: Buffer, signature: string | undefined): boolean {
  if (!signature || !secret()) return false;
  const expected = createHmac("sha256", secret()).update(raw).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Signed gateway callback. A valid signature is necessary but not sufficient: the status is
 * confirmed with a status query; if they disagree the order stays pending for reconcile.
 */
export async function handleCallback(raw: Buffer, signature: string | undefined) {
  if (!verifySignature(raw, signature)) throw new HttpError(401, "BAD_SIGNATURE", "invalid payment signature");
  let body: { orderId?: unknown; status?: unknown; amount?: unknown };
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpError(400, "BAD_JSON", "callback body is not JSON");
  }
  const orderId = String(body.orderId ?? "");
  const [order] = await db.select().from(paymentOrders).where(eq(paymentOrders.orderId, orderId));
  if (!order) {
    log.warn({ orderId }, "callback for unknown order");
    return { orderId, status: "unknown-order" };
  }
  await db
    .update(paymentOrders)
    .set({ callbackCount: sql`${paymentOrders.callbackCount} + 1`, updatedAt: iso() })
    .where(eq(paymentOrders.orderId, orderId));
  if (order.status === "paid") return { orderId, status: "paid", duplicate: true };

  const truth = await queryOrder(orderId);
  const agrees =
    body.status === "paid" &&
    truth?.status === 200 &&
    truth.body?.status === "paid" &&
    truth.body.amount === body.amount &&
    body.amount === order.amount;
  if (!agrees) {
    await db
      .update(paymentOrders)
      .set({ disagreement: true, gatewayStatus: truth?.body?.status ?? `http-${truth?.status ?? "error"}`, updatedAt: iso() })
      .where(eq(paymentOrders.orderId, orderId));
    log.warn({ orderId, callback: body.status, gateway: truth?.body?.status ?? truth?.status }, "callback disagrees with status query; staying pending");
    return { orderId, status: "pending", disagreement: true };
  }
  await settle(orderId, order.amount, "callback");
  return { orderId, status: "paid" };
}

/** Reconcile pending orders: re-query the gateway; re-create the order if the gateway never saw it. */
export async function reconcilePending(limit = 100) {
  const cutoff = new Date(now() - 1000).toISOString();
  const pending = await db
    .select()
    .from(paymentOrders)
    .where(and(eq(paymentOrders.status, "pending"), lt(paymentOrders.updatedAt, cutoff)))
    .orderBy(asc(paymentOrders.updatedAt))
    .limit(limit);
  for (const order of pending) {
    await db
      .update(paymentOrders)
      .set({ reconcileAttempts: sql`${paymentOrders.reconcileAttempts} + 1`, updatedAt: iso() })
      .where(eq(paymentOrders.orderId, order.orderId));
    const res = await queryOrder(order.orderId);
    if (res?.status === 404) {
      // Gateway never recorded it (request lost before reaching it): create again, idempotently.
      await gateway("/orders", { method: "POST", body: JSON.stringify({ id: order.orderId, amount: order.amount }) }).catch(() => null);
      continue;
    }
    if (res?.status === 200 && res.body?.status === "paid") await settle(order.orderId, res.body.amount, "reconcile");
  }
  return pending.length;
}

export async function paymentView(applicationId: string) {
  const [app] = await db.select().from(applications).where(eq(applications.id, applicationId));
  if (!app) throw new HttpError(404, "NOT_FOUND", "application not found");
  const [order] = await db.select().from(paymentOrders).where(eq(paymentOrders.applicationId, applicationId));
  const ledger = await db.select().from(paymentLedger).where(eq(paymentLedger.applicationId, applicationId));
  return {
    applicationId,
    status: app.paymentStatus,
    feeWaived: app.feeWaived,
    amount: app.feeAmount,
    order: order ?? null,
    ledger,
  };
}
