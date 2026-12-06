import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, sql } from "drizzle-orm";
import express, { type Request } from "express";
import { z } from "zod";
import {
  HttpError,
  PRIORITY,
  assertCanRead,
  createApp,
  jobId,
  listen,
  log,
  makeQueue,
  now,
  onShutdown,
  redis,
  requireRole,
  runMigrations,
  s3,
} from "@ph/shared";
import { cardObjectKey, maskName } from "./cards.ts";
import { QUEUE_CARDS, SHIFTS, db } from "./db.ts";
import { handleCallback, pay, paymentView } from "./payments.ts";
import { admitCardBatches, admitCardChunks, admitCards, allocationRuns, applications, centres, seatAllocations } from "./schema.ts";
import { cancelCentre, startAllocationRun, startCardBatch } from "./runs.ts";
import { FEE_PAISE, TEST_KEYS, seed, seedInput } from "./seed.ts";

const SERVICE = "admissions";
const here = path.dirname(fileURLToPath(import.meta.url));
const STAFF = ["board", "reviewer", "department"] as const;
const iso = () => new Date(now()).toISOString();

await runMigrations(path.join(here, "../drizzle"));

// admissions owns bucket creation (idempotent); retry while SeaweedFS finishes starting.
for (let attempt = 1; ; attempt++) {
  try {
    await s3.ensureBuckets();
    break;
  } catch (err) {
    if (attempt >= 30) throw err;
    log.warn({ err, attempt }, "s3 not ready, retrying");
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// JSON parsing is installed after the payment callback route, which needs the raw bytes for the HMAC.
const app = createApp(SERVICE, {
  json: false,
  health: async () => {
    await db.execute(sql`select 1`);
  },
});

app.post("/payments/callback", express.raw({ type: "*/*", limit: "64kb" }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  res.json(await handleCallback(raw, req.get("x-payment-signature")));
});

app.use(express.json({ limit: "20mb" }));

app.get("/", (_req, res) => {
  res.json({ service: SERVICE, message: "admissions: applications, fees, allocation, admit cards" });
});

// ---------------------------------------------------------------- applications

async function loadApplication(req: Request, id: string) {
  const [row] = await db.select().from(applications).where(eq(applications.id, id));
  if (!row) throw new HttpError(404, "NOT_FOUND", "not found");
  assertCanRead(req.user, row.candidateId); // other candidates get 404, not 403
  return row;
}

const applicationInput = z.object({
  fullName: z.string().min(1).max(120),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  prefs: z.array(z.string().min(1)).length(3),
  category: z.enum(["GEN", "OBC", "SC", "ST", "EWS"]).default("GEN"),
  needsAccessible: z.boolean().default(false),
});

/** Candidate submits their own application (idempotent: one per candidate). */
app.post("/applications", requireRole("candidate"), async (req, res) => {
  const input = applicationInput.parse(req.body);
  const candidateId = req.user!.sub;
  const waived = input.category === "SC" || input.category === "ST";
  const at = iso();
  const id = `app-${candidateId}`;
  const inserted = await db
    .insert(applications)
    .values({
      id,
      candidateId,
      fullName: input.fullName,
      dob: input.dob,
      category: input.category,
      feeWaived: waived,
      feeAmount: waived ? 0 : FEE_PAISE,
      pref1: input.prefs[0]!,
      pref2: input.prefs[1]!,
      pref3: input.prefs[2]!,
      needsAccessible: input.needsAccessible,
      paymentStatus: waived ? "waived" : "unpaid",
      appliedAt: at,
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing()
    .returning({ id: applications.id });
  const [row] = await db.select().from(applications).where(eq(applications.id, id));
  res.status(inserted.length ? 201 : 200).json(row);
});

app.get("/applications/me", requireRole("candidate"), async (req, res) => {
  const [row] = await db.select().from(applications).where(eq(applications.candidateId, req.user!.sub));
  if (!row) throw new HttpError(404, "NOT_FOUND", "no application yet");
  res.json(row);
});

app.get("/applications/:id", requireRole("candidate", ...STAFF), async (req, res) => {
  const row = await loadApplication(req, String(req.params.id));
  const [seat] = await db
    .select()
    .from(seatAllocations)
    .where(and(eq(seatAllocations.candidateId, row.candidateId), eq(seatAllocations.isActive, true)));
  res.json({ ...row, seat: seat ?? null });
});

// ---------------------------------------------------------------- payments (S1)

app.post("/applications/:id/pay", requireRole("candidate"), async (req, res) => {
  const row = await loadApplication(req, String(req.params.id));
  const result = await pay(row.id);
  res.status(result.status === "pending" ? 202 : 200).json(result);
});

app.get("/applications/:id/payment", requireRole("candidate", ...STAFF), async (req, res) => {
  const row = await loadApplication(req, String(req.params.id));
  res.json(await paymentView(row.id));
});

// ---------------------------------------------------------------- photo (S5)

app.put(
  "/applications/:id/photo",
  requireRole("candidate"),
  express.raw({ type: () => true, limit: "2mb" }),
  async (req, res) => {
    const row = await loadApplication(req, String(req.params.id));
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    if (bytes.length === 0) throw new HttpError(400, "EMPTY_PHOTO", "photo body is empty");
    const version = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(applications).where(eq(applications.id, row.id)).for("update");
      const next = locked!.photoVersion + 1;
      const key = `${row.candidateId}/v${next}`;
      await s3.put("photos", key, bytes, req.get("content-type") ?? "application/octet-stream");
      await tx.update(applications).set({ photoVersion: next, photoKey: `photos/${key}`, updatedAt: iso() }).where(eq(applications.id, row.id));
      return next;
    });
    // Priority 1: jumps ahead of every bulk card chunk already queued.
    await makeQueue(QUEUE_CARDS).add(
      "photo",
      { candidateId: row.candidateId, photoVersion: version, reason: "photo-changed" },
      { jobId: jobId("photo", row.candidateId, version), priority: PRIORITY.urgent },
    );
    res.status(202).json({ candidateId: row.candidateId, photoVersion: version, cardReissue: "queued" });
  },
);

// ---------------------------------------------------------------- admit cards (S4/S5)

app.get("/applications/:id/admit-card", requireRole("candidate", ...STAFF), async (req, res) => {
  const row = await loadApplication(req, String(req.params.id));
  const cards = await db.select().from(admitCards).where(eq(admitCards.candidateId, row.candidateId)).orderBy(desc(admitCards.version));
  const current = cards.find((c) => c.status === "valid") ?? null;
  res.json({
    candidateId: row.candidateId,
    status: current ? "ready" : "not-generated",
    current,
    history: cards.map((c) => ({ cardId: c.cardId, version: c.version, status: c.status, reason: c.invalidatedReason })),
  });
});

app.get("/applications/:id/admit-card.pdf", requireRole("candidate", ...STAFF), async (req, res) => {
  const row = await loadApplication(req, String(req.params.id));
  const [card] = await db
    .select()
    .from(admitCards)
    .where(and(eq(admitCards.candidateId, row.candidateId), eq(admitCards.status, "valid")));
  if (!card) throw new HttpError(404, "NOT_READY", "admit card not generated yet");
  const pdf = await s3.get("admit-cards", cardObjectKey(card.candidateId, card.version));
  if (!pdf) throw new HttpError(404, "NOT_READY", "admit card object missing");
  res.type("application/pdf").setHeader("content-disposition", `inline; filename="${card.cardId}.pdf"`);
  res.send(pdf);
});

/** Public verification: only validity, centre, shift and a masked name. */
app.get("/verify/:cardId", async (req, res) => {
  const [card] = await db
    .select({
      cardId: admitCards.cardId,
      status: admitCards.status,
      version: admitCards.version,
      centreId: admitCards.centreId,
      shift: admitCards.shift,
      fullName: applications.fullName,
    })
    .from(admitCards)
    .innerJoin(applications, eq(applications.candidateId, admitCards.candidateId))
    .where(eq(admitCards.cardId, String(req.params.cardId)));
  if (!card) throw new HttpError(404, "NOT_FOUND", "unknown card");
  res.json({
    cardId: card.cardId,
    valid: card.status === "valid",
    status: card.status,
    centreId: card.centreId,
    shift: card.shift,
    name: maskName(card.fullName),
  });
});

app.post("/admit-cards/batches", requireRole("board"), async (_req, res) => {
  res.status(202).json(await startCardBatch());
});

app.get("/admit-cards/batches/:id", requireRole(...STAFF), async (req, res) => {
  const [batch] = await db.select().from(admitCardBatches).where(eq(admitCardBatches.id, String(req.params.id)));
  if (!batch) throw new HttpError(404, "NOT_FOUND", "unknown batch");
  const [{ done }] = (await db
    .select({ done: sql<number>`count(*)::int` })
    .from(admitCardChunks)
    .where(eq(admitCardChunks.batchId, batch.id))) as [{ done: number }];
  const [{ valid }] = (await db
    .select({ valid: sql<number>`count(*)::int` })
    .from(admitCards)
    .where(eq(admitCards.status, "valid"))) as [{ valid: number }];
  if (batch.status !== "done" && done >= batch.totalChunks) {
    await db.update(admitCardBatches).set({ status: "done", completedAt: iso() }).where(eq(admitCardBatches.id, batch.id));
    batch.status = "done";
  }
  res.json({ ...batch, completedChunks: done, validCards: valid });
});

// ---------------------------------------------------------------- allocation (S2/S3)

app.post("/allocation/runs", requireRole("board"), async (req, res) => {
  const { dryRun } = z.object({ dryRun: z.boolean().default(false) }).parse(req.body ?? {});
  const runId = await startAllocationRun({ dryRun });
  res.status(202).json({ runId, status: "queued" });
});

app.get("/allocation/runs/:id", requireRole(...STAFF), async (req, res) => {
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, String(req.params.id)));
  if (!run) throw new HttpError(404, "NOT_FOUND", "unknown run");
  res.json(run);
});

app.get("/centres", requireRole(...STAFF), async (_req, res) => {
  res.json(await db.select().from(centres).orderBy(centres.id));
});

app.post("/centres/:id/cancel", requireRole("board"), async (req, res) => {
  const { reason } = z.object({ reason: z.string().min(1).default("cancelled") }).parse(req.body ?? {});
  res.status(202).json(await cancelCentre(String(req.params.id), reason));
});

// ---------------------------------------------------------------- test hooks

if (process.env.TEST_MODE === "1") {
  app.post("/__test/seed", async (req, res) => {
    res.json(await seed(seedInput.parse(req.body ?? {})));
  });

  /** Arm the card worker to die (process.exit) after N more generated cards. */
  app.post("/__test/cards/crash", async (req, res) => {
    const { afterCards } = z.object({ afterCards: z.number().int().min(1) }).parse(req.body);
    await redis().multi().set("test:cards:crashAfter", String(afterCards)).set("test:cards:sinceArm", "0").exec();
    res.json({ armed: true, afterCards });
  });

  app.get("/__test/cards/crash", async (_req, res) => {
    const [armed, sinceArm, crashes] = await redis().mget(...TEST_KEYS);
    res.json({ armed: armed !== null, afterCards: armed ? Number(armed) : null, sinceArm: Number(sinceArm ?? 0), crashes: Number(crashes ?? 0) });
  });

  app.get("/__test/shifts", (_req, res) => {
    res.json(SHIFTS);
  });
}

const server = await listen(app);
onShutdown(async () => {
  await new Promise((r) => server.close(r));
  await db.$client.end();
});
