// S10 · Revised answer key: S1 key v2 changes 3 answers and drops 1 question.
// Keys are immutable; a new scoring run with the revised key rescoring every sheet; marks match an
// independent calculation; /candidates/:id/explain lists exactly the changed questions; the final
// run's ScoresChunk + ScoringRunCompleted go through the outbox to Results' queue.
import { Redis } from "ioredis";
import jwt from "jsonwebtoken";
import pg from "pg";
import { afterAll, describe, expect, test } from "vitest";

const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:8080";
const EXAM = `${GATEWAY}/api/exam`;
const SIM = process.env.SIMULATORS_URL ?? "http://simulators:3000";
const SEED = Number(process.env.SEED ?? 42);
const secret = process.env.JWT_SECRET ?? "local-dev-jwt-secret-change-me";
const tok = (sub: string, role: string) => jwt.sign({ role }, secret, { algorithm: "HS256", subject: sub, expiresIn: "1h" });
const board = tok("board", "board");
const hub = tok("hub1", "hub");
const pool = new pg.Pool({ connectionString: process.env.EXAM_DATABASE_URL ?? "postgres://exam:exam@postgres:5432/exam", max: 2 });
const redis = new Redis(process.env.REDIS_URL ?? "redis://redis:6379", { maxRetriesPerRequest: 3 });

async function call(method: string, url: string, body?: unknown, auth = board) {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${auth}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(v).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

function lcgKey(seed: number): string {
  let x = seed >>> 0;
  let out = "";
  for (let i = 0; i < 150; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out += "ABCD"[x >>> 30]!;
  }
  return out;
}

// Independent scorer (quarter-points): +4 correct, -1 wrong, 0 blank, dropped +4 for everyone.
function expected(key: { answers: string; dropped: number[]; multi: Record<string, string> }, answers: string) {
  let qp = 0, correct = 0, wrong = 0, blank = 0;
  for (let q = 1; q <= 150; q++) {
    const a = answers[q - 1]!;
    if (key.dropped.includes(q)) { qp += 4; correct++; continue; }
    const accepted = key.multi[String(q)] ?? key.answers[q - 1]!;
    if (a === "-") blank++;
    else if (accepted.includes(a)) { qp += 4; correct++; }
    else { qp -= 1; wrong++; }
  }
  return { quarter_points: qp, correct, wrong, blank };
}

describe("S10 revised key", () => {
  afterAll(async () => {
    await pool.end();
    redis.disconnect();
  });

  test("revised key rescoring, explain diff, final run delivered to Results", async () => {
    expect((await call("POST", `${EXAM}/__test/reset`, {})).status).toBe(200);
    const tag = `s10-${SEED}-${Date.now().toString(36)}`;
    const roster = ["S1", "S1", "S1", "S2", "S2", "S3"].map((shift, i) => ({ candidateId: `${tag}-c${i + 1}`, shift }));
    const up = await call("POST", `${SIM}/__hub/run`, { sheets: roster, seed: SEED }, hub);
    expect(up.status).toBe(200);
    expect(up.body.missing).toEqual([]);

    // Keys v1 for every shift (S2 q5 accepts A or B), S1 v2: 3 answers changed + q40 dropped.
    const v1 = {
      S1: { answers: lcgKey(SEED + 1), dropped: [] as number[], multi: {} as Record<string, string> },
      S2: { answers: lcgKey(SEED + 2), dropped: [] as number[], multi: { "5": "AB" } as Record<string, string> },
      S3: { answers: lcgKey(SEED + 3), dropped: [] as number[], multi: {} as Record<string, string> },
    };
    const flip = (c: string) => "ABCD"[("ABCD".indexOf(c) + 1) % 4]!;
    const s1v2Answers = v1.S1.answers.split("").map((c, i) => ([10, 20, 30].includes(i + 1) ? flip(c) : c)).join("");
    const s1v2 = { answers: s1v2Answers, dropped: [40], multi: {} as Record<string, string> };
    for (const [shift, k] of Object.entries(v1)) {
      expect((await call("POST", `${EXAM}/keys`, { shift, version: 1, ...k })).status).toBe(201);
    }
    expect((await call("POST", `${EXAM}/keys`, { shift: "S1", version: 2, ...s1v2 })).status).toBe(201);
    // Immutable: identical repost is fine, a changed v1 is refused.
    expect((await call("POST", `${EXAM}/keys`, { shift: "S1", version: 1, ...v1.S1 })).status).toBe(200);
    expect((await call("POST", `${EXAM}/keys`, { shift: "S1", version: 1, ...s1v2 })).status).toBe(409);

    const startRun = async (keyVersions: Record<string, number>, final: boolean) => {
      const r = await call("POST", `${EXAM}/scoring/runs`, { keyVersions, final });
      expect(r.status).toBe(202);
      expect(r.body.sheetCount).toBe(roster.length);
      await until(() => call("GET", `${EXAM}/scoring/runs/${r.body.runId}`), (x) => x.body.status === "done");
      return r.body.runId as string;
    };
    const run1 = await startRun({ S1: 1, S2: 1, S3: 1 }, false);
    const run2 = await startRun({ S1: 2, S2: 1, S3: 1 }, true);

    const { rows: sheetRows } = await pool.query("select id, candidate_id, shift, answers from sheets order by candidate_id");
    expect(sheetRows).toHaveLength(roster.length);
    for (const s of sheetRows) {
      const k1 = v1[s.shift as "S1" | "S2" | "S3"];
      const k2 = s.shift === "S1" ? s1v2 : k1;
      const { rows } = await pool.query(
        "select scoring_run_id, key_version, quarter_points, correct, wrong, blank from scores where sheet_id = $1",
        [s.id],
      );
      const r1 = rows.find((r) => r.scoring_run_id === run1);
      const r2 = rows.find((r) => r.scoring_run_id === run2);
      expect({ quarter_points: r1.quarter_points, correct: r1.correct, wrong: r1.wrong, blank: r1.blank }).toEqual(expected(k1, s.answers));
      expect({ quarter_points: r2.quarter_points, correct: r2.correct, wrong: r2.wrong, blank: r2.blank }).toEqual(expected(k2, s.answers));
      expect(r2.key_version).toBe(s.shift === "S1" ? 2 : 1);
      if (s.shift !== "S1") expect(r2.quarter_points).toBe(r1.quarter_points);
    }

    // Explain for an S1 candidate: exactly the 3 changed answers + the dropped question.
    const s1 = sheetRows.find((s) => s.shift === "S1")!;
    const ex = await call("GET", `${EXAM}/candidates/${s1.candidate_id}/explain?from=${run1}&to=${run2}`, undefined, tok(s1.candidate_id, "candidate"));
    expect(ex.status).toBe(200);
    expect(ex.body.changes.map((c: any) => c.q)).toEqual([10, 20, 30, 40]);
    expect(ex.body.changes.find((c: any) => c.q === 40)).toMatchObject({ to: { accepted: "DROPPED", marks: 4 }, reason: "question dropped" });
    expect(ex.body.delta).toBe(expected(s1v2, s1.answers).quarter_points - expected(v1.S1, s1.answers).quarter_points);
    expect(ex.body.changes.reduce((n: number, c: any) => n + c.delta, 0)).toBe(ex.body.delta);
    // Another candidate cannot see it.
    const other = sheetRows.find((s) => s.candidate_id !== s1.candidate_id)!;
    expect((await call("GET", `${EXAM}/candidates/${s1.candidate_id}/explain?from=${run1}&to=${run2}`, undefined, tok(other.candidate_id, "candidate"))).status).toBe(404);

    // Results receives the final run: events relayed from the outbox to the results.events queue.
    const events = await until(
      () => pool.query(
        `select id, type, data, published_at from outbox where data->>'scoringRunId' = $1 order by seq`, [run2]).then((r) => r.rows),
      (rows) => rows.length === 2 && rows.every((r) => r.published_at),
    );
    expect(events.map((e) => e.type)).toEqual(["ScoresChunk", "ScoringRunCompleted"]);
    expect(events[0].data).toMatchObject({ final: true, keyVersions: { S1: 2, S2: 1, S3: 1 }, chunkNo: 0, totalChunks: 1 });
    expect(events[0].data.rows).toHaveLength(roster.length);
    expect(events[1].data).toMatchObject({ final: true, totalChunks: 1, sheetCount: roster.length, pendingReview: 0 });
    for (const e of events) {
      const job = await redis.hgetall(`bull:results.events:${e.id}__results.events`);
      expect(job.name).toBe(e.type);
      expect(JSON.parse(job.data!).data.scoringRunId).toBe(run2);
    }
  });
});
