// S1 · Payment: gateway timeout + duplicate (late) success callbacks.
// The order is recorded before the gateway call, so a timeout leaves it pending; the late,
// duplicated callback and the reconcile job settle it exactly once. Waiver => no order at all.
import { createHmac } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import { ADM, SEED, SIM, call, candidate, closeDb, q, seed, until } from "./admissions-helpers.ts";

const PAYMENT_SECRET = process.env.PAYMENT_SECRET ?? "local-dev-payment-secret";
const sign = (body: string) => createHmac("sha256", PAYMENT_SECRET).update(body).digest("hex");

describe("S1 payment: timeout and duplicate success", () => {
  afterAll(closeDb);

  test("settles exactly once, never regresses, waiver creates no order", async () => {
    // Waiver rate 0.5 over 12 applicants gives both kinds. The tag makes order ids new for this
    // run: the gateway simulator remembers orders (and their settlement) across our seeds.
    const tag = `s1${Date.now().toString(36)}`;
    const s = await seed({ applicants: 12, centres: 3, seed: SEED, paid: false, waiverRate: 0.5, tag });
    expect(s.feePaying.length).toBeGreaterThanOrEqual(2);
    expect(s.waived.length).toBeGreaterThanOrEqual(1);
    const [payer, other] = s.feePaying as { candidateId: string; applicationId: string }[];
    const waivedApp = (s.waived as { candidateId: string; applicationId: string }[])[0]!;
    const app = payer!.applicationId;
    const orderId = `fee-${app}`;
    expect((await call("GET", `${SIM}/orders/${orderId}`)).status).toBe(404);

    // Faults: POST /orders answers 504 (after recording), callback is late and sent twice.
    const f = await call("PUT", `${SIM}/__faults/orders/${orderId}`, { timeout: true, duplicateCallback: true, lateCallbackMs: 3000 });
    expect(f.status).toBe(200);

    const auth = candidate(payer!.candidateId);
    const first = await call("POST", `${ADM}/applications/${app}/pay`, {}, auth);
    expect([200, 202]).toContain(first.status);
    expect(first.body.orderId).toBe(orderId);
    // Retry while the gateway still times out: same single order, still not double charged.
    const retry = await call("POST", `${ADM}/applications/${app}/pay`, {}, auth);
    expect([200, 202]).toContain(retry.status);
    expect(retry.body.orderId).toBe(orderId);

    // Another candidate cannot read this payment (404, not 403).
    const peek = await call("GET", `${ADM}/applications/${app}/payment`, undefined, candidate(other!.candidateId));
    expect(peek.status).toBe(404);

    const paid = await until(
      () => call("GET", `${ADM}/applications/${app}/payment`, undefined, auth),
      (r) => r.body?.status === "paid",
      60_000,
    );
    expect(paid.body.order.status).toBe("paid");
    expect(paid.body.ledger).toHaveLength(1);
    expect(paid.body.ledger[0].amount).toBe(paid.body.amount);

    // Both late callbacks arrive (3 s + duplicate); the ledger must still have one row.
    await until(
      () => q<{ callback_count: number }>("select callback_count from payment_orders where order_id = $1", [orderId]),
      (rows) => (rows[0]?.callback_count ?? 0) >= 2,
      30_000,
    );
    const ledger = await q("select * from payment_ledger where application_id = $1", [app]);
    expect(ledger).toHaveLength(1);

    // A forged/garbled callback is rejected and changes nothing.
    const bad = await call("POST", `${ADM}/payments/callback`, { orderId, status: "pending", amount: 1 }, undefined, {
      "x-payment-signature": "deadbeef",
    });
    expect(bad.status).toBe(401);
    // A correctly signed "pending" replay cannot move a settled order back.
    const replay = JSON.stringify({ orderId, status: "pending", amount: paid.body.amount });
    const back = await fetch(`${ADM}/payments/callback`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-payment-signature": sign(replay) },
      body: replay,
    });
    expect(back.status).toBe(200);
    const after = await call("GET", `${ADM}/applications/${app}/payment`, undefined, auth);
    expect(after.body.status).toBe("paid");
    expect(after.body.ledger).toHaveLength(1);

    // Disagreement: a signed "paid" callback for an order the gateway has never seen stays pending.
    const otherApp = other!.applicationId;
    const otherOrder = `fee-${otherApp}`;
    await q("insert into payment_orders(order_id, application_id, amount, status, created_at, updated_at) values ($1,$2,50000,'pending',now(),now())", [otherOrder, otherApp]);
    expect((await call("GET", `${SIM}/orders/${otherOrder}`)).status).toBe(404);
    const forged = JSON.stringify({ orderId: otherOrder, status: "paid", amount: 50000 });
    const r = await fetch(`${ADM}/payments/callback`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-payment-signature": sign(forged) },
      body: forged,
    });
    expect(r.status).toBe(200);
    const rows = await q("select status, disagreement from payment_orders where order_id = $1", [otherOrder]);
    expect(rows[0]).toMatchObject({ status: "pending", disagreement: true });
    expect(await q("select 1 from payment_ledger where application_id = $1", [otherApp])).toHaveLength(0);

    // Waiver: no order at the gateway, status waived, no ledger.
    const wapp = waivedApp.applicationId;
    const w = await call("POST", `${ADM}/applications/${wapp}/pay`, {}, candidate(waivedApp.candidateId));
    expect(w.status).toBe(200);
    expect(w.body.status).toBe("waived");
    expect((await call("GET", `${SIM}/orders/fee-${wapp}`)).status).toBe(404);
    expect(await q("select 1 from payment_orders where application_id = $1", [wapp])).toHaveLength(0);
    expect(await q("select 1 from payment_ledger where application_id = $1", [wapp])).toHaveLength(0);
  });
});
