// S7 · Hub upload: a hub breaks off mid-batch, resumes, and re-uploads a sheet.
// Drives the simulator hub (POST /__hub/run) against exam's /hub/batches API and checks every
// sheet is stored exactly once (unique sha256), with checksum and manifest rules enforced.
import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import pg from "pg";
import { afterAll, describe, expect, test } from "vitest";

const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:8080";
const EXAM = `${GATEWAY}/api/exam`;
const SIM = process.env.SIMULATORS_URL ?? "http://simulators:3000";
const SEED = Number(process.env.SEED ?? 42);
const N = 30;
const secret = process.env.JWT_SECRET ?? "local-dev-jwt-secret-change-me";
const hub = jwt.sign({ role: "hub" }, secret, { algorithm: "HS256", subject: "hub1", expiresIn: "1h" });
const pool = new pg.Pool({ connectionString: process.env.EXAM_DATABASE_URL ?? "postgres://exam:exam@postgres:5432/exam", max: 2 });

async function post(url: string, body: unknown, auth?: string) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const runHub = (extra: Record<string, unknown>) => post(`${SIM}/__hub/run`, { sheets: N, seed: SEED, ...extra }, hub);

describe("S7 hub upload: resume and duplicate", () => {
  afterAll(() => pool.end());

  test("break, resume, duplicate -> every sheet stored exactly once", async () => {
    expect((await post(`${EXAM}/__test/reset`, {})).status).toBe(200);

    // 1. Hub uploads 10 sheets and breaks off.
    const first = await runHub({ breakAfter: 10 });
    expect(first.status).toBe(200);
    expect(first.body.received).toHaveLength(10);
    expect(first.body.missing).toHaveLength(N - 10);
    const batchId = first.body.batchId as string;

    // 2. Resumes: only missing sheets are sent; it also re-uploads one sheet (duplicate).
    const second = await runHub({ breakAfter: 5, duplicate: true });
    expect(second.body.batchId).toBe(batchId); // same manifest => same batch (idempotent)
    expect(second.body.received).toHaveLength(15);

    // 3. Finishes, again with a duplicate re-upload.
    const third = await runHub({ duplicate: true });
    expect(third.body.received).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    expect(third.body.missing).toEqual([]);

    // 4. A complete batch run again uploads nothing new; its duplicate is a no-op.
    const fourth = await runHub({ duplicate: true });
    expect(fourth.body.missing).toEqual([]);

    // Status endpoint agrees.
    const status = await fetch(`${EXAM}/hub/batches/${batchId}`, { headers: { authorization: `Bearer ${hub}` } });
    expect(((await status.json()) as any).missing).toEqual([]);

    // Every sheet stored exactly once: N rows, N distinct sha256, all linked from the batch.
    const { rows } = await pool.query(
      `select count(*)::int n, count(distinct sha256)::int shas, count(distinct candidate_id)::int candidates from sheets`,
    );
    expect(rows[0]).toEqual({ n: N, shas: N, candidates: N });
    const linked = await pool.query(
      `select count(*)::int n from hub_batch_sheets b join sheets s on s.id = b.sheet_id and s.sha256 = b.sha256
       where b.batch_id = $1 and b.received_at is not null`,
      [batchId],
    );
    expect(linked.rows[0].n).toBe(N);

    // Checksum enforcement: wrong bytes for a sheet number are rejected; unknown batch is 404.
    const bad = await fetch(`${EXAM}/hub/batches/${batchId}/sheets/1`, {
      method: "PUT",
      headers: { authorization: `Bearer ${hub}`, "content-type": "application/octet-stream" },
      body: "not the sheet",
    });
    expect(bad.status).toBe(200); // sheet 1 already received: re-upload is a no-op
    const fresh = `manual-${SEED}-${Date.now()}`;
    const body = JSON.stringify({ candidateId: `cand-${fresh}`, shift: "S1", answers: "A".repeat(150) });
    const sha = createHash("sha256").update(body).digest("hex");
    const reg = await post(`${EXAM}/hub/batches`, { batchId: fresh, sheets: [{ sheetNo: 1, sha256: sha }] }, hub);
    expect(reg.status).toBe(201);
    const again = await post(`${EXAM}/hub/batches`, { batchId: fresh, sheets: [{ sheetNo: 1, sha256: sha }] }, hub);
    expect(again.status).toBe(200);
    const mismatch = await fetch(`${EXAM}/hub/batches/${fresh}/sheets/1`, {
      method: "PUT",
      headers: { authorization: `Bearer ${hub}` },
      body: body + " ",
    });
    expect(mismatch.status).toBe(400);
    const ok = await fetch(`${EXAM}/hub/batches/${fresh}/sheets/1`, { method: "PUT", headers: { authorization: `Bearer ${hub}` }, body });
    expect(ok.status).toBe(201);
    const unknown = await fetch(`${EXAM}/hub/batches/nope/sheets/1`, { method: "PUT", headers: { authorization: `Bearer ${hub}` }, body });
    expect(unknown.status).toBe(404);
    const noAuth = await fetch(`${EXAM}/hub/batches/${batchId}`);
    expect(noAuth.status).toBe(401);
  });
});
