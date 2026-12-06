// S3 · Cancel a centre after seats and admit cards exist.
// Everyone elsewhere keeps their exact seat and card; displaced candidates are re-seated with the
// same deterministic rules, their old cards are invalidated (AdmitCardInvalidated) and re-issued
// with priority, and a full roster for the new run is published.
import { afterAll, describe, expect, test } from "vitest";
import { ADM, SEED, SIZE, board, call, closeDb, q, runAllocation, seed, startCards, until, waitBatch, waitRun } from "./admissions-helpers.ts";

const N = SIZE ?? 3000;

describe(`S3 cancel a centre (${N} candidates)`, () => {
  afterAll(closeDb);

  test("only displaced candidates move; their cards are re-issued", async () => {
    await seed({ applicants: N, centres: 12, seed: SEED, paid: true, capacityFactor: 1.4 });
    const first = await runAllocation();
    const batch = await startCards();
    await waitBatch(batch.batchId, 600_000);

    const [target] = await q<{ centre_id: string; n: number }>(
      "select centre_id, count(*)::int n from seat_allocations where is_active group by centre_id order by n desc, centre_id limit 1",
    );
    const centreId = target!.centre_id;
    const before = new Map(
      (await q<{ candidate_id: string; centre_id: string; shift: string; seat_no: number }>(
        "select candidate_id, centre_id, shift, seat_no from seat_allocations where is_active",
      )).map((r) => [r.candidate_id, r]),
    );
    const cardsBefore = new Map(
      (await q<{ candidate_id: string; card_id: string }>("select candidate_id, card_id from admit_cards where status = 'valid'")).map((r) => [r.candidate_id, r.card_id]),
    );
    const displaced = [...before.values()].filter((s) => s.centre_id === centreId).map((s) => s.candidate_id);
    expect(displaced.length).toBe(target!.n);

    const cancel = await call("POST", `${ADM}/centres/${centreId}/cancel`, { reason: "venue flooded" }, board());
    expect(cancel.status).toBe(202);
    const run = await waitRun(cancel.body.runId);
    expect(run.kind).toBe("centre-cancel");
    expect(run.allocated + run.unallocated).toBe(first.allocated + first.unallocated);

    // Nobody sits at the cancelled centre; everybody else kept the exact same seat.
    const after = new Map(
      (await q<{ candidate_id: string; centre_id: string; shift: string; seat_no: number; accessible: boolean; pref_round: number }>(
        "select candidate_id, centre_id, shift, seat_no, accessible, pref_round from seat_allocations where is_active",
      )).map((r) => [r.candidate_id, r]),
    );
    const moved: string[] = [];
    for (const [cid, old] of before) {
      const now = after.get(cid);
      if (old.centre_id === centreId) {
        if (now) {
          expect(now.centre_id).not.toBe(centreId);
          moved.push(cid);
        }
      } else {
        expect(now && `${now.centre_id}|${now.shift}|${now.seat_no}`).toBe(`${old.centre_id}|${old.shift}|${old.seat_no}`);
      }
    }
    // Displaced candidates either moved or (only if no capacity was left) became unallocated.
    expect(moved.length).toBe(displaced.length - (run.unallocated - first.unallocated));

    // Re-seated candidates still respect preferences and accessibility.
    const [bad] = await q<{ n: number }>(`
      select count(*)::int n from seat_allocations s join centres c on c.id = s.centre_id join applications a on a.candidate_id = s.candidate_id
      where s.is_active and (not c.active
        or c.city <> (case s.pref_round when 1 then a.pref1 when 2 then a.pref2 else a.pref3 end)
        or (a.needs_accessible and not s.accessible))`);
    expect(bad!.n).toBe(0);

    // Deterministic: cancelling again (nothing left to move) reproduces the same seating digest.
    const again = await call("POST", `${ADM}/centres/${centreId}/cancel`, { reason: "venue flooded" }, board());
    const rerun = await waitRun(again.body.runId);
    expect(rerun.digest).toBe(run.digest);

    // Full roster for the reseated run went out through the outbox.
    const [roster] = await q<{ rows: number }>(
      "select sum(jsonb_array_length(data->'rows'))::int rows from outbox where type = 'RosterChunk' and data->>'runId' = $1",
      [run.id],
    );
    expect(roster!.rows).toBe(run.allocated);

    // Cards: moved candidates get a new valid card for the new seat; old ones invalid; others untouched.
    await until(
      () => q<{ n: number }>(`
        select count(*)::int n from seat_allocations s
        left join admit_cards c on c.candidate_id = s.candidate_id and c.status = 'valid'
          and c.centre_id = s.centre_id and c.shift = s.shift and c.seat_no = s.seat_no
        where s.is_active and c.card_id is null`),
      (rows) => rows[0]!.n === 0,
      300_000,
      1000,
    );
    for (const cid of moved) {
      const old = cardsBefore.get(cid)!;
      const [row] = await q<{ status: string; invalidated_reason: string }>("select status, invalidated_reason from admit_cards where card_id = $1", [old]);
      expect(row).toEqual({ status: "invalid", invalidated_reason: "centre-cancelled" });
    }
    const unchanged = [...before.keys()].filter((c) => !displaced.includes(c));
    const validNow = new Map(
      (await q<{ candidate_id: string; card_id: string }>("select candidate_id, card_id from admit_cards where status = 'valid'")).map((r) => [r.candidate_id, r.card_id]),
    );
    for (const cid of unchanged) expect(validNow.get(cid)).toBe(cardsBefore.get(cid));

    const [events] = await q<{ n: number }>(
      "select count(*)::int n from outbox where type = 'AdmitCardInvalidated' and data->>'reason' = 'centre-cancelled'",
    );
    expect(events!.n).toBe(moved.length);
  }, 900_000);
});
