import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import express from "express";
import { z } from "zod";
import {
  HttpError,
  assertCanRead,
  createApp,
  createDb,
  emit,
  jobId,
  listen,
  log,
  makeQueue,
  now,
  onShutdown,
  requireRole,
  runMigrations,
  s3,
} from "@ph/shared";
import * as schema from "./schema.ts";
import { answerKeys, hubBatchSheets, hubBatches, scoringRuns, sheets } from "./schema.ts";
import { scoreSheet } from "./scoring.ts";

const SERVICE = "exam";
const here = path.dirname(fileURLToPath(import.meta.url));
const iso = () => new Date(now()).toISOString();
const SHIFTS = ["S1", "S2", "S3"] as const;
export const QUEUE_SCORING = "exam.scoring";
const CHUNK = 500;

await runMigrations(path.join(here, "../drizzle"));
const db = createDb(process.env.DATABASE_URL, schema);

const app = createApp(SERVICE, {
  health: async () => {
    await db.execute(sql`select 1`);
  },
});

app.get("/", (_req, res) => {
  res.json({ service: SERVICE, message: "exam: hub uploads, answer keys, scoring" });
});

// ---------------------------------------------------------------- hub uploads (S7)

const manifestInput = z.object({
  batchId: z.string().min(1).max(200),
  sheets: z
    .array(z.object({ sheetNo: z.number().int().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/) }))
    .min(1)
    .max(100_000),
});

/** Register a batch manifest. Idempotent: the same manifest again is 200; a different one is 409. */
app.post("/hub/batches", requireRole("hub", "board"), async (req, res) => {
  const input = manifestInput.parse(req.body);
  const numbers = new Set(input.sheets.map((s) => s.sheetNo));
  if (numbers.size !== input.sheets.length) throw new HttpError(400, "DUPLICATE_SHEET_NO", "sheetNo must be unique");
  const manifestHash = createHash("sha256")
    .update(JSON.stringify([...input.sheets].sort((a, b) => a.sheetNo - b.sheetNo)))
    .digest("hex");
  const created = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(hubBatches)
      .values({ batchId: input.batchId, hub: req.user!.sub, sheetCount: input.sheets.length, manifestHash, createdAt: iso() })
      .onConflictDoNothing()
      .returning({ batchId: hubBatches.batchId });
    if (inserted.length === 0) {
      const [existing] = await tx.select().from(hubBatches).where(eq(hubBatches.batchId, input.batchId));
      if (existing!.manifestHash !== manifestHash) throw new HttpError(409, "MANIFEST_CONFLICT", "batch exists with a different manifest");
      return false;
    }
    for (let i = 0; i < input.sheets.length; i += 5000) {
      await tx.insert(hubBatchSheets).values(
        input.sheets.slice(i, i + 5000).map((s) => ({ batchId: input.batchId, sheetNo: s.sheetNo, sha256: s.sha256 })),
      );
    }
    return true;
  });
  res.status(created ? 201 : 200).json(await batchStatus(input.batchId));
});

async function batchStatus(batchId: string) {
  const rows = await db
    .select({ sheetNo: hubBatchSheets.sheetNo, receivedAt: hubBatchSheets.receivedAt })
    .from(hubBatchSheets)
    .where(eq(hubBatchSheets.batchId, batchId))
    .orderBy(asc(hubBatchSheets.sheetNo));
  if (rows.length === 0) throw new HttpError(404, "NOT_FOUND", "unknown batch");
  return {
    batchId,
    received: rows.filter((r) => r.receivedAt).map((r) => r.sheetNo),
    missing: rows.filter((r) => !r.receivedAt).map((r) => r.sheetNo),
  };
}

app.get("/hub/batches/:batchId", requireRole("hub", "board"), async (req, res) => {
  res.json(await batchStatus(String(req.params.batchId)));
});

const sheetBody = z.object({
  candidateId: z.string().min(1),
  shift: z.enum(SHIFTS),
  answers: z.string().regex(/^[ABCD\-?]{150}$/),
});

/** Upload one sheet's raw bytes. sha256 must match the manifest; re-upload is a 200 no-op. */
app.put(
  "/hub/batches/:batchId/sheets/:sheetNo",
  requireRole("hub", "board"),
  express.raw({ type: () => true, limit: "1mb" }),
  async (req, res) => {
    const batchId = String(req.params.batchId);
    const sheetNo = Number(req.params.sheetNo);
    const [entry] = await db
      .select()
      .from(hubBatchSheets)
      .where(and(eq(hubBatchSheets.batchId, batchId), eq(hubBatchSheets.sheetNo, sheetNo)));
    if (!entry) throw new HttpError(404, "NOT_FOUND", "unknown batch or sheet number");
    if (entry.receivedAt) return void res.json({ batchId, sheetNo, sheetId: entry.sheetId, status: "already-received" });

    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== entry.sha256) throw new HttpError(400, "CHECKSUM_MISMATCH", "sha256 of body does not match the manifest");

    let parsed: z.infer<typeof sheetBody>;
    try {
      parsed = sheetBody.parse(JSON.parse(bytes.toString("utf8")));
    } catch {
      log.error({ alert: true, batchId, sheetNo, sha256 }, "ALERT unparsable sheet");
      throw new HttpError(422, "UNPARSABLE_SHEET", "sheet image could not be read");
    }

    const imageKey = `sheets/${sha256}`;
    await s3.put("sheets", sha256, bytes, "application/octet-stream");
    const sheetId = `sh-${sha256.slice(0, 20)}`;
    const result = await db.transaction(async (tx) => {
      await tx
        .insert(sheets)
        .values({
          id: sheetId,
          sha256,
          candidateId: parsed.candidateId,
          shift: parsed.shift,
          imageKey,
          answers: parsed.answers,
          status: parsed.answers.includes("?") ? "review" : "ok",
          receivedAt: iso(),
        })
        .onConflictDoNothing();
      const [stored] = await tx.select({ id: sheets.id }).from(sheets).where(eq(sheets.sha256, sha256));
      if (!stored) return null; // same candidate already has a different sheet
      await tx
        .update(hubBatchSheets)
        .set({ sheetId: stored.id, receivedAt: iso() })
        .where(and(eq(hubBatchSheets.batchId, batchId), eq(hubBatchSheets.sheetNo, sheetNo)));
      return stored.id;
    });
    if (!result) throw new HttpError(409, "DUPLICATE_CANDIDATE_SHEET", "candidate already has a different sheet");
    res.status(201).json({ batchId, sheetNo, sheetId: result, status: "received" });
  },
);

// ---------------------------------------------------------------- keys + scoring (S10)

const keyInput = z.object({
  shift: z.enum(SHIFTS),
  version: z.number().int().min(1),
  answers: z.string().regex(/^[ABCD]{150}$/),
  multi: z.record(z.string().regex(/^\d+$/), z.string().regex(/^[ABCD]{1,4}$/)).default({}),
  dropped: z.array(z.number().int().min(1).max(150)).default([]),
});

/** Keys are immutable per (shift, version): same body again = 200, different body = 409. */
app.post("/keys", requireRole("board"), async (req, res) => {
  const k = keyInput.parse(req.body);
  const dropped = [...new Set(k.dropped)].sort((a, b) => a - b);
  const inserted = await db
    .insert(answerKeys)
    .values({ shift: k.shift, version: k.version, answers: k.answers, multi: k.multi, dropped, createdAt: iso() })
    .onConflictDoNothing()
    .returning({ shift: answerKeys.shift });
  const [stored] = await db.select().from(answerKeys).where(and(eq(answerKeys.shift, k.shift), eq(answerKeys.version, k.version)));
  if (!inserted.length) {
    const same =
      stored!.answers === k.answers && JSON.stringify(stored!.dropped) === JSON.stringify(dropped) &&
      JSON.stringify(Object.entries(stored!.multi).sort()) === JSON.stringify(Object.entries(k.multi).sort());
    if (!same) throw new HttpError(409, "KEY_IMMUTABLE", `key ${k.shift} v${k.version} already exists with different content`);
  }
  res.status(inserted.length ? 201 : 200).json(stored);
});

const runInput = z.object({
  keyVersions: z.object({ S1: z.number().int().min(1), S2: z.number().int().min(1), S3: z.number().int().min(1) }),
  final: z.boolean().default(false),
});

app.post("/scoring/runs", requireRole("board"), async (req, res) => {
  const input = runInput.parse(req.body);
  for (const shift of SHIFTS) {
    const [k] = await db
      .select({ v: answerKeys.version })
      .from(answerKeys)
      .where(and(eq(answerKeys.shift, shift), eq(answerKeys.version, input.keyVersions[shift])));
    if (!k) throw new HttpError(409, "KEY_MISSING", `no key ${shift} v${input.keyVersions[shift]}`);
  }
  const scorable = await db.select({ id: sheets.id }).from(sheets).where(eq(sheets.status, "ok")).orderBy(asc(sheets.id));
  const [{ review }] = (await db
    .select({ review: sql<number>`count(*)::int` })
    .from(sheets)
    .where(eq(sheets.status, "review"))) as [{ review: number }];
  const runId = `score-${randomUUID().slice(0, 8)}`;
  const parts: string[][] = [];
  for (let i = 0; i < scorable.length; i += CHUNK) parts.push(scorable.slice(i, i + CHUNK).map((s) => s.id));

  await db.transaction(async (tx) => {
    await tx.insert(scoringRuns).values({
      id: runId,
      keyVersions: input.keyVersions,
      final: input.final,
      status: parts.length ? "running" : "done",
      totalChunks: parts.length,
      sheetCount: scorable.length,
      pendingReview: review,
      createdAt: iso(),
      completedAt: parts.length ? null : iso(),
    });
    if (!parts.length) {
      await emit(tx, "ScoringRunCompleted", 1, {
        scoringRunId: runId, final: input.final, keyVersions: input.keyVersions, totalChunks: 0, sheetCount: 0, pendingReview: review,
      });
    }
  });
  if (parts.length) {
    await makeQueue(QUEUE_SCORING).addBulk(
      parts.map((sheetIds, chunkNo) => ({ name: "score", data: { runId, chunkNo, sheetIds }, opts: { jobId: jobId("score", runId, chunkNo) } })),
    );
  }
  res.status(202).json({ runId, totalChunks: parts.length, sheetCount: scorable.length, pendingReview: review });
});

app.get("/scoring/runs/:id", requireRole("board", "reviewer", "department"), async (req, res) => {
  const [run] = await db.select().from(scoringRuns).where(eq(scoringRuns.id, String(req.params.id)));
  if (!run) throw new HttpError(404, "NOT_FOUND", "unknown run");
  res.json(run);
});

async function loadKey(shift: string, version: number) {
  const [k] = await db.select().from(answerKeys).where(and(eq(answerKeys.shift, shift), eq(answerKeys.version, version)));
  if (!k) throw new HttpError(404, "NOT_FOUND", `no key ${shift} v${version}`);
  return k;
}

/** Per-question explanation of how a candidate's marks changed between two scoring runs. */
app.get("/candidates/:id/explain", requireRole("candidate", "board", "reviewer", "department"), async (req, res) => {
  const candidateId = String(req.params.id);
  assertCanRead(req.user, candidateId);
  const { from, to } = z.object({ from: z.string().min(1), to: z.string().min(1) }).parse(req.query);
  const [sheet] = await db.select().from(sheets).where(eq(sheets.candidateId, candidateId));
  if (!sheet) throw new HttpError(404, "NOT_FOUND", "no sheet for candidate");
  const runs = await db.select().from(scoringRuns).where(inArray(scoringRuns.id, [from, to]));
  const runFrom = runs.find((r) => r.id === from);
  const runTo = runs.find((r) => r.id === to);
  if (!runFrom || !runTo) throw new HttpError(404, "NOT_FOUND", "unknown scoring run");
  const vFrom = runFrom.keyVersions[sheet.shift]!;
  const vTo = runTo.keyVersions[sheet.shift]!;
  const a = scoreSheet(await loadKey(sheet.shift, vFrom), sheet.answers);
  const b = scoreSheet(await loadKey(sheet.shift, vTo), sheet.answers);
  const changes = a.perQuestion
    .map((qa, i) => ({ qa, qb: b.perQuestion[i]! }))
    .filter(({ qa, qb }) => qa.marks !== qb.marks || qa.accepted !== qb.accepted)
    .map(({ qa, qb }) => ({
      q: qa.q,
      answer: qa.answer,
      from: { accepted: qa.accepted, marks: qa.marks },
      to: { accepted: qb.accepted, marks: qb.marks },
      delta: qb.marks - qa.marks,
      reason: qb.accepted === "DROPPED" ? "question dropped" : qa.accepted === "DROPPED" ? "question restored" : "key changed",
    }));
  res.json({
    candidateId,
    sheetId: sheet.id,
    imageKey: sheet.imageKey,
    shift: sheet.shift,
    from: { runId: from, keyVersion: vFrom, quarterPoints: a.quarterPoints, correct: a.correct, wrong: a.wrong, blank: a.blank },
    to: { runId: to, keyVersion: vTo, quarterPoints: b.quarterPoints, correct: b.correct, wrong: b.wrong, blank: b.blank },
    delta: b.quarterPoints - a.quarterPoints,
    changes,
  });
});

// ---------------------------------------------------------------- test hooks

if (process.env.TEST_MODE === "1") {
  app.post("/__test/reset", async (_req, res) => {
    await makeQueue(QUEUE_SCORING).obliterate({ force: true }).catch(() => {});
    await db.execute(sql`truncate hub_batches, hub_batch_sheets, sheets, answer_keys, scoring_runs, scoring_chunks, scores`);
    res.json({ reset: true });
  });
}


const server = await listen(app);
onShutdown(async () => {
  await new Promise((r) => server.close(r));
  await db.$client.end();
});
