// S5 · Photo change during bulk admit-card generation.
// A photo change bumps the photo version and queues a priority-1 card job that jumps ahead of the
// queued bulk chunks (priority 10). The old card becomes invalid (AdmitCardInvalidated emitted),
// public verify shows invalid/valid with a masked name, and the bulk run never resurrects v1.
import { afterAll, describe, expect, test } from "vitest";
import { ADM, SEED, SIZE, call, candidate, closeDb, q, runAllocation, seed, startCards, until, waitBatch } from "./admissions-helpers.ts";

const N = SIZE ?? 4000;

async function putPhoto(applicationId: string, candidateId: string, bytes: string) {
  const res = await fetch(`${ADM}/applications/${applicationId}/photo`, {
    method: "PUT",
    headers: { authorization: `Bearer ${candidate(candidateId)}`, "content-type": "image/png" },
    body: bytes,
  });
  expect(res.status).toBe(202);
  return (await res.json()) as { photoVersion: number };
}

describe(`S5 photo priority during bulk generation (${N} candidates)`, () => {
  afterAll(closeDb);

  test("photo card jumps the queue, old card invalid, verify reflects it", async () => {
    await seed({ applicants: N, centres: Math.max(6, Math.ceil(N / 300)), seed: SEED, paid: true });
    const run = await runAllocation();
    const seated = await q<{ candidate_id: string; id: string; full_name: string }>(
      `select s.candidate_id, a.id, a.full_name from seat_allocations s join applications a on a.candidate_id = s.candidate_id
       where s.is_active order by s.candidate_id`,
    );
    expect(seated.length).toBe(run.allocated);
    const early = seated[0]!; // first chunk
    const late = seated[seated.length - 1]!; // last chunk: still queued when the photo changes

    const batch = await startCards();
    expect(batch.totalChunks).toBeGreaterThanOrEqual(4);

    // Early candidate: wait for their v1 card, then change the photo.
    const v1 = await until(
      () => q<{ card_id: string; version: number }>("select card_id, version from admit_cards where candidate_id = $1 and status = 'valid'", [early.candidate_id]),
      (rows) => rows.length === 1,
      300_000,
    );
    const oldCardId = v1[0]!.card_id;
    expect((await putPhoto(early.id, early.candidate_id, "new-photo-early")).photoVersion).toBe(2);
    // Late candidate: change the photo while their bulk chunk is still waiting.
    expect((await putPhoto(late.id, late.candidate_id, "new-photo-late")).photoVersion).toBe(2);

    const lateCard = await until(
      () => q<{ card_id: string; created_at: Date; photo_version: number }>(
        "select card_id, created_at, photo_version from admit_cards where candidate_id = $1 and status = 'valid'", [late.candidate_id]),
      (rows) => rows.length === 1 && rows[0]!.photo_version === 2,
      300_000,
    );
    const earlyNow = await until(
      () => call("GET", `${ADM}/applications/${early.id}/admit-card`, undefined, candidate(early.candidate_id)),
      (r) => r.body?.current?.photoVersion === 2,
      120_000,
    );
    const done = await waitBatch(batch.batchId, 600_000);
    expect(done.completedChunks).toBe(batch.totalChunks);
    // Priority: the late candidate's photo card (last chunk) was made while bulk cards were still
    // being generated, i.e. it jumped ahead of the queued bulk chunks.
    const [after] = await q<{ n: number }>("select count(*)::int n from admit_cards where created_at > $1", [lateCard[0]!.created_at]);
    expect(after!.n).toBeGreaterThan(0);

    // Early candidate: v1 invalid (photo-changed), v2 valid.
    expect(earlyNow.body.current.version).toBe(2);
    const hist = earlyNow.body.history as { cardId: string; version: number; status: string; reason: string | null }[];
    expect(hist.find((h) => h.cardId === oldCardId)).toMatchObject({ version: 1, status: "invalid", reason: "photo-changed" });

    // Late candidate: exactly one card ever and it carries the new photo (bulk never made a stale v1 valid).
    const lateAll = await q<{ status: string; photo_version: number }>("select status, photo_version from admit_cards where candidate_id = $1", [late.candidate_id]);
    expect(lateAll.filter((c) => c.status === "valid")).toEqual([{ status: "valid", photo_version: 2 }]);

    // Public verify: old invalid, new valid, masked name only.
    const oldV = await call("GET", `${ADM}/verify/${oldCardId}`);
    expect(oldV.body).toMatchObject({ valid: false, status: "invalid" });
    const newV = await call("GET", `${ADM}/verify/${earlyNow.body.current.cardId}`);
    expect(newV.body.valid).toBe(true);
    expect(newV.body.name).not.toBe(early.full_name);
    expect(newV.body.name).toContain("*");
    expect(Object.keys(newV.body).sort()).toEqual(["cardId", "centreId", "name", "shift", "status", "valid"]);

    // AdmitCardInvalidated went out through the outbox for the old card.
    const events = await q("select data from outbox where type = 'AdmitCardInvalidated' and data->>'cardId' = $1", [oldCardId]);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ candidateId: early.candidate_id, reason: "photo-changed" });

    // Whole population still ends with exactly one valid card each.
    const [cards] = await q<{ valid: number; candidates: number }>(
      "select count(*) filter (where status = 'valid')::int valid, count(distinct candidate_id)::int candidates from admit_cards",
    );
    expect(cards).toEqual({ valid: run.allocated, candidates: run.allocated });
  }, 900_000);
});
