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

describe("I07: immutable revision history, key-revision diffs, admit-card invalidations, and outbox notifications", () => {
  let boardToken: string;
  let cand1Token: string;
  let cand2Token: string;

  beforeAll(async () => {
    boardToken = await loginAs("board");
    cand1Token = await loginAs("candidate1");
    cand2Token = await loginAs("candidate2");
    await resetResults();
  });

  afterAll(async () => {
    await setResultsClockOffset(0);
  });

  it("preserves immutable rev 1, publishes rev 2 on revised key with atomic cutoff, serves candidate diff history, and relays notifications", async () => {
    const runId = `alloc-s15-${SEED}`;
    const runV1 = `score-s15-v1-${SEED}`;
    const runV2 = `score-s15-v2-${SEED}`;

    const roster = [
      { candidateId: "candidate1", shift: "S1", centreId: "C1", seatNo: "1", dob: "1999-01-10" },
      { candidateId: "candidate2", shift: "S1", centreId: "C1", seatNo: "2", dob: "2000-02-20" },
      { candidateId: "candidate3", shift: "S2", centreId: "C2", seatNo: "1", dob: "1998-06-15" },
      { candidateId: "candidate4", shift: "S2", centreId: "C2", seatNo: "2", dob: "2001-03-05" },
    ];

    const scoresV1 = [
      { candidateId: "candidate1", shift: "S1", sheetId: "sh-1", imageKey: "sheets/1", quarterPoints: 160, correct: 40, wrong: 0, blank: 110 }, // 40.00
      { candidateId: "candidate2", shift: "S1", sheetId: "sh-2", imageKey: "sheets/2", quarterPoints: 200, correct: 50, wrong: 0, blank: 100 }, // 50.00
      { candidateId: "candidate3", shift: "S2", sheetId: "sh-3", imageKey: "sheets/3", quarterPoints: 120, correct: 30, wrong: 0, blank: 120 }, // 30.00
      { candidateId: "candidate4", shift: "S2", sheetId: "sh-4", imageKey: "sheets/4", quarterPoints: 240, correct: 60, wrong: 0, blank: 90 },  // 60.00
    ];

    await enqueueResultsEvent({
      type: "RosterChunk",
      data: { runId, chunkNo: 0, totalChunks: 1, rows: roster },
    });
    await enqueueResultsEvent({
      type: "AdmitCardInvalidated",
      data: { candidateId: "candidate1", cardId: "card-v1-old", reason: "photo-changed" },
    });
    await enqueueResultsEvent({
      type: "ScoresChunk",
      data: { scoringRunId: runV1, final: true, keyVersions: { S1: 1, S2: 1 }, chunkNo: 0, totalChunks: 1, rows: scoresV1 },
    });
    await enqueueResultsEvent({
      type: "ScoringRunCompleted",
      data: { scoringRunId: runV1, final: true, keyVersions: { S1: 1, S2: 1 }, totalChunks: 1, sheetCount: 4, pendingReview: 0 },
    });

    await pollUntil(async () => {
      const { data } = await apiJson<{ ready: boolean }>(`/api/results/gate?scoringRunId=${runV1}`, {
        token: boardToken,
      });
      return data?.ready ? data : null;
    }, 15_000, 150, "s15 rev1 gate ready");

    // Publish rev 1 immediately
    const pub1 = await apiJson<{ revision: number; changedCount: number }>("/api/results/publish", {
      method: "POST",
      token: boardToken,
      body: { reason: "Initial final key v1", rosterRunId: runId, scoringRunId: runV1 },
    });
    expect(pub1.status).toBe(201);
    expect(pub1.data.revision).toBe(1);
    expect(pub1.data.changedCount).toBe(4);

    // Wait for outbox relay + results.notify worker to deliver notifications (department + sms + whatsapp)
    const rev1Notifs = await pollUntil(async () => {
      const { data } = await apiJson<{
        items: Array<{ channel: string; target: string; status: string }>;
      }>("/api/results/notifications?revision=1", { token: boardToken });
      const dept = data?.items?.find((i) => i.channel === "department");
      const allDone =
        data?.items?.length >= 9 &&
        data.items.every((i) => i.status === "delivered" || i.status === "accepted");
      return dept?.status === "delivered" && allDone ? data.items : null;
    }, 20_000, 250, "rev1 notifications delivered");
    expect(rev1Notifs.some((n) => n.channel === "department" && n.status === "delivered")).toBe(true);
    expect(rev1Notifs.filter((n) => n.channel === "sms").length).toBe(4);
    expect(rev1Notifs.filter((n) => n.channel === "whatsapp").length).toBe(4);

    // Verify AdmitCardInvalidated audit trail recorded for candidate1
    const invRes = await apiJson<{ items: Array<{ cardId: string; reason: string }> }>(
      "/api/results/candidates/candidate1/invalidations",
      { token: cand1Token },
    );
    expect(invRes.status).toBe(200);
    expect(invRes.data.items.some((i) => i.cardId === "card-v1-old" && i.reason === "photo-changed")).toBe(
      true,
    );

    const cand1Rev1Before = await apiJson<{
      revision: number;
      rawScore: number;
      normalisedScore: number;
      rank: number;
      keyVersion: number;
    }>("/api/results/me", { token: cand1Token });
    expect(cand1Rev1Before.status).toBe(200);
    expect(cand1Rev1Before.data.revision).toBe(1);
    expect(cand1Rev1Before.data.rawScore).toBe(40);

    // Revised final key v2 for S1: candidate1 gains +60 quarter-points (+15 raw, overtakes candidate2!)
    const scoresV2 = [
      { candidateId: "candidate1", shift: "S1", sheetId: "sh-1", imageKey: "sheets/1", quarterPoints: 220, correct: 55, wrong: 0, blank: 95 }, // 55.00
      { candidateId: "candidate2", shift: "S1", sheetId: "sh-2", imageKey: "sheets/2", quarterPoints: 200, correct: 50, wrong: 0, blank: 100 }, // 50.00
      { candidateId: "candidate3", shift: "S2", sheetId: "sh-3", imageKey: "sheets/3", quarterPoints: 120, correct: 30, wrong: 0, blank: 120 }, // 30.00
      { candidateId: "candidate4", shift: "S2", sheetId: "sh-4", imageKey: "sheets/4", quarterPoints: 240, correct: 60, wrong: 0, blank: 90 },  // 60.00
    ];

    await enqueueResultsEvent({
      type: "ScoresChunk",
      data: { scoringRunId: runV2, final: true, keyVersions: { S1: 2, S2: 1 }, chunkNo: 0, totalChunks: 1, rows: scoresV2 },
    });
    await enqueueResultsEvent({
      type: "ScoringRunCompleted",
      data: { scoringRunId: runV2, final: true, keyVersions: { S1: 2, S2: 1 }, totalChunks: 1, sheetCount: 4, pendingReview: 0 },
    });

    await pollUntil(async () => {
      const { data } = await apiJson<{ ready: boolean }>(`/api/results/gate?scoringRunId=${runV2}`, {
        token: boardToken,
      });
      return data?.ready ? data : null;
    }, 15_000, 150, "s15 rev2 gate ready");

    // Precompute rev 2 for future publishAt (+90s)
    const rev2PublishAt = new Date(Date.now() + 90_000).toISOString();
    const pub2 = await apiJson<{ revision: number }>("/api/results/publish", {
      method: "POST",
      token: boardToken,
      body: {
        reason: "Revised final answer key v2 for shift S1 (3 questions dropped)",
        publishAt: rev2PublishAt,
        rosterRunId: runId,
        scoringRunId: runV2,
      },
    });
    expect(pub2.status).toBe(201);
    expect(pub2.data.revision).toBe(2);

    // Before rev2PublishAt: candidates STILL see rev 1!
    const stillRev1 = await apiJson<{ revision: number }>("/api/results/me", { token: cand1Token });
    expect(stillRev1.status).toBe(200);
    expect(stillRev1.data.revision).toBe(1);

    // Advance clock past rev2PublishAt -> atomic switch to rev 2!
    await setResultsClockOffset(100_000);

    const cand1Rev2 = await apiJson<{
      revision: number;
      rawScore: number;
      normalisedScore: number;
      rank: number;
      keyVersion: number;
      reason: string;
    }>("/api/results/me", { token: cand1Token });
    expect(cand1Rev2.status).toBe(200);
    expect(cand1Rev2.data.revision).toBe(2);
    expect(cand1Rev2.data.rawScore).toBe(55);
    expect(cand1Rev2.data.keyVersion).toBe(2);
    expect(cand1Rev2.data.rank).toBeLessThan(cand1Rev1Before.data.rank);

    // Revision 1 remains completely IMMUTABLE!
    const cand1Rev1After = await apiJson<{
      revision: number;
      rawScore: number;
      normalisedScore: number;
      rank: number;
      keyVersion: number;
    }>("/api/results/candidates/candidate1?revision=1", { token: cand1Token });
    expect(cand1Rev1After.status).toBe(200);
    expect(cand1Rev1After.data.rawScore).toBe(cand1Rev1Before.data.rawScore);
    expect(cand1Rev1After.data.normalisedScore).toBe(cand1Rev1Before.data.normalisedScore);
    expect(cand1Rev1After.data.rank).toBe(cand1Rev1Before.data.rank);
    expect(cand1Rev1After.data.keyVersion).toBe(1);

    // Candidate history ("why it changed") returns both revisions with exact deltas!
    const history = await apiJson<{
      latestRevision: number;
      revisions: Array<{
        revision: number;
        reason: string;
        deltaRawScore: number | null;
        deltaRank: number | null;
        previousKeyVersion: number | null;
        keyVersion: number;
        changedFromPrevious: boolean;
      }>;
    }>("/api/results/candidates/candidate1/history", { token: cand1Token });
    expect(history.status).toBe(200);
    expect(history.data.latestRevision).toBe(2);
    expect(history.data.revisions.length).toBe(2);
    expect(history.data.revisions[0].revision).toBe(1);
    expect(history.data.revisions[0].deltaRawScore).toBeNull();
    expect(history.data.revisions[1]).toMatchObject({
      revision: 2,
      reason: "Revised final answer key v2 for shift S1 (3 questions dropped)",
      deltaRawScore: 15,
      previousKeyVersion: 1,
      keyVersion: 2,
      changedFromPrevious: true,
    });
    expect(history.data.revisions[1].deltaRank).toBeLessThan(0); // moved UP in rank!

    // candidate2 also sees revision 2 cleanly
    const cand2Rev2 = await apiJson<{ revision: number }>("/api/results/me", { token: cand2Token });
    expect(cand2Rev2.status).toBe(200);
    expect(cand2Rev2.data.revision).toBe(2);
  });
});
