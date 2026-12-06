import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GATEWAY_URL,
  SEED,
  apiJson,
  enqueueResultsEvent,
  loginAs,
  makeRng,
  pollUntil,
  resetResults,
  setResultsClockOffset,
} from "./results-helpers.ts";

describe("S12: precomputed Redis read model, atomic publishAt cutoff, privacy, and service isolation", () => {
  let boardToken: string;
  let cand1Token: string;
  let cand2Token: string;
  let deptToken: string;

  beforeAll(async () => {
    boardToken = await loginAs("board");
    cand1Token = await loginAs("candidate1");
    cand2Token = await loginAs("candidate2");
    deptToken = await loginAs("department1");
    await resetResults();
  });

  afterAll(async () => {
    await setResultsClockOffset(0);
  });

  it("ingests out-of-order + duplicate + v2 events, enforces 404 before publishAt, switches atomically, enforces candidate privacy, and serves web UI", async () => {
    const rng = makeRng(SEED);
    const runId = `alloc-s12-${SEED}`;
    const scoringRunId = `score-s12-${SEED}`;

    const rosterRows = [
      { candidateId: "candidate1", shift: "S1", centreId: "C01", seatNo: "101", dob: "1999-04-12" },
      { candidateId: "candidate2", shift: "S1", centreId: "C01", seatNo: "102", dob: "2000-08-21" },
      { candidateId: "candidate3", shift: "S2", centreId: "C02", seatNo: "201", dob: "1998-11-05" },
      { candidateId: "candidate4", shift: "S2", centreId: "C02", seatNo: "202", dob: "2001-02-14" },
      { candidateId: "candidate5", shift: "S3", centreId: "C03", seatNo: "301", dob: "1999-09-30" },
      { candidateId: "cand-extra-6", shift: "S3", centreId: "C03", seatNo: "302", dob: "2000-01-10" },
    ];

    // Send RosterChunk out of order (chunk 1 before chunk 0) and include a duplicate event + v2 unknown field!
    const chunk1EventId = randomUUID();
    await enqueueResultsEvent({
      id: chunk1EventId,
      type: "RosterChunk",
      version: 2,
      data: {
        runId,
        chunkNo: 1,
        totalChunks: 2,
        rows: rosterRows.slice(3),
        futureUnknownField: "ignored-by-consumer",
      },
    });
    // Duplicate delivery of the exact same event id with a distinct BullMQ jobId to exercise Postgres inbox dedupe
    await enqueueResultsEvent({
      id: chunk1EventId,
      type: "RosterChunk",
      version: 2,
      allowDuplicateJob: true,
      data: {
        runId,
        chunkNo: 1,
        totalChunks: 2,
        rows: rosterRows.slice(3),
        futureUnknownField: "ignored-by-consumer",
      },
    });
    await enqueueResultsEvent({
      type: "RosterChunk",
      version: 1,
      data: {
        runId,
        chunkNo: 0,
        totalChunks: 2,
        rows: rosterRows.slice(0, 3),
      },
    });

    // Send ScoringRunCompleted BEFORE ScoresChunk (out-of-order delivery)
    const keyVersions = { S1: 1, S2: 1, S3: 1 };
    await enqueueResultsEvent({
      type: "ScoringRunCompleted",
      version: 1,
      data: {
        scoringRunId,
        final: true,
        keyVersions,
        totalChunks: 2,
        sheetCount: rosterRows.length,
        pendingReview: 0,
      },
    });

    const scoreRows = rosterRows.map((r, idx) => {
      const correct = 60 + Math.floor(rng() * 40) + idx * 3;
      const wrong = Math.floor(rng() * 12);
      const blank = 150 - correct - wrong;
      return {
        candidateId: r.candidateId,
        shift: r.shift,
        sheetId: `sheet-${r.candidateId}-${SEED}`,
        imageKey: `sheets/sha256-${r.candidateId}-${SEED}`,
        quarterPoints: correct * 4 - wrong,
        correct,
        wrong,
        blank,
      };
    });

    const scoreChunk0Id = randomUUID();
    await enqueueResultsEvent({
      id: scoreChunk0Id,
      type: "ScoresChunk",
      version: 1,
      data: {
        scoringRunId,
        final: true,
        keyVersions,
        chunkNo: 0,
        totalChunks: 2,
        rows: scoreRows.slice(0, 3),
      },
    });
    // Duplicate ScoresChunk to prove idempotency
    await enqueueResultsEvent({
      id: scoreChunk0Id,
      type: "ScoresChunk",
      version: 1,
      allowDuplicateJob: true,
      data: {
        scoringRunId,
        final: true,
        keyVersions,
        chunkNo: 0,
        totalChunks: 2,
        rows: scoreRows.slice(0, 3),
      },
    });
    await enqueueResultsEvent({
      type: "ScoresChunk",
      version: 2,
      data: {
        scoringRunId,
        final: true,
        keyVersions,
        chunkNo: 1,
        totalChunks: 2,
        rows: scoreRows.slice(3),
        extraV2Tag: true,
      },
    });

    // Wait for results worker to finish ingesting all chunks & pass publication gate
    await pollUntil(async () => {
      const { status, data } = await apiJson<{ ready: boolean }>("/api/results/gate", {
        token: boardToken,
      });
      return status === 200 && data.ready ? data : null;
    }, 15_000, 150, "publication gate ready");

    // Precompute revision 1 with a future publishAt (+120s)
    const futurePublishAt = new Date(Date.now() + 120_000).toISOString();
    const pub = await apiJson<{ revision: number; candidateCount: number; publishAt: string }>(
      "/api/results/publish",
      {
        method: "POST",
        token: boardToken,
        body: {
          reason: "Official scheduled publication (S12)",
          publishAt: futurePublishAt,
          rosterRunId: runId,
          scoringRunId,
        },
      },
    );
    expect(pub.status).toBe(201);
    expect(pub.data.revision).toBe(1);
    expect(pub.data.candidateCount).toBe(rosterRows.length);

    // BEFORE publishAt: ALL lookups MUST return 404 (even though precomputed in Redis!)
    const beforeMe = await apiJson("/api/results/me", { token: cand1Token });
    const beforeCand = await apiJson("/api/results/candidates/candidate1", { token: cand1Token });
    const beforeMerit = await apiJson("/api/results/merit", { token: deptToken });
    const beforeSummary = await apiJson("/api/results/summary", { token: cand1Token });
    expect(beforeMe.status).toBe(404);
    expect(beforeCand.status).toBe(404);
    expect(beforeMerit.status).toBe(404);
    expect(beforeSummary.status).toBe(404);

    // Shift domain clock past publishAt (+130s)
    await setResultsClockOffset(130_000);

    // AT/AFTER publishAt: everyone sees revision 1 atomically!
    const [me1, me2, merit, summary] = await Promise.all([
      apiJson<{ revision: number; candidateId: string; rank: number; sheetId: string; imageKey: string; keyVersion: number; scoringRunId: string; normalisationVersion: number }>(
        "/api/results/me",
        { token: cand1Token },
      ),
      apiJson<{ revision: number; candidateId: string; rank: number }>("/api/results/me", {
        token: cand2Token,
      }),
      apiJson<{ revision: number; total: number; items: Array<{ rank: number; candidateId: string }> }>(
        "/api/results/merit?offset=0&limit=50",
        { token: deptToken },
      ),
      apiJson<{ revision: number; candidateCount: number }>("/api/results/summary", {
        token: cand1Token,
      }),
    ]);

    expect(me1.status).toBe(200);
    expect(me1.data.revision).toBe(1);
    expect(me1.data.candidateId).toBe("candidate1");
    expect(me1.data.sheetId).toBe(`sheet-candidate1-${SEED}`);
    expect(me1.data.imageKey).toBe(`sheets/sha256-candidate1-${SEED}`);
    expect(me1.data.keyVersion).toBe(1);
    expect(me1.data.scoringRunId).toBe(scoringRunId);
    expect(me1.data.normalisationVersion).toBe(1);

    expect(me2.status).toBe(200);
    expect(me2.data.revision).toBe(1);
    expect(me2.data.candidateId).toBe("candidate2");

    expect(merit.status).toBe(200);
    expect(merit.data.revision).toBe(1);
    expect(merit.data.total).toBe(rosterRows.length);
    expect(merit.data.items.map((x) => x.rank)).toEqual([1, 2, 3, 4, 5, 6]);

    expect(summary.status).toBe(200);
    expect(summary.data.revision).toBe(1);

    // Candidate privacy: candidate1 reading candidate2 MUST return 404 (never 403!)
    const crossRead = await apiJson("/api/results/candidates/candidate2", { token: cand1Token });
    expect(crossRead.status).toBe(404);
    const crossHistory = await apiJson("/api/results/candidates/candidate2/history", {
      token: cand1Token,
    });
    expect(crossHistory.status).toBe(404);

    // Burst read from Redis read model (25 concurrent lookups succeed without touching admissions/exam)
    const burst = await Promise.all(
      Array.from({ length: 25 }, () => apiJson<{ revision: number }>("/api/results/me", { token: cand1Token })),
    );
    expect(burst.every((r) => r.status === 200 && r.data.revision === 1)).toBe(true);

    // Verify gateway serves the compiled React web portal
    const webRes = await fetch(`${GATEWAY_URL}/`);
    expect(webRes.status).toBe(200);
    const html = await webRes.text();
    expect(html).toContain("ParikshaHub");
  });
});
