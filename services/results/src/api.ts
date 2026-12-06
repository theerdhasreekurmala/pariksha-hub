import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  HttpError,
  QUEUES,
  assertCanRead,
  closeQueues,
  createApp,
  createDb,
  currentCorrelationId,
  jobId,
  listen,
  log,
  makeQueue,
  now,
  onShutdown,
  parseEvent,
  redis,
  requireRole,
  runMigrations,
  setClockOffset,
  syncClock,
} from "@ph/shared";
import { handleResultsEvent } from "./ingest.ts";
import {
  ensureDefaultNormalisationVersion,
  evaluatePublicationGate,
  processDueSchedules,
  publishResults,
} from "./publish.ts";
import {
  clearResultsCache,
  getAllRevisionsMeta,
  getCandidateFromReadModel,
  getCandidateHistoryFromReadModel,
  getLatestVisibleRevision,
  getMeritPageFromReadModel,
  getVisibleRevisions,
  hydrateReadModelFromDb,
} from "./read-model.ts";
import * as schema from "./schema.ts";

const SERVICE = "results";
const here = path.dirname(fileURLToPath(import.meta.url));

await runMigrations(path.join(here, "../drizzle"));
const db = createDb(process.env.DATABASE_URL, schema);
await ensureDefaultNormalisationVersion(db);
await hydrateReadModelFromDb(db).catch((err) =>
  log.warn({ err }, "initial read-model hydration skipped; will hydrate on demand"),
);

async function currentTimeMs(): Promise<number> {
  if (process.env.TEST_MODE === "1") await syncClock();
  return now();
}

const app = createApp(SERVICE, {
  health: async () => {
    await db.execute(sql`select 1`);
    await redis().ping();
  },
});

app.get("/", (_req, res) => {
  res.json({ service: SERVICE, status: "ok" });
});

// ---------------------------------------------------------------------------
// Candidate & read-model lookups (Redis-backed; work with admissions/exam down)
// ---------------------------------------------------------------------------

app.get("/me", requireRole("candidate"), async (req, res) => {
  const t = await currentTimeMs();
  const rev = await getLatestVisibleRevision(db, t);
  if (!rev) {
    throw new HttpError(404, "RESULTS_NOT_PUBLISHED", "results are not yet published");
  }
  const view = await getCandidateFromReadModel(db, rev, req.user!.sub);
  if (!view) {
    throw new HttpError(404, "NOT_FOUND", "candidate result not found");
  }
  res.json(view);
});

app.get(
  "/candidates/:candidateId",
  requireRole("candidate", "board", "department", "reviewer"),
  async (req, res) => {
    const candidateId = String(req.params.candidateId);
    assertCanRead(req.user, candidateId);

    const t = await currentTimeMs();
    const revParam = req.query.revision ? Number(req.query.revision) : undefined;
    let meta;
    if (revParam !== undefined) {
      if (!Number.isInteger(revParam) || revParam <= 0) {
        throw new HttpError(400, "VALIDATION", "revision must be a positive integer");
      }
      const visible = await getVisibleRevisions(db, t);
      meta = visible.find((m) => m.revision === revParam) ?? null;
    } else {
      meta = await getLatestVisibleRevision(db, t);
    }

    if (!meta) {
      throw new HttpError(404, "RESULTS_NOT_PUBLISHED", "results are not yet published");
    }

    const view = await getCandidateFromReadModel(db, meta, candidateId);
    if (!view) {
      throw new HttpError(404, "NOT_FOUND", "candidate result not found");
    }
    res.json(view);
  },
);

const historyHandler = async (
  req: Parameters<Parameters<typeof app.get>[1]>[0],
  res: Parameters<Parameters<typeof app.get>[1]>[1],
) => {
  const candidateId = String(req.params.candidateId);
  assertCanRead(req.user, candidateId);
  const t = await currentTimeMs();
  const history = await getCandidateHistoryFromReadModel(db, candidateId, t);
  if (!history) {
    throw new HttpError(404, "RESULTS_NOT_PUBLISHED", "no published results for candidate");
  }
  res.json(history);
};

app.get(
  "/candidates/:candidateId/history",
  requireRole("candidate", "board", "department", "reviewer"),
  historyHandler,
);
app.get(
  "/candidates/:candidateId/revisions",
  requireRole("candidate", "board", "department", "reviewer"),
  historyHandler,
);

app.get(
  "/candidates/:candidateId/invalidations",
  requireRole("candidate", "board", "reviewer"),
  async (req, res) => {
    const candidateId = String(req.params.candidateId);
    assertCanRead(req.user, candidateId);
    const items = await db
      .select()
      .from(schema.admitCardInvalidationsTable)
      .where(eq(schema.admitCardInvalidationsTable.candidateId, candidateId))
      .orderBy(desc(schema.admitCardInvalidationsTable.id));
    res.json({ candidateId, items });
  },
);

app.get(
  "/summary",
  requireRole("candidate", "board", "department", "reviewer"),
  async (_req, res) => {
    const t = await currentTimeMs();
    const rev = await getLatestVisibleRevision(db, t);
    if (!rev) {
      throw new HttpError(404, "RESULTS_NOT_PUBLISHED", "results are not yet published");
    }
    res.json(rev);
  },
);

app.get(
  "/merit",
  requireRole("board", "department", "reviewer"),
  async (req, res) => {
    const t = await currentTimeMs();
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 50) || 50));
    const revParam = req.query.revision ? Number(req.query.revision) : undefined;

    let meta;
    if (revParam !== undefined) {
      if (!Number.isInteger(revParam) || revParam <= 0) {
        throw new HttpError(400, "VALIDATION", "revision must be a positive integer");
      }
      const visible = await getVisibleRevisions(db, t);
      meta = visible.find((m) => m.revision === revParam) ?? null;
    } else {
      meta = await getLatestVisibleRevision(db, t);
    }

    if (!meta) {
      throw new HttpError(404, "RESULTS_NOT_PUBLISHED", "results are not yet published");
    }

    const page = await getMeritPageFromReadModel(db, meta, offset, limit);
    res.json({
      revision: meta.revision,
      publishAt: meta.publishAt,
      reason: meta.reason,
      normalisationVersion: meta.normalisationVersion,
      keyVersions: meta.keyVersions,
      stats: meta.stats,
      total: page.total,
      offset,
      limit,
      items: page.items,
    });
  },
);

// ---------------------------------------------------------------------------
// Revisions, Normalisation Versions, Publication Gate & Publishing
// ---------------------------------------------------------------------------

app.get("/revisions", requireRole("board", "department", "reviewer"), async (req, res) => {
  const t = await currentTimeMs();
  const metas =
    req.user!.role === "board"
      ? await getAllRevisionsMeta(db)
      : await getVisibleRevisions(db, t);
  res.json({
    now: new Date(t).toISOString(),
    revisions: metas.map((m) => ({ ...m, visible: m.publishAtMs <= t })),
  });
});

app.get(
  "/revisions/:revision",
  requireRole("board", "department", "reviewer"),
  async (req, res) => {
    const revNum = Number(req.params.revision);
    if (!Number.isInteger(revNum) || revNum <= 0) {
      throw new HttpError(400, "VALIDATION", "revision must be a positive integer");
    }
    const t = await currentTimeMs();
    const metas =
      req.user!.role === "board"
        ? await getAllRevisionsMeta(db)
        : await getVisibleRevisions(db, t);
    const found = metas.find((m) => m.revision === revNum);
    if (!found) {
      throw new HttpError(404, "NOT_FOUND", `revision ${revNum} not found`);
    }
    res.json({ ...found, visible: found.publishAtMs <= t });
  },
);

app.get("/gate", requireRole("board"), async (req, res) => {
  const rosterRunId = typeof req.query.rosterRunId === "string" ? req.query.rosterRunId : undefined;
  const scoringRunId =
    typeof req.query.scoringRunId === "string" ? req.query.scoringRunId : undefined;
  const normalisationVersion = req.query.normalisationVersion
    ? Number(req.query.normalisationVersion)
    : undefined;
  const gate = await evaluatePublicationGate(db, {
    rosterRunId,
    scoringRunId,
    normalisationVersion,
  });
  res.json(gate);
});

app.get("/status", requireRole("board"), async (_req, res) => {
  const t = await currentTimeMs();
  const [rosterRuns, scoringRuns, revisions, schedules, normalisationVersions, gate] =
    await Promise.all([
      db.select().from(schema.rosterRunsTable).orderBy(desc(schema.rosterRunsTable.updatedAt)).limit(20),
      db
        .select()
        .from(schema.scoringRunsTable)
        .orderBy(desc(schema.scoringRunsTable.updatedAt))
        .limit(20),
      getAllRevisionsMeta(db),
      db
        .select()
        .from(schema.publicationSchedulesTable)
        .orderBy(desc(schema.publicationSchedulesTable.id))
        .limit(20),
      db
        .select()
        .from(schema.normalisationVersionsTable)
        .orderBy(asc(schema.normalisationVersionsTable.version)),
      evaluatePublicationGate(db),
    ]);

  res.json({
    now: new Date(t).toISOString(),
    rosterRuns,
    scoringRuns,
    gate,
    revisions: revisions.map((m) => ({ ...m, visible: m.publishAtMs <= t })),
    schedules,
    normalisationVersions,
  });
});

const publishBodySchema = z.object({
  reason: z.string().trim().min(1),
  publishAt: z.string().datetime({ offset: true }).optional(),
  rosterRunId: z.string().min(1).optional(),
  scoringRunId: z.string().min(1).optional(),
  normalisationVersion: z.number().int().positive().optional(),
});

app.post("/publish", requireRole("board"), async (req, res) => {
  const body = publishBodySchema.parse(req.body);
  const meta = await publishResults(db, {
    ...body,
    correlationId: currentCorrelationId(),
  });
  res.status(201).json(meta);
});

const scheduleBodySchema = z.object({
  publishAt: z.string().datetime({ offset: true }),
  reason: z.string().trim().min(1),
  rosterRunId: z.string().min(1).optional(),
  scoringRunId: z.string().min(1).optional(),
  normalisationVersion: z.number().int().positive().optional(),
});

app.post("/publications/schedule", requireRole("board"), async (req, res) => {
  const body = scheduleBodySchema.parse(req.body);
  const nowIso = new Date(await currentTimeMs()).toISOString();
  const [created] = await db
    .insert(schema.publicationSchedulesTable)
    .values({
      publishAt: new Date(body.publishAt).toISOString(),
      reason: body.reason,
      rosterRunId: body.rosterRunId ?? null,
      scoringRunId: body.scoringRunId ?? null,
      normalisationVersion: body.normalisationVersion ?? null,
      status: "scheduled",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .returning();
  res.status(201).json(created);
});

app.get("/publications/schedules", requireRole("board"), async (_req, res) => {
  const items = await db
    .select()
    .from(schema.publicationSchedulesTable)
    .orderBy(desc(schema.publicationSchedulesTable.id))
    .limit(50);
  res.json({ items });
});

app.post("/publications/check", requireRole("board"), async (_req, res) => {
  const processed = await processDueSchedules(db);
  const items = await db
    .select()
    .from(schema.publicationSchedulesTable)
    .orderBy(desc(schema.publicationSchedulesTable.id))
    .limit(50);
  res.json({ processed, items });
});

const normalisationVersionSchema = z.object({
  version: z.number().int().positive().optional(),
  name: z.string().trim().min(1),
  formula: z.string().trim().min(1).default("z_score_population"),
  description: z.string().default(""),
  active: z.boolean().default(false),
  params: z.object({
    sdType: z.enum(["population", "sample"]).default("population"),
    roundMode: z.enum(["half_away_from_zero", "half_even"]).default("half_away_from_zero"),
    decimals: z.number().int().min(0).max(6).default(2),
    zeroSdFallback: z.enum(["overall_mean", "raw"]).default("overall_mean"),
    scaleMultiplier: z.number().finite().positive().default(1),
    offset: z.number().finite().default(0),
  }),
});

app.get(
  "/normalisation/versions",
  requireRole("board", "department", "reviewer"),
  async (_req, res) => {
    const items = await db
      .select()
      .from(schema.normalisationVersionsTable)
      .orderBy(asc(schema.normalisationVersionsTable.version));
    res.json({ items });
  },
);

app.post("/normalisation/versions", requireRole("board"), async (req, res) => {
  const body = normalisationVersionSchema.parse(req.body);
  const nowIso = new Date(await currentTimeMs()).toISOString();

  const created = await db.transaction(async (tx) => {
    let version = body.version;
    if (version === undefined) {
      const [maxRow] = await tx
        .select({ v: schema.normalisationVersionsTable.version })
        .from(schema.normalisationVersionsTable)
        .orderBy(desc(schema.normalisationVersionsTable.version))
        .limit(1);
      version = (maxRow?.v ?? 0) + 1;
    }

    if (body.active) {
      await tx.update(schema.normalisationVersionsTable).set({ active: false });
    }

    const [row] = await tx
      .insert(schema.normalisationVersionsTable)
      .values({
        version,
        name: body.name,
        formula: body.formula,
        params: body.params,
        active: body.active,
        description: body.description,
        createdAt: nowIso,
      })
      .returning();
    return row;
  });

  res.status(201).json(created);
});

app.get("/notifications", requireRole("board"), async (req, res) => {
  const revParam = req.query.revision ? Number(req.query.revision) : undefined;
  const items =
    revParam !== undefined && Number.isInteger(revParam)
      ? await db
          .select()
          .from(schema.notificationDeliveriesTable)
          .where(eq(schema.notificationDeliveriesTable.revision, revParam))
          .orderBy(asc(schema.notificationDeliveriesTable.id))
      : await db
          .select()
          .from(schema.notificationDeliveriesTable)
          .orderBy(desc(schema.notificationDeliveriesTable.id))
          .limit(200);
  res.json({ items });
});

// ---------------------------------------------------------------------------
// TEST_MODE endpoints
// ---------------------------------------------------------------------------

if (process.env.TEST_MODE === "1") {
  app.post("/__test/reset", async (_req, res) => {
    await db.execute(sql`
      truncate table
        notification_deliveries,
        published_results,
        result_revisions,
        publication_schedules,
        candidate_scores,
        scoring_chunks,
        scoring_runs,
        roster_entries,
        roster_chunks,
        roster_runs,
        admit_card_invalidations,
        normalisation_versions,
        outbox,
        inbox
      restart identity cascade
    `);
    await ensureDefaultNormalisationVersion(db);
    await clearResultsCache();
    await setClockOffset(0);
    res.json({ status: "reset" });
  });

  app.post("/__test/events", async (req, res) => {
    const mode = req.query.mode === "direct" ? "direct" : "queue";
    const body = req.body as Record<string, unknown>;
    const rawEnvelope = {
      id: typeof body.id === "string" ? body.id : randomUUID(),
      type: body.type,
      version: typeof body.version === "number" ? body.version : 1,
      occurredAt:
        typeof body.occurredAt === "string"
          ? body.occurredAt
          : new Date(await currentTimeMs()).toISOString(),
      correlationId:
        typeof body.correlationId === "string"
          ? body.correlationId
          : currentCorrelationId() ?? randomUUID(),
      data: body.data,
    };

    const envelope = parseEvent(rawEnvelope);

    if (mode === "direct") {
      const result = await handleResultsEvent(db, envelope, QUEUES.resultsEvents);
      res.status(200).json({ mode, eventId: envelope.id, ...result });
      return;
    }

    // Use a unique jobId suffix when `allowDuplicateJob: true` is passed to test inbox dedupe!
    const customJobId =
      body.allowDuplicateJob === true
        ? jobId(envelope.id, QUEUES.resultsEvents, randomUUID())
        : jobId(envelope.id, QUEUES.resultsEvents);

    await makeQueue(QUEUES.resultsEvents).add(envelope.type, envelope, {
      jobId: customJobId,
    });
    res.status(202).json({ mode, eventId: envelope.id, jobId: customJobId });
  });
}

const server = await listen(app);
onShutdown(async () => {
  await new Promise((r) => server.close(r));
  await closeQueues();
  await db.$client.end();
});
