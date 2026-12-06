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

describe("I05: multi-shift normalisation, zero-SD shift, tie-breaking, provenance, and versioned normalisation data", () => {
  let boardToken: string;
  let deptToken: string;

  beforeAll(async () => {
    boardToken = await loginAs("board");
    deptToken = await loginAs("department1");
    await resetResults();
  });

  afterAll(async () => {
    await setResultsClockOffset(0);
  });

  it("computes exact population-SD normalised scores, zero-SD fallback, strict merit tie-breakers, invariant-5 provenance, and data-driven v2 normalisation", async () => {
    const runId = `alloc-s13-${SEED}`;
    const scoringRunId = `score-s13-${SEED}`;
    const keyVersions = { S1: 1, S2: 1, S3: 1 };

    // Carefully designed dataset:
    // S1: raw 10 (40qp), 20 (80qp) -> mean=15, sd=5
    // S2: raw 30 (120qp), 50 (200qp) -> mean=40, sd=10
    // S3: raw 25 (100qp), 25 (100qp), 25 (100qp), 25 (100qp) -> zero-SD shift!
    // Overall values: [10, 20, 30, 50, 25, 25, 25, 25] -> sum=210, N=8 -> overallMean=26.25
    // Overall pop variance = ((16.25^2 + 6.25^2 + 3.75^2 + 23.75^2 + 4*1.25^2) / 8)
    //   = (264.0625 + 39.0625 + 14.0625 + 564.0625 + 6.25) / 8 = 887.5 / 8 = 110.9375
    // overallSD = sqrt(110.9375) = 10.532687216470448
    // S1 raw 20 (z=+1) & S2 raw 50 (z=+1) -> 26.25 + 10.532687 = 36.78
    // S3 (zero SD) -> overallMean = 26.25 (all 4 tie on normalised=26.25!)
    //   S3 tie-break: wrong ASC -> dob ASC -> candidateId ASC!
    // S1 raw 10 (z=-1) & S2 raw 30 (z=-1) -> 26.25 - 10.532687 = 15.72
    const roster = [
      { candidateId: "s1-low", shift: "S1", centreId: "C1", seatNo: "1", dob: "2000-01-01" },
      { candidateId: "s1-high", shift: "S1", centreId: "C1", seatNo: "2", dob: "1999-01-01" },
      { candidateId: "s2-low", shift: "S2", centreId: "C2", seatNo: "1", dob: "2000-01-01" },
      { candidateId: "s2-high", shift: "S2", centreId: "C2", seatNo: "2", dob: "1998-01-01" },
      { candidateId: "s3-b", shift: "S3", centreId: "C3", seatNo: "1", dob: "1999-05-10" },
      { candidateId: "s3-a", shift: "S3", centreId: "C3", seatNo: "2", dob: "1999-05-10" },
      { candidateId: "s3-older", shift: "S3", centreId: "C3", seatNo: "3", dob: "1998-03-01" },
      { candidateId: "s3-few-wrong", shift: "S3", centreId: "C3", seatNo: "4", dob: "2002-07-15" },
    ];

    const scores = [
      { candidateId: "s1-low", shift: "S1", quarterPoints: 40, correct: 11, wrong: 4, blank: 135 },
      { candidateId: "s1-high", shift: "S1", quarterPoints: 80, correct: 20, wrong: 0, blank: 130 },
      { candidateId: "s2-low", shift: "S2", quarterPoints: 120, correct: 30, wrong: 0, blank: 120 },
      { candidateId: "s2-high", shift: "S2", quarterPoints: 200, correct: 51, wrong: 4, blank: 95 },
      { candidateId: "s3-b", shift: "S3", quarterPoints: 100, correct: 26, wrong: 4, blank: 120 },
      { candidateId: "s3-a", shift: "S3", quarterPoints: 100, correct: 26, wrong: 4, blank: 120 },
      { candidateId: "s3-older", shift: "S3", quarterPoints: 100, correct: 26, wrong: 4, blank: 120 },
      { candidateId: "s3-few-wrong", shift: "S3", quarterPoints: 100, correct: 25, wrong: 0, blank: 125 },
    ].map((s) => ({
      ...s,
      sheetId: `sheet-${s.candidateId}`,
      imageKey: `sheets/img-${s.candidateId}`,
    }));

    await enqueueResultsEvent({
      type: "RosterChunk",
      data: { runId, chunkNo: 0, totalChunks: 1, rows: roster },
    });
    await enqueueResultsEvent({
      type: "ScoresChunk",
      data: { scoringRunId, final: true, keyVersions, chunkNo: 0, totalChunks: 1, rows: scores },
    });
    await enqueueResultsEvent({
      type: "ScoringRunCompleted",
      data: { scoringRunId, final: true, keyVersions, totalChunks: 1, sheetCount: scores.length, pendingReview: 0 },
    });

    await pollUntil(async () => {
      const { data } = await apiJson<{ ready: boolean }>("/api/results/gate", { token: boardToken });
      return data?.ready ? data : null;
    }, 15_000, 150, "s13 gate ready");

    const pub1 = await apiJson<{ revision: number; normalisationVersion: number }>(
      "/api/results/publish",
      {
        method: "POST",
        token: boardToken,
        body: { reason: "Initial v1 normalisation publish (S13)", rosterRunId: runId, scoringRunId },
      },
    );
    expect(pub1.status).toBe(201);
    expect(pub1.data.revision).toBe(1);
    expect(pub1.data.normalisationVersion).toBe(1);

    const merit1 = await apiJson<{
      revision: number;
      items: Array<{
        rank: number;
        candidateId: string;
        normalisedScore: number;
        sheetId: string;
        keyVersion: number;
        scoringRunId: string;
        normalisationVersion: number;
      }>;
    }>("/api/results/merit?limit=50", { token: deptToken });

    expect(merit1.status).toBe(200);
    // Exact expected merit order:
    // 1. s1-high (36.78, wrong 0)
    // 2. s2-high (36.78, wrong 4)
    // 3. s3-few-wrong (26.25, wrong 0)
    // 4. s3-older (26.25, wrong 4, dob 1998-03-01)
    // 5. s3-a (26.25, wrong 4, dob 1999-05-10, id s3-a)
    // 6. s3-b (26.25, wrong 4, dob 1999-05-10, id s3-b)
    // 7. s2-low (15.72, wrong 0)
    // 8. s1-low (15.72, wrong 4)
    expect(merit1.data.items.map((x) => [x.candidateId, x.normalisedScore, x.rank])).toEqual([
      ["s1-high", 36.78, 1],
      ["s2-high", 36.78, 2],
      ["s3-few-wrong", 26.25, 3],
      ["s3-older", 26.25, 4],
      ["s3-a", 26.25, 5],
      ["s3-b", 26.25, 6],
      ["s2-low", 15.72, 7],
      ["s1-low", 15.72, 8],
    ]);

    // Invariant 5 provenance check on individual candidate lookup
    const candView = await apiJson<{
      sheetId: string;
      imageKey: string;
      keyVersion: number;
      scoringRunId: string;
      normalisationVersion: number;
    }>("/api/results/candidates/s3-older", { token: boardToken });
    expect(candView.status).toBe(200);
    expect(candView.data).toMatchObject({
      sheetId: "sheet-s3-older",
      imageKey: "sheets/img-s3-older",
      keyVersion: 1,
      scoringRunId,
      normalisationVersion: 1,
    });

    // Data-driven normalisation version v2 (adds +10.00 offset without code changes)
    const createV2 = await apiJson<{ version: number }>("/api/results/normalisation/versions", {
      method: "POST",
      token: boardToken,
      body: {
        name: "z-score-offset-v2",
        description: "Data-configured +10 offset version",
        active: true,
        params: {
          sdType: "population",
          roundMode: "half_away_from_zero",
          decimals: 2,
          zeroSdFallback: "overall_mean",
          scaleMultiplier: 1,
          offset: 10,
        },
      },
    });
    expect(createV2.status).toBe(201);
    expect(createV2.data.version).toBe(2);

    const pub2 = await apiJson<{ revision: number; normalisationVersion: number }>(
      "/api/results/publish",
      {
        method: "POST",
        token: boardToken,
        body: {
          reason: "Re-normalised with data version 2",
          rosterRunId: runId,
          scoringRunId,
          normalisationVersion: 2,
        },
      },
    );
    expect(pub2.status).toBe(201);
    expect(pub2.data.revision).toBe(2);
    expect(pub2.data.normalisationVersion).toBe(2);

    const s3After = await apiJson<{ revision: number; normalisedScore: number; normalisationVersion: number }>(
      "/api/results/candidates/s3-older",
      { token: boardToken },
    );
    expect(s3After.status).toBe(200);
    expect(s3After.data.revision).toBe(2);
    expect(s3After.data.normalisationVersion).toBe(2);
    expect(s3After.data.normalisedScore).toBe(36.25); // 26.25 + 10.00
  });
});
