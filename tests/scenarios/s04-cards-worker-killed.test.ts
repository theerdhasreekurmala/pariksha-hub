// S4 · Admit cards: the card worker is killed halfway through a batch.
// One job per 500 candidates; each card is idempotent (unique (candidate_id, version), deterministic
// card id and object key), so after the crash the stalled chunks simply rerun: every seated
// candidate ends with exactly one valid v1 card and its PDF exists in object storage.
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { afterAll, describe, expect, test } from "vitest";
import { ADM, SEED, SIZE, board, call, candidate, closeDb, q, runAllocation, seed, startCards, until, waitBatch } from "./admissions-helpers.ts";

const N = SIZE ?? 2000;

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT ?? "http://seaweedfs:8333",
  region: "us-east-1",
  forcePathStyle: true,
  requestChecksumCalculation: "WHEN_REQUIRED",
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY ?? "", secretAccessKey: process.env.S3_SECRET_KEY ?? "" },
});

describe(`S4 worker killed halfway through admit cards (${N} candidates)`, () => {
  afterAll(closeDb);

  test("recovers to exactly one valid card + PDF per seated candidate", async () => {
    await seed({ applicants: N, centres: Math.max(6, Math.ceil(N / 300)), seed: SEED, paid: true });
    const run = await runAllocation();
    expect(run.allocated).toBeGreaterThan(0);

    // Arm the kill switch: the worker process exits after ~40% of the cards.
    const killAt = Math.max(1, Math.floor(run.allocated * 0.4));
    const armed = await call("POST", `${ADM}/__test/cards/crash`, { afterCards: killAt });
    expect(armed.status).toBe(200);

    const batch = await startCards();
    expect(batch.totalCandidates).toBe(run.allocated);
    expect(batch.totalChunks).toBe(Math.ceil(run.allocated / 500));

    // The worker really died mid-batch...
    const crash = await until(() => call("GET", `${ADM}/__test/cards/crash`), (r) => r.body?.crashes === 1, 240_000, 1000);
    expect(crash.body.armed).toBe(false);
    const mid = await call("GET", `${ADM}/admit-cards/batches/${batch.batchId}`, undefined, board());
    expect(mid.body.status).toBe("running");
    expect(mid.body.validCards).toBeLessThan(run.allocated);

    // ...and the batch still completes once the restarted worker picks the stalled chunks up.
    const done = await waitBatch(batch.batchId, 420_000);
    expect(done.completedChunks).toBe(batch.totalChunks);

    const [cards] = await q<{ total: number; valid: number; candidates: number; maxv: number }>(
      "select count(*)::int total, count(*) filter (where status = 'valid')::int valid, count(distinct candidate_id)::int candidates, max(version)::int maxv from admit_cards",
    );
    expect(cards).toEqual({ total: run.allocated, valid: run.allocated, candidates: run.allocated, maxv: 1 });

    // Every seated candidate has a card matching their live seat.
    const [missing] = await q<{ n: number }>(`
      select count(*)::int n from seat_allocations s
      left join admit_cards c on c.candidate_id = s.candidate_id and c.status = 'valid'
        and c.centre_id = s.centre_id and c.shift = s.shift and c.seat_no = s.seat_no
      where s.is_active and c.card_id is null`);
    expect(missing!.n).toBe(0);

    // Every card's PDF object exists (checked for all cards, 16 at a time).
    const rows = await q<{ object_key: string }>("select object_key from admit_cards");
    const absent: string[] = [];
    for (let i = 0; i < rows.length; i += 16) {
      await Promise.all(
        rows.slice(i, i + 16).map(async ({ object_key }) => {
          const key = object_key.replace(/^admit-cards\//, "");
          try {
            const head = await s3.send(new HeadObjectCommand({ Bucket: "admit-cards", Key: key }));
            if (!head.ContentLength) absent.push(object_key);
          } catch {
            absent.push(object_key);
          }
        }),
      );
    }
    expect(absent).toEqual([]);

    // A candidate can download their own PDF; another candidate gets 404.
    const [one] = await q<{ id: string; candidate_id: string }>(
      "select a.id, a.candidate_id from applications a join admit_cards c on c.candidate_id = a.candidate_id order by a.candidate_id limit 1",
    );
    const own = await fetch(`${ADM}/applications/${one!.id}/admit-card.pdf`, {
      headers: { authorization: `Bearer ${candidate(one!.candidate_id)}` },
    });
    expect(own.status).toBe(200);
    expect(Buffer.from(await own.arrayBuffer()).subarray(0, 4).toString()).toBe("%PDF");
    const other = await call("GET", `${ADM}/applications/${one!.id}/admit-card`, undefined, candidate("someone-else"));
    expect(other.status).toBe(404);
  }, 900_000);
});
