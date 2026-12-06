// S2 · Deterministic allocation (default 20,000 applicants; `--size 900000` optional).
// Same input => same seating (digest), the DB enforces one seat per candidate and one candidate
// per seat, accessible candidates get accessible seats, and nobody is pushed to a later
// preference while an earlier preferred city still had a free seat.
import { afterAll, describe, expect, test } from "vitest";
import { SEED, SIZE, closeDb, q, runAllocation, seed } from "./admissions-helpers.ts";

const N = SIZE ?? 20_000;

describe(`S2 deterministic allocation (${N} applicants)`, () => {
  afterAll(closeDb);

  test("same digest on rerun, invariants hold, roster published", async () => {
    const centres = Math.max(12, Math.ceil(N / 400));
    const s = await seed({ applicants: N, centres, seed: SEED, paid: true, accessibleRate: 0.03, capacityFactor: 1.1 });
    expect(s.applicants).toBe(N);

    const timeout = Math.max(240_000, N * 2);
    const first = await runAllocation(false, timeout);
    expect(first.allocated + first.unallocated).toBe(first.totalCandidates);
    expect(first.allocated).toBeGreaterThan(0);

    // Re-runs (dry and committed) reproduce the same seating bit for bit.
    const dry = await runAllocation(true, timeout);
    expect(dry.digest).toBe(first.digest);
    const seatsBefore = await q<{ k: string }>(
      "select md5(string_agg(candidate_id||'|'||centre_id||'|'||shift||'|'||seat_no, ',' order by candidate_id)) k from seat_allocations where run_id = $1",
      [first.id],
    );
    const second = await runAllocation(false, timeout);
    expect(second.digest).toBe(first.digest);
    const seatsAfter = await q<{ k: string }>(
      "select md5(string_agg(candidate_id||'|'||centre_id||'|'||shift||'|'||seat_no, ',' order by candidate_id)) k from seat_allocations where run_id = $1",
      [second.id],
    );
    expect(seatsAfter[0]!.k).toBe(seatsBefore[0]!.k);

    // Only the latest committed run is live.
    const live = await q<{ run_id: string; n: number }>("select run_id, count(*)::int n from seat_allocations where is_active group by run_id");
    expect(live).toEqual([{ run_id: second.id, n: second.allocated }]);

    // Invariant: one live seat per candidate and one candidate per seat.
    const [dupCand] = await q<{ n: number }>("select count(*)::int n from (select candidate_id from seat_allocations where is_active group by candidate_id having count(*) > 1) x");
    const [dupSeat] = await q<{ n: number }>("select count(*)::int n from (select 1 from seat_allocations where is_active group by centre_id, shift, seat_no having count(*) > 1) x");
    expect(dupCand!.n).toBe(0);
    expect(dupSeat!.n).toBe(0);

    // Invariant: seats exist (within capacity) at an active centre in one of the candidate's preferred cities,
    // and pref_round names that city; only paid/waived candidates are seated.
    const [bad] = await q<{ n: number }>(`
      select count(*)::int n from seat_allocations s
      join centres c on c.id = s.centre_id
      join applications a on a.candidate_id = s.candidate_id
      where s.is_active and (
        s.seat_no < 1 or s.seat_no > c.seats_per_shift or not c.active
        or a.payment_status not in ('paid','waived')
        or c.city <> (case s.pref_round when 1 then a.pref1 when 2 then a.pref2 else a.pref3 end)
        or s.accessible <> (s.seat_no <= c.accessible_seats))`);
    expect(bad!.n).toBe(0);

    // Invariant: every candidate needing an accessible seat who was seated got one.
    const [inaccessible] = await q<{ n: number }>(`
      select count(*)::int n from seat_allocations s join applications a on a.candidate_id = s.candidate_id
      where s.is_active and a.needs_accessible and not s.accessible`);
    expect(inaccessible!.n).toBe(0);

    // Invariant (round-major preference): a regular candidate placed in round r (or not at all)
    // only if every earlier preferred city is completely full.
    const [unfair] = await q<{ n: number }>(`
      with cap as (
        select c.city, sum(c.seats_per_shift * 3)::int seats from centres c where c.active group by c.city),
      used as (
        select c.city, count(*)::int n from seat_allocations s join centres c on c.id = s.centre_id where s.is_active group by c.city),
      free as (select cap.city, cap.seats - coalesce(used.n, 0) free from cap left join used on used.city = cap.city),
      placed as (
        select a.candidate_id, a.pref1, a.pref2, coalesce(s.pref_round, 4) r from applications a
        left join seat_allocations s on s.candidate_id = a.candidate_id and s.is_active
        where not a.needs_accessible and a.payment_status in ('paid','waived'))
      select count(*)::int n from placed p
      where (p.r >= 2 and (select free from free where city = p.pref1) > 0)
         or (p.r >= 3 and (select free from free where city = p.pref2) > 0)`);
    expect(unfair!.n).toBe(0);

    // Roster published through the outbox: <=1000 rows per chunk, every seated candidate once.
    const chunks = await q<{ total: number; rows: number; chunks: number }>(
      `select max((data->>'totalChunks')::int) total, sum(jsonb_array_length(data->'rows'))::int rows, count(*)::int chunks
       from outbox where type = 'RosterChunk' and data->>'runId' = $1`,
      [second.id],
    );
    expect(chunks[0]).toEqual({ total: Math.ceil(second.allocated / 1000), rows: second.allocated, chunks: Math.ceil(second.allocated / 1000) });
    const [maxRows] = await q<{ m: number }>(
      "select max(jsonb_array_length(data->'rows'))::int m from outbox where type = 'RosterChunk' and data->>'runId' = $1",
      [second.id],
    );
    expect(maxRows!.m).toBeLessThanOrEqual(1000);
  });
});
