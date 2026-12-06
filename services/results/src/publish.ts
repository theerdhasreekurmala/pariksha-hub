import { and, asc, desc, eq, lte, sql } from "drizzle-orm";
import { HttpError, currentCorrelationId, emit, log, now, syncClock } from "@ph/shared";
import type { Db } from "./db-types.ts";
import {
  DEFAULT_NORMALISATION_VERSION,
  computeNormalisedMerit,
  formatScore,
  type CandidateScoreInput,
} from "./normalisation.ts";
import {
  cacheRevisionToRedis,
  type PublishedCandidateView,
  type PublishedRevisionMeta,
} from "./read-model.ts";
import {
  candidateScoresTable,
  normalisationVersionsTable,
  publicationSchedulesTable,
  publishedResultsTable,
  resultRevisionsTable,
  rosterEntriesTable,
  rosterRunsTable,
  scoringRunsTable,
} from "./schema.ts";

const PUBLISH_LOCK = 7_242_027;
const INSERT_BATCH = 500;

export async function ensureDefaultNormalisationVersion(db: Db): Promise<void> {
  await db
    .insert(normalisationVersionsTable)
    .values({
      version: DEFAULT_NORMALISATION_VERSION.version,
      name: DEFAULT_NORMALISATION_VERSION.name,
      formula: DEFAULT_NORMALISATION_VERSION.formula,
      params: DEFAULT_NORMALISATION_VERSION.params,
      active: DEFAULT_NORMALISATION_VERSION.active,
      description: DEFAULT_NORMALISATION_VERSION.description,
    })
    .onConflictDoNothing();
}

export interface GateEvaluation {
  ready: boolean;
  reasons: string[];
  rosterRunId: string | null;
  scoringRunId: string | null;
  normalisationVersion: number | null;
  checks: {
    rosterComplete: boolean;
    rosterRowCount: number;
    scoringComplete: boolean;
    scoringFinal: boolean;
    pendingReview: number | null;
    missingShiftKeys: string[];
    missingCandidatesCount: number;
    extraScoredCandidatesCount: number;
    sheetCountMatches: boolean;
    invalidProvenanceCount: number;
    normalisationVersionValid: boolean;
  };
}

export async function evaluatePublicationGate(
  db: Db,
  opts: {
    rosterRunId?: string;
    scoringRunId?: string;
    normalisationVersion?: number;
  } = {},
): Promise<GateEvaluation> {
  const reasons: string[] = [];

  // 1. Resolve roster run
  const rosterRun = opts.rosterRunId
    ? (await db.select().from(rosterRunsTable).where(eq(rosterRunsTable.runId, opts.rosterRunId)))[0]
    : (await db.select().from(rosterRunsTable).orderBy(desc(rosterRunsTable.updatedAt)).limit(1))[0];

  const rosterComplete = Boolean(rosterRun && rosterRun.complete && rosterRun.rowCount > 0);
  if (!rosterRun) {
    reasons.push("no roster run found");
  } else {
    if (!rosterRun.complete) {
      reasons.push(
        `roster run ${rosterRun.runId} is incomplete (${rosterRun.receivedChunks}/${rosterRun.totalChunks} chunks)`,
      );
    }
    if (rosterRun.rowCount <= 0) {
      reasons.push(`roster run ${rosterRun.runId} has 0 candidates`);
    }
  }

  // 2. Resolve scoring run
  const scoringRun = opts.scoringRunId
    ? (
        await db
          .select()
          .from(scoringRunsTable)
          .where(eq(scoringRunsTable.scoringRunId, opts.scoringRunId))
      )[0]
    : (await db.select().from(scoringRunsTable).orderBy(desc(scoringRunsTable.updatedAt)).limit(1))[0];

  const scoringComplete = Boolean(
    scoringRun && scoringRun.completedEventReceived && scoringRun.complete,
  );
  const scoringFinal = Boolean(scoringRun?.final);
  const pendingReview = scoringRun?.pendingReview ?? null;

  if (!scoringRun) {
    reasons.push("no scoring run found");
  } else {
    if (!scoringRun.completedEventReceived) {
      reasons.push(`scoring run ${scoringRun.scoringRunId} has not received ScoringRunCompleted`);
    }
    if (!scoringRun.complete) {
      reasons.push(
        `scoring run ${scoringRun.scoringRunId} is missing chunks (${scoringRun.receivedChunks}/${scoringRun.totalChunks})`,
      );
    }
    if (!scoringRun.final) {
      reasons.push(`scoring run ${scoringRun.scoringRunId} is provisional (final=false); FINAL key required`);
    }
    if (scoringRun.pendingReview === null || scoringRun.pendingReview > 0) {
      reasons.push(
        `review queue is not empty (pendingReview=${scoringRun.pendingReview ?? "unknown"})`,
      );
    }
  }

  // 3. Resolve normalisation version
  const normRow =
    opts.normalisationVersion !== undefined
      ? (
          await db
            .select()
            .from(normalisationVersionsTable)
            .where(eq(normalisationVersionsTable.version, opts.normalisationVersion))
        )[0]
      : (
          await db
            .select()
            .from(normalisationVersionsTable)
            .where(eq(normalisationVersionsTable.active, true))
            .orderBy(desc(normalisationVersionsTable.version))
            .limit(1)
        )[0] ??
        (
          await db
            .select()
            .from(normalisationVersionsTable)
            .orderBy(desc(normalisationVersionsTable.version))
            .limit(1)
        )[0];

  const normalisationVersionValid = Boolean(normRow);
  if (!normRow) {
    reasons.push(
      opts.normalisationVersion !== undefined
        ? `normalisation version ${opts.normalisationVersion} not found`
        : "no normalisation version configured",
    );
  }

  // 4. Cross-checks between roster and scoring
  const missingShiftKeys: string[] = [];
  let missingCandidatesCount = 0;
  let extraScoredCandidatesCount = 0;
  let sheetCountMatches = false;
  let invalidProvenanceCount = 0;

  if (rosterRun && scoringRun) {
    const shiftRows = await db
      .selectDistinct({ shift: rosterEntriesTable.shift })
      .from(rosterEntriesTable)
      .where(eq(rosterEntriesTable.runId, rosterRun.runId));

    const kv = scoringRun.keyVersions ?? {};
    for (const { shift } of shiftRows) {
      const v = kv[shift];
      if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
        missingShiftKeys.push(shift);
      }
    }
    if (missingShiftKeys.length > 0) {
      reasons.push(`missing final key version for shifts: ${missingShiftKeys.sort().join(", ")}`);
    }

    const missingRes = await db.execute(sql`
      select count(*)::int as c
      from roster_entries r
      left join candidate_scores s
        on s.scoring_run_id = ${scoringRun.scoringRunId}
       and s.candidate_id = r.candidate_id
      where r.run_id = ${rosterRun.runId}
        and s.candidate_id is null
    `);
    missingCandidatesCount = Number((missingRes.rows[0] as { c: number } | undefined)?.c ?? 0);
    if (missingCandidatesCount > 0) {
      reasons.push(`${missingCandidatesCount} rostered candidate(s) have no score in ${scoringRun.scoringRunId}`);
    }

    const extraRes = await db.execute(sql`
      select count(*)::int as c
      from candidate_scores s
      left join roster_entries r
        on r.run_id = ${rosterRun.runId}
       and r.candidate_id = s.candidate_id
      where s.scoring_run_id = ${scoringRun.scoringRunId}
        and r.candidate_id is null
    `);
    extraScoredCandidatesCount = Number((extraRes.rows[0] as { c: number } | undefined)?.c ?? 0);
    if (extraScoredCandidatesCount > 0) {
      reasons.push(`${extraScoredCandidatesCount} scored candidate(s) are not in roster ${rosterRun.runId}`);
    }

    sheetCountMatches =
      scoringRun.sheetCount !== null && scoringRun.rowCount === scoringRun.sheetCount;
    if (!sheetCountMatches) {
      reasons.push(
        `scored row count (${scoringRun.rowCount}) does not match ScoringRunCompleted.sheetCount (${scoringRun.sheetCount ?? "null"})`,
      );
    }

    const provRes = await db.execute(sql`
      select count(*)::int as c
      from candidate_scores
      where scoring_run_id = ${scoringRun.scoringRunId}
        and (sheet_id = '' or image_key = '' or key_version <= 0)
    `);
    invalidProvenanceCount = Number((provRes.rows[0] as { c: number } | undefined)?.c ?? 0);
    if (invalidProvenanceCount > 0) {
      reasons.push(`${invalidProvenanceCount} score row(s) missing provenance (sheetId/imageKey/keyVersion)`);
    }
  }

  return {
    ready: reasons.length === 0,
    reasons,
    rosterRunId: rosterRun?.runId ?? null,
    scoringRunId: scoringRun?.scoringRunId ?? null,
    normalisationVersion: normRow?.version ?? null,
    checks: {
      rosterComplete,
      rosterRowCount: rosterRun?.rowCount ?? 0,
      scoringComplete,
      scoringFinal,
      pendingReview,
      missingShiftKeys,
      missingCandidatesCount,
      extraScoredCandidatesCount,
      sheetCountMatches,
      invalidProvenanceCount,
      normalisationVersionValid,
    },
  };
}

export interface PublishRequest {
  reason: string;
  publishAt?: string;
  rosterRunId?: string;
  scoringRunId?: string;
  normalisationVersion?: number;
  correlationId?: string;
}

export async function publishResults(db: Db, req: PublishRequest): Promise<PublishedRevisionMeta> {
  if (process.env.TEST_MODE === "1") await syncClock();

  const gate = await evaluatePublicationGate(db, {
    rosterRunId: req.rosterRunId,
    scoringRunId: req.scoringRunId,
    normalisationVersion: req.normalisationVersion,
  });

  if (!gate.ready || !gate.rosterRunId || !gate.scoringRunId || !gate.normalisationVersion) {
    throw new HttpError(409, "GATE_NOT_READY", "Publication gate failed; refusing to publish", {
      reasons: gate.reasons,
      checks: gate.checks,
    });
  }

  const [normRow] = await db
    .select()
    .from(normalisationVersionsTable)
    .where(eq(normalisationVersionsTable.version, gate.normalisationVersion));
  const [scoringRun] = await db
    .select()
    .from(scoringRunsTable)
    .where(eq(scoringRunsTable.scoringRunId, gate.scoringRunId));

  if (!normRow || !scoringRun) {
    throw new HttpError(409, "GATE_NOT_READY", "Required normalisation version or scoring run disappeared");
  }

  const joined = await db
    .select({
      candidateId: rosterEntriesTable.candidateId,
      shift: candidateScoresTable.shift,
      centreId: rosterEntriesTable.centreId,
      seatNo: rosterEntriesTable.seatNo,
      dob: rosterEntriesTable.dob,
      sheetId: candidateScoresTable.sheetId,
      imageKey: candidateScoresTable.imageKey,
      keyVersion: candidateScoresTable.keyVersion,
      scoringRunId: candidateScoresTable.scoringRunId,
      quarterPoints: candidateScoresTable.quarterPoints,
      correct: candidateScoresTable.correct,
      wrong: candidateScoresTable.wrong,
      blank: candidateScoresTable.blank,
    })
    .from(rosterEntriesTable)
    .innerJoin(
      candidateScoresTable,
      and(
        eq(candidateScoresTable.candidateId, rosterEntriesTable.candidateId),
        eq(candidateScoresTable.scoringRunId, gate.scoringRunId),
      ),
    )
    .where(eq(rosterEntriesTable.runId, gate.rosterRunId));

  const inputs: CandidateScoreInput[] = joined.map((r) => ({
    candidateId: r.candidateId,
    shift: r.shift,
    centreId: r.centreId,
    seatNo: r.seatNo,
    dob: r.dob,
    sheetId: r.sheetId,
    imageKey: r.imageKey,
    keyVersion: r.keyVersion,
    scoringRunId: r.scoringRunId,
    quarterPoints: r.quarterPoints,
    correct: r.correct,
    wrong: r.wrong,
    blank: r.blank,
  }));

  const decimals = normRow.params.decimals ?? 2;
  const { stats, results } = computeNormalisedMerit(inputs, normRow.params);

  const nowIso = new Date(now()).toISOString();
  const publishAtIso = req.publishAt ? new Date(req.publishAt).toISOString() : nowIso;
  const correlationId = req.correlationId ?? currentCorrelationId();

  const { meta, views, allMetas } = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${PUBLISH_LOCK})`);

    const [latest] = await tx
      .select({ revision: resultRevisionsTable.revision })
      .from(resultRevisionsTable)
      .orderBy(desc(resultRevisionsTable.revision))
      .limit(1);

    const nextRevision = (latest?.revision ?? 0) + 1;

    // Diff against previous revision to compute `changedCandidates`
    let changedCandidates: string[];
    if (nextRevision === 1) {
      changedCandidates = results.map((r) => r.candidateId);
    } else {
      const prevRows = await tx
        .select()
        .from(publishedResultsTable)
        .where(eq(publishedResultsTable.revision, nextRevision - 1));
      const prevMap = new Map(prevRows.map((r) => [r.candidateId, r]));
      changedCandidates = [];
      for (const r of results) {
        const prev = prevMap.get(r.candidateId);
        if (
          !prev ||
          prev.quarterPoints !== r.quarterPoints ||
          Number(prev.normalisedScore) !== r.normalisedScore ||
          prev.rank !== r.rank ||
          prev.correct !== r.correct ||
          prev.wrong !== r.wrong ||
          prev.blank !== r.blank ||
          prev.keyVersion !== r.keyVersion ||
          prev.normalisationVersion !== normRow.version
        ) {
          changedCandidates.push(r.candidateId);
        }
      }
    }

    await tx.insert(resultRevisionsTable).values({
      revision: nextRevision,
      rosterRunId: gate.rosterRunId!,
      scoringRunId: gate.scoringRunId!,
      normalisationVersion: normRow.version,
      keyVersions: scoringRun.keyVersions,
      reason: req.reason,
      publishAt: publishAtIso,
      stats,
      candidateCount: results.length,
      changedCount: changedCandidates.length,
      createdAt: nowIso,
    });

    for (let i = 0; i < results.length; i += INSERT_BATCH) {
      const batch = results.slice(i, i + INSERT_BATCH).map((r) => ({
        revision: nextRevision,
        candidateId: r.candidateId,
        shift: r.shift,
        centreId: r.centreId,
        seatNo: r.seatNo,
        dob: r.dob,
        sheetId: r.sheetId,
        imageKey: r.imageKey,
        keyVersion: r.keyVersion,
        scoringRunId: r.scoringRunId,
        normalisationVersion: normRow.version,
        quarterPoints: r.quarterPoints,
        rawScore: formatScore(r.rawScore, 2),
        normalisedScore: formatScore(r.normalisedScore, decimals),
        correct: r.correct,
        wrong: r.wrong,
        blank: r.blank,
        rank: r.rank,
        reason: req.reason,
      }));
      if (batch.length > 0) {
        await tx.insert(publishedResultsTable).values(batch);
      }
    }

    await emit(
      tx,
      "ResultRevisionPublished",
      1,
      {
        revision: nextRevision,
        reason: req.reason,
        publishAt: publishAtIso,
        changedCandidates,
      },
      correlationId,
    );

    const allRevRows = await tx
      .select()
      .from(resultRevisionsTable)
      .orderBy(asc(resultRevisionsTable.revision));

    const allMetasList: PublishedRevisionMeta[] = allRevRows.map((row) => ({
      revision: row.revision,
      rosterRunId: row.rosterRunId,
      scoringRunId: row.scoringRunId,
      normalisationVersion: row.normalisationVersion,
      keyVersions: row.keyVersions,
      reason: row.reason,
      publishAt: row.publishAt,
      publishAtMs: Date.parse(row.publishAt),
      stats: row.stats,
      candidateCount: row.candidateCount,
      changedCount: row.changedCount,
      createdAt: row.createdAt,
    }));

    const createdMeta = allMetasList.find((m) => m.revision === nextRevision)!;
    const candidateViews: PublishedCandidateView[] = results.map((r) => ({
      revision: nextRevision,
      publishAt: publishAtIso,
      reason: req.reason,
      candidateId: r.candidateId,
      shift: r.shift,
      centreId: r.centreId,
      seatNo: r.seatNo,
      dob: r.dob,
      sheetId: r.sheetId,
      imageKey: r.imageKey,
      keyVersion: r.keyVersion,
      scoringRunId: r.scoringRunId,
      normalisationVersion: normRow.version,
      quarterPoints: r.quarterPoints,
      rawScore: r.rawScore,
      normalisedScore: r.normalisedScore,
      correct: r.correct,
      wrong: r.wrong,
      blank: r.blank,
      rank: r.rank,
    }));

    return { meta: createdMeta, views: candidateViews, allMetas: allMetasList };
  });

  // Precompute Redis read model BEFORE publishAt so lookups are sub-ms & atomic at cutoff.
  await cacheRevisionToRedis(meta, views, allMetas);

  log.info(
    {
      revision: meta.revision,
      publishAt: meta.publishAt,
      candidateCount: meta.candidateCount,
      changedCount: meta.changedCount,
      scoringRunId: meta.scoringRunId,
      normalisationVersion: meta.normalisationVersion,
    },
    "published result revision and precomputed Redis read model",
  );

  return meta;
}

/**
 * Evaluate any scheduled publications whose `publishAt <= now()`.
 * Correctness beats punctuality: if the gate is NOT ready at the announced minute,
 * mark the schedule as `held` with failure reasons and DO NOT publish.
 */
export async function processDueSchedules(db: Db): Promise<number> {
  if (process.env.TEST_MODE === "1") await syncClock();
  const nowIso = new Date(now()).toISOString();

  const due = await db
    .select()
    .from(publicationSchedulesTable)
    .where(
      and(
        eq(publicationSchedulesTable.status, "scheduled"),
        lte(publicationSchedulesTable.publishAt, nowIso),
      ),
    )
    .orderBy(asc(publicationSchedulesTable.id));

  let processed = 0;
  for (const sched of due) {
    const gate = await evaluatePublicationGate(db, {
      rosterRunId: sched.rosterRunId ?? undefined,
      scoringRunId: sched.scoringRunId ?? undefined,
      normalisationVersion: sched.normalisationVersion ?? undefined,
    });

    if (!gate.ready) {
      log.warn(
        { scheduleId: sched.id, publishAt: sched.publishAt, reasons: gate.reasons },
        "scheduled publication HELD: publication gate not ready at announced time",
      );
      await db
        .update(publicationSchedulesTable)
        .set({
          status: "held",
          gateFailureReasons: gate.reasons,
          updatedAt: nowIso,
        })
        .where(eq(publicationSchedulesTable.id, sched.id));
      processed++;
      continue;
    }

    try {
      const meta = await publishResults(db, {
        reason: sched.reason,
        publishAt: sched.publishAt,
        rosterRunId: sched.rosterRunId ?? undefined,
        scoringRunId: sched.scoringRunId ?? undefined,
        normalisationVersion: sched.normalisationVersion ?? undefined,
      });
      await db
        .update(publicationSchedulesTable)
        .set({
          status: "published",
          revision: meta.revision,
          gateFailureReasons: null,
          updatedAt: nowIso,
        })
        .where(eq(publicationSchedulesTable.id, sched.id));
      processed++;
    } catch (err) {
      log.error({ err, scheduleId: sched.id }, "scheduled publication failed");
      await db
        .update(publicationSchedulesTable)
        .set({
          status: "held",
          gateFailureReasons: [err instanceof Error ? err.message : String(err)],
          updatedAt: nowIso,
        })
        .where(eq(publicationSchedulesTable.id, sched.id));
      processed++;
    }
  }
  return processed;
}
