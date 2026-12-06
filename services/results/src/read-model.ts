import { asc, eq } from "drizzle-orm";
import { log, redis } from "@ph/shared";
import type { Db } from "./db-types.ts";
import {
  publishedResultsTable,
  resultRevisionsTable,
  type RevisionStats,
} from "./schema.ts";

export const REDIS_REVISIONS_META_KEY = "results:revisions_meta";

export function revCandidatesKey(revision: number): string {
  return `results:rev:${revision}:candidates`;
}

export function revMeritKey(revision: number): string {
  return `results:rev:${revision}:merit`;
}

export function revReadyKey(revision: number): string {
  return `results:rev:${revision}:ready`;
}

export interface PublishedRevisionMeta {
  revision: number;
  rosterRunId: string;
  scoringRunId: string;
  normalisationVersion: number;
  keyVersions: Record<string, number>;
  reason: string;
  publishAt: string;
  publishAtMs: number;
  stats: RevisionStats;
  candidateCount: number;
  changedCount: number;
  createdAt: string;
}

export interface PublishedCandidateView {
  revision: number;
  publishAt: string;
  reason: string;
  candidateId: string;
  shift: string;
  centreId: string;
  seatNo: string;
  dob: string;
  sheetId: string;
  imageKey: string;
  keyVersion: number;
  scoringRunId: string;
  normalisationVersion: number;
  quarterPoints: number;
  rawScore: number;
  normalisedScore: number;
  correct: number;
  wrong: number;
  blank: number;
  rank: number;
}

export interface MeritEntry {
  rank: number;
  candidateId: string;
  shift: string;
  centreId: string;
  seatNo: string;
  dob: string;
  rawScore: number;
  normalisedScore: number;
  correct: number;
  wrong: number;
  blank: number;
  sheetId: string;
  keyVersion: number;
  scoringRunId: string;
  normalisationVersion: number;
}

export interface CandidateRevisionDiff {
  revision: number;
  publishAt: string;
  reason: string;
  shift: string;
  rawScore: number;
  normalisedScore: number;
  quarterPoints: number;
  correct: number;
  wrong: number;
  blank: number;
  rank: number;
  sheetId: string;
  imageKey: string;
  keyVersion: number;
  scoringRunId: string;
  normalisationVersion: number;
  deltaRawScore: number | null;
  deltaNormalisedScore: number | null;
  deltaRank: number | null;
  previousKeyVersion: number | null;
  previousScoringRunId: string | null;
  changedFromPrevious: boolean;
}

const REDIS_BATCH = 500;

function toMeta(row: typeof resultRevisionsTable.$inferSelect): PublishedRevisionMeta {
  const publishAtMs = Date.parse(row.publishAt);
  return {
    revision: row.revision,
    rosterRunId: row.rosterRunId,
    scoringRunId: row.scoringRunId,
    normalisationVersion: row.normalisationVersion,
    keyVersions: row.keyVersions,
    reason: row.reason,
    publishAt: row.publishAt,
    publishAtMs,
    stats: row.stats,
    candidateCount: row.candidateCount,
    changedCount: row.changedCount,
    createdAt: row.createdAt,
  };
}

function toCandidateView(
  row: typeof publishedResultsTable.$inferSelect,
  publishAt: string,
): PublishedCandidateView {
  return {
    revision: row.revision,
    publishAt,
    reason: row.reason,
    candidateId: row.candidateId,
    shift: row.shift,
    centreId: row.centreId,
    seatNo: row.seatNo,
    dob: row.dob,
    sheetId: row.sheetId,
    imageKey: row.imageKey,
    keyVersion: row.keyVersion,
    scoringRunId: row.scoringRunId,
    normalisationVersion: row.normalisationVersion,
    quarterPoints: row.quarterPoints,
    rawScore: Number(row.rawScore),
    normalisedScore: Number(row.normalisedScore),
    correct: row.correct,
    wrong: row.wrong,
    blank: row.blank,
    rank: row.rank,
  };
}

function toMeritEntry(view: PublishedCandidateView): MeritEntry {
  return {
    rank: view.rank,
    candidateId: view.candidateId,
    shift: view.shift,
    centreId: view.centreId,
    seatNo: view.seatNo,
    dob: view.dob,
    rawScore: view.rawScore,
    normalisedScore: view.normalisedScore,
    correct: view.correct,
    wrong: view.wrong,
    blank: view.blank,
    sheetId: view.sheetId,
    keyVersion: view.keyVersion,
    scoringRunId: view.scoringRunId,
    normalisationVersion: view.normalisationVersion,
  };
}

/**
 * Precompute one published revision into Redis (candidates hash + ordered merit list),
 * then atomically refresh `results:revisions_meta`.
 */
export async function cacheRevisionToRedis(
  meta: PublishedRevisionMeta,
  rowsOrderedByRank: PublishedCandidateView[],
  allMetas: PublishedRevisionMeta[],
): Promise<void> {
  const r = redis();
  const candKey = revCandidatesKey(meta.revision);
  const meritKey = revMeritKey(meta.revision);
  const readyKey = revReadyKey(meta.revision);

  await r.del(candKey, meritKey, readyKey);

  for (let i = 0; i < rowsOrderedByRank.length; i += REDIS_BATCH) {
    const slice = rowsOrderedByRank.slice(i, i + REDIS_BATCH);
    const pipe = r.pipeline();
    const hashFields: Record<string, string> = {};
    const meritValues: string[] = [];
    for (const view of slice) {
      hashFields[view.candidateId] = JSON.stringify(view);
      meritValues.push(JSON.stringify(toMeritEntry(view)));
    }
    if (Object.keys(hashFields).length > 0) pipe.hset(candKey, hashFields);
    if (meritValues.length > 0) pipe.rpush(meritKey, ...meritValues);
    await pipe.exec();
  }

  const sortedMetas = [...allMetas].sort((a, b) => a.revision - b.revision);
  await r.pipeline().set(readyKey, "1").set(REDIS_REVISIONS_META_KEY, JSON.stringify(sortedMetas)).exec();
}

/** Rehydrate the entire Redis read model from Postgres (used after a cold Redis restart). */
export async function hydrateReadModelFromDb(db: Db): Promise<PublishedRevisionMeta[]> {
  const revRows = await db
    .select()
    .from(resultRevisionsTable)
    .orderBy(asc(resultRevisionsTable.revision));
  const metas = revRows.map(toMeta);

  if (metas.length === 0) {
    await redis().set(REDIS_REVISIONS_META_KEY, "[]");
    return [];
  }

  for (const meta of metas) {
    const ready = await redis().get(revReadyKey(meta.revision));
    if (ready === "1") continue;
    const rows = await db
      .select()
      .from(publishedResultsTable)
      .where(eq(publishedResultsTable.revision, meta.revision))
      .orderBy(asc(publishedResultsTable.rank));
    const views = rows.map((row) => toCandidateView(row, meta.publishAt));
    await cacheRevisionToRedis(meta, views, metas);
  }

  await redis().set(REDIS_REVISIONS_META_KEY, JSON.stringify(metas));
  return metas;
}

export async function getAllRevisionsMeta(db: Db): Promise<PublishedRevisionMeta[]> {
  try {
    const raw = await redis().get(REDIS_REVISIONS_META_KEY);
    if (raw) return JSON.parse(raw) as PublishedRevisionMeta[];
  } catch (err) {
    log.warn({ err }, "redis read failed for revisions_meta, falling back to DB");
  }
  return hydrateReadModelFromDb(db);
}

/** Returns all published revisions whose `publishAt <= currentTimeMs`, sorted ASC. */
export async function getVisibleRevisions(
  db: Db,
  currentTimeMs: number,
): Promise<PublishedRevisionMeta[]> {
  const metas = await getAllRevisionsMeta(db);
  return metas.filter((m) => m.publishAtMs <= currentTimeMs);
}

/** Returns the latest visible revision at `currentTimeMs`, or null if none are visible yet. */
export async function getLatestVisibleRevision(
  db: Db,
  currentTimeMs: number,
): Promise<PublishedRevisionMeta | null> {
  const visible = await getVisibleRevisions(db, currentTimeMs);
  return visible.length > 0 ? visible[visible.length - 1] : null;
}

/** Lookup one candidate's result for a specific revision from Redis (fallback to DB). */
export async function getCandidateFromReadModel(
  db: Db,
  meta: PublishedRevisionMeta,
  candidateId: string,
): Promise<PublishedCandidateView | null> {
  try {
    const ready = await redis().get(revReadyKey(meta.revision));
    if (ready === "1") {
      const raw = await redis().hget(revCandidatesKey(meta.revision), candidateId);
      return raw ? (JSON.parse(raw) as PublishedCandidateView) : null;
    }
  } catch (err) {
    log.warn({ err, revision: meta.revision }, "redis candidate lookup failed, falling back to DB");
  }

  const rows = await db
    .select()
    .from(publishedResultsTable)
    .where(eq(publishedResultsTable.revision, meta.revision))
    .orderBy(asc(publishedResultsTable.rank));
  const views = rows.map((r) => toCandidateView(r, meta.publishAt));
  const allMetas = await getAllRevisionsMeta(db);
  await cacheRevisionToRedis(meta, views, allMetas).catch(() => {});
  return views.find((v) => v.candidateId === candidateId) ?? null;
}

/** Lookup all visible revisions for a candidate with per-revision deltas ("why it changed"). */
export async function getCandidateHistoryFromReadModel(
  db: Db,
  candidateId: string,
  currentTimeMs: number,
): Promise<{ candidateId: string; latestRevision: number; revisions: CandidateRevisionDiff[] } | null> {
  const visible = await getVisibleRevisions(db, currentTimeMs);
  if (visible.length === 0) return null;

  const views: PublishedCandidateView[] = [];
  for (const meta of visible) {
    const view = await getCandidateFromReadModel(db, meta, candidateId);
    if (view) views.push(view);
  }
  if (views.length === 0) return null;

  const diffs: CandidateRevisionDiff[] = views.map((v, idx) => {
    const prev = idx > 0 ? views[idx - 1] : null;
    const deltaRawScore = prev ? Number((v.rawScore - prev.rawScore).toFixed(2)) : null;
    const deltaNormalisedScore = prev
      ? Number((v.normalisedScore - prev.normalisedScore).toFixed(2))
      : null;
    const deltaRank = prev ? v.rank - prev.rank : null;
    const changedFromPrevious = prev
      ? v.quarterPoints !== prev.quarterPoints ||
        v.normalisedScore !== prev.normalisedScore ||
        v.rank !== prev.rank ||
        v.keyVersion !== prev.keyVersion ||
        v.normalisationVersion !== prev.normalisationVersion
      : false;
    return {
      revision: v.revision,
      publishAt: v.publishAt,
      reason: v.reason,
      shift: v.shift,
      rawScore: v.rawScore,
      normalisedScore: v.normalisedScore,
      quarterPoints: v.quarterPoints,
      correct: v.correct,
      wrong: v.wrong,
      blank: v.blank,
      rank: v.rank,
      sheetId: v.sheetId,
      imageKey: v.imageKey,
      keyVersion: v.keyVersion,
      scoringRunId: v.scoringRunId,
      normalisationVersion: v.normalisationVersion,
      deltaRawScore,
      deltaNormalisedScore,
      deltaRank,
      previousKeyVersion: prev ? prev.keyVersion : null,
      previousScoringRunId: prev ? prev.scoringRunId : null,
      changedFromPrevious,
    };
  });

  return {
    candidateId,
    latestRevision: views[views.length - 1].revision,
    revisions: diffs,
  };
}

/** Paginated merit list lookup from Redis list (fallback to DB). */
export async function getMeritPageFromReadModel(
  db: Db,
  meta: PublishedRevisionMeta,
  offset: number,
  limit: number,
): Promise<{ total: number; items: MeritEntry[] }> {
  try {
    const ready = await redis().get(revReadyKey(meta.revision));
    if (ready === "1") {
      const meritKey = revMeritKey(meta.revision);
      const [total, rawItems] = await Promise.all([
        redis().llen(meritKey),
        redis().lrange(meritKey, offset, offset + limit - 1),
      ]);
      return {
        total,
        items: rawItems.map((s) => JSON.parse(s) as MeritEntry),
      };
    }
  } catch (err) {
    log.warn({ err, revision: meta.revision }, "redis merit lookup failed, falling back to DB");
  }

  const rows = await db
    .select()
    .from(publishedResultsTable)
    .where(eq(publishedResultsTable.revision, meta.revision))
    .orderBy(asc(publishedResultsTable.rank));
  const views = rows.map((r) => toCandidateView(r, meta.publishAt));
  const allMetas = await getAllRevisionsMeta(db);
  await cacheRevisionToRedis(meta, views, allMetas).catch(() => {});
  return {
    total: views.length,
    items: views.slice(offset, offset + limit).map(toMeritEntry),
  };
}

/** Clear all results:* cache keys (used by TEST_MODE reset). */
export async function clearResultsCache(): Promise<void> {
  const r = redis();
  let cursor = "0";
  const toDelete: string[] = [REDIS_REVISIONS_META_KEY];
  do {
    const [nextCursor, keys] = await r.scan(cursor, "MATCH", "results:rev:*", "COUNT", 200);
    cursor = nextCursor;
    toDelete.push(...keys);
  } while (cursor !== "0");
  if (toDelete.length > 0) {
    await r.del(...toDelete);
  }
}
