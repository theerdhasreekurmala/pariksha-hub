import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SEED,
  apiJson,
  enqueueResultsEvent,
  loginAs,
  pollUntil,
  resetResults,
  setResultsClockOffset,
} from "../scenarios/results-helpers.ts";

describe("I06: publication gate enforces correctness over punctuality", () => {
  let boardToken: string;
  let cand1Token: string;

  beforeAll(async () => {
    boardToken = await loginAs("board");
    cand1Token = await loginAs("candidate1");
    await resetResults();
  });

  afterAll(async () => {
    await setResultsClockOffset(0);
  });

  it("refuses publication when roster incomplete, key provisional, review queue non-empty, or sheets missing, holds scheduled publish, then publishes once ready", async () => {
    const runId = `alloc-s14-${SEED}`;
    const roster = [
      { candidateId: "candidate1", shift: "S1", centreId: "C1", seatNo: "1", dob: "1999-01-01" },
      { candidateId: "candidate2", shift: "S1", centreId: "C1", seatNo: "2", dob: "1999-02-01" },
      { candidateId: "candidate3", shift: "S2", centreId: "C2", seatNo: "1", dob: "1999-03-01" },
      { candidateId: "candidate4", shift: "S2", centreId: "C2", seatNo: "2", dob: "1999-04-01" },
    ];

    // 1. Partial roster (only chunk 0 of 2) -> gate MUST fail
    await enqueueResultsEvent({
      type: "RosterChunk",
      data: { runId, chunkNo: 0, totalChunks: 2, rows: roster.slice(0, 2) },
    });

    await pollUntil(async () => {
      const { data } = await apiJson<{ rosterRunId: string | null }>("/api/results/gate", {
        token: boardToken,
      });
      return data?.rosterRunId === runId ? data : null;
    }, 10_000, 150, "partial roster ingested");

    const fail1 = await apiJson<{ code: string; details: { reasons: string[] } }>(
      "/api/results/publish",
      { method: "POST", token: boardToken, body: { reason: "Attempt with incomplete roster" } },
    );
    expect(fail1.status).toBe(409);
    expect(fail1.data.code).toBe("GATE_NOT_READY");

    // Complete roster
    await enqueueResultsEvent({
      type: "RosterChunk",
      data: { runId, chunkNo: 1, totalChunks: 2, rows: roster.slice(2) },
    });

    const fullScores = roster.map((r, i) => ({
      candidateId: r.candidateId,
      shift: r.shift,
      sheetId: `sheet-${r.candidateId}`,
      imageKey: `sheets/${r.candidateId}`,
      quarterPoints: (80 + i * 10) * 4,
      correct: 80 + i * 10,
      wrong: 0,
      blank: 70 - i * 10,
    }));

    // 2. Provisional key (final=false) -> gate MUST fail
    const provRun = `score-prov-${SEED}`;
    await enqueueResultsEvent({
      type: "ScoresChunk",
      data: {
        scoringRunId: provRun,
        final: false,
        keyVersions: { S1: 1, S2: 1 },
        chunkNo: 0,
        totalChunks: 1,
        rows: fullScores,
      },
    });
    await enqueueResultsEvent({
      type: "ScoringRunCompleted",
      data: {
        scoringRunId: provRun,
        final: false,
        keyVersions: { S1: 1, S2: 1 },
        totalChunks: 1,
        sheetCount: 4,
        pendingReview: 0,
      },
    });

    await pollUntil(async () => {
      const { data } = await apiJson<{ scoringRunId: string | null; checks: { scoringComplete: boolean } }>(
        `/api/results/gate?scoringRunId=${provRun}`,
        { token: boardToken },
      );
      return data?.scoringRunId === provRun && data.checks.scoringComplete ? data : null;
    }, 10_000, 150, "provisional run ingested");

    const failProv = await apiJson<{ code: string }>("/api/results/publish", {
      method: "POST",
      token: boardToken,
      body: { reason: "Attempt with provisional key", scoringRunId: provRun, rosterRunId: runId },
    });
    expect(failProv.status).toBe(409);
    expect(failProv.data.code).toBe("GATE_NOT_READY");

    // 3. Final key but pendingReview > 0 -> gate MUST fail AND scheduled publication MUST HOLD!
    const pendingRun = `score-pending-${SEED}`;
    await enqueueResultsEvent({
      type: "ScoresChunk",
      data: {
        scoringRunId: pendingRun,
        final: true,
        keyVersions: { S1: 2, S2: 2 },
        chunkNo: 0,
        totalChunks: 1,
        rows: fullScores,
      },
    });
    await enqueueResultsEvent({
      type: "ScoringRunCompleted",
      data: {
        scoringRunId: pendingRun,
        final: true,
        keyVersions: { S1: 2, S2: 2 },
        totalChunks: 1,
        sheetCount: 4,
        pendingReview: 3,
      },
    });

    await pollUntil(async () => {
      const { data } = await apiJson<{ checks: { pendingReview: number | null } }>(
        `/api/results/gate?scoringRunId=${pendingRun}`,
        { token: boardToken },
      );
      return data?.checks?.pendingReview === 3 ? data : null;
    }, 10_000, 150, "pending review run ingested");

    // Schedule publication for +30s from now
    const announcedAt = new Date(Date.now() + 30_000).toISOString();
    const sched = await apiJson<{ id: number; status: string }>("/api/results/publications/schedule", {
      method: "POST",
      token: boardToken,
      body: {
        publishAt: announcedAt,
        reason: "Announced 17:00 publication",
        rosterRunId: runId,
        scoringRunId: pendingRun,
      },
    });
    expect(sched.status).toBe(201);

    // Advance clock past announced minute -> correctness beats punctuality => HELD, NOT published!
    await setResultsClockOffset(45_000);
    await apiJson("/api/results/publications/check", { method: "POST", token: boardToken });

    const schedules = await apiJson<{
      items: Array<{ id: number; status: string; gateFailureReasons: string[] | null }>;
    }>("/api/results/publications/schedules", { token: boardToken });
    const held = schedules.data.items.find((s) => s.id === sched.data.id);
    expect(held?.status).toBe("held");
    expect(held?.gateFailureReasons?.some((r) => r.includes("review queue"))).toBe(true);

    // Candidate lookup MUST still be 404 (nothing leaked!)
    const still404 = await apiJson("/api/results/me", { token: cand1Token });
    expect(still404.status).toBe(404);

    // 4. Missing sheet (3 of 4 candidates) -> gate MUST fail
    const missingRun = `score-missing-${SEED}`;
    await enqueueResultsEvent({
      type: "ScoresChunk",
      data: {
        scoringRunId: missingRun,
        final: true,
        keyVersions: { S1: 2, S2: 2 },
        chunkNo: 0,
        totalChunks: 1,
        rows: fullScores.slice(0, 3),
      },
    });
    await enqueueResultsEvent({
      type: "ScoringRunCompleted",
      data: {
        scoringRunId: missingRun,
        final: true,
        keyVersions: { S1: 2, S2: 2 },
        totalChunks: 1,
        sheetCount: 3,
        pendingReview: 0,
      },
    });

    await pollUntil(async () => {
      const { data } = await apiJson<{ checks: { missingCandidatesCount: number } }>(
        `/api/results/gate?scoringRunId=${missingRun}&rosterRunId=${runId}`,
        { token: boardToken },
      );
      return data?.checks?.missingCandidatesCount === 1 ? data : null;
    }, 10_000, 150, "missing candidate run ingested");

    const failMissing = await apiJson("/api/results/publish", {
      method: "POST",
      token: boardToken,
      body: { reason: "Attempt with missing sheet", rosterRunId: runId, scoringRunId: missingRun },
    });
    expect(failMissing.status).toBe(409);

    // 5. Final clean scoring run (all 4 sheets, final=true, pendingReview=0, all shifts covered) -> PASSES!
    const cleanRun = `score-clean-${SEED}`;
    await enqueueResultsEvent({
      type: "ScoresChunk",
      data: {
        scoringRunId: cleanRun,
        final: true,
        keyVersions: { S1: 2, S2: 2 },
        chunkNo: 0,
        totalChunks: 1,
        rows: fullScores,
      },
    });
    await enqueueResultsEvent({
      type: "ScoringRunCompleted",
      data: {
        scoringRunId: cleanRun,
        final: true,
        keyVersions: { S1: 2, S2: 2 },
        totalChunks: 1,
        sheetCount: 4,
        pendingReview: 0,
      },
    });

    await pollUntil(async () => {
      const { data } = await apiJson<{ ready: boolean }>(
        `/api/results/gate?scoringRunId=${cleanRun}&rosterRunId=${runId}`,
        { token: boardToken },
      );
      return data?.ready ? data : null;
    }, 10_000, 150, "clean run gate ready");

    const pub = await apiJson<{ revision: number }>("/api/results/publish", {
      method: "POST",
      token: boardToken,
      body: { reason: "Clean final publication", rosterRunId: runId, scoringRunId: cleanRun },
    });
    expect(pub.status).toBe(201);
    expect(pub.data.revision).toBe(1);

    const visibleNow = await apiJson<{ revision: number; candidateId: string }>("/api/results/me", {
      token: cand1Token,
    });
    expect(visibleNow.status).toBe(200);
    expect(visibleNow.data.revision).toBe(1);
    expect(visibleNow.data.candidateId).toBe("candidate1");
  });
});
