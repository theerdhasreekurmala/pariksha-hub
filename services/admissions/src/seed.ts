import { sql } from "drizzle-orm";
import { log, makeQueue, now, redis } from "@ph/shared";
import { z } from "zod";
import { QUEUE_ALLOCATION, QUEUE_CARDS, chunk, db, rng } from "./db.ts";
import { applications, centres } from "./schema.ts";

export const seedInput = z.object({
  applicants: z.number().int().min(1).max(1_000_000).default(100),
  centres: z.number().int().min(1).max(5000).default(10),
  seed: z.number().int().default(42),
  /** Seed applicants as already paid (true) or unpaid (false). Waived applicants are always "waived". */
  paid: z.boolean().default(true),
  waiverRate: z.number().min(0).max(1).default(0.1),
  accessibleRate: z.number().min(0).max(1).default(0.03),
  /** total seats (per all shifts) / applicants */
  capacityFactor: z.number().min(0.1).max(10).default(1.15),
  /** Optional tag baked into application ids (app-<tag>-<candidateId>) so payment order ids
   *  (fee-<applicationId>) are new for an external gateway that remembers old orders. */
  tag: z.string().regex(/^[a-z0-9]{0,16}$/).default(""),
});
export type SeedInput = z.infer<typeof seedInput>;

export const FEE_PAISE = 50_000;
export const TEST_KEYS = ["test:cards:crashAfter", "test:cards:sinceArm", "test:cards:crashes"];

const FIRST = ["Aarav", "Diya", "Ishaan", "Kavya", "Rohan", "Meera", "Arjun", "Sana", "Vikram", "Anaya", "Kabir", "Tara"];
const LAST = ["Sharma", "Iyer", "Reddy", "Khan", "Das", "Patel", "Nair", "Singh", "Gupta", "Rao", "Bose", "Joshi"];

/**
 * Wipe the admissions domain and create a deterministic population (TEST_MODE only).
 * Candidate ids are candidate1..N, so the gateway demo logins candidate1..5 are real applicants.
 */
export async function seed(input: SeedInput) {
  const r = rng(input.seed);
  const t0 = Date.now();

  // Stop stale jobs from an earlier scenario touching the new population.
  for (const q of [QUEUE_ALLOCATION, QUEUE_CARDS]) {
    await makeQueue(q).obliterate({ force: true }).catch((err) => log.warn({ err, q }, "obliterate failed"));
  }
  await redis().del(...TEST_KEYS);

  const cityCount = Math.max(3, Math.ceil(input.centres / 3));
  const cities = Array.from({ length: cityCount }, (_, i) => `CITY-${String(i + 1).padStart(2, "0")}`);
  const totalSeats = Math.ceil(input.applicants * input.capacityFactor);
  const seatsPerShift = Math.max(2, Math.ceil(totalSeats / (input.centres * 3)));
  const accessibleSeats = Math.max(1, Math.ceil(seatsPerShift * Math.max(input.accessibleRate * 2, 0.02)));
  const createdAt = new Date(now()).toISOString();

  const centreRows = Array.from({ length: input.centres }, (_, i) => ({
    id: `C${String(i + 1).padStart(4, "0")}`,
    name: `Centre ${i + 1}`,
    city: cities[i % cityCount]!,
    seatsPerShift,
    accessibleSeats: Math.min(accessibleSeats, seatsPerShift),
    active: true,
    createdAt,
  }));
  // Cities that actually have centres (all of them when centres >= 3).
  const usable = [...new Set(centreRows.map((c) => c.city))];

  const base = Date.parse("2026-11-01T00:00:00.000Z");
  const appRows: (typeof applications.$inferInsert & { candidateId: string; feeWaived: boolean; needsAccessible: boolean })[] = [];
  for (let i = 1; i <= input.applicants; i++) {
    // Skew first preferences toward the first city so later rounds matter.
    const first = r() < 0.35 ? usable[0]! : usable[Math.floor(r() * usable.length)]!;
    const rest = usable.filter((c) => c !== first);
    const second = rest.length ? rest[Math.floor(r() * rest.length)]! : first;
    const rest2 = rest.filter((c) => c !== second);
    const third = rest2.length ? rest2[Math.floor(r() * rest2.length)]! : second;
    const waived = r() < input.waiverRate;
    const needsAccessible = r() < input.accessibleRate;
    const year = 2003 + Math.floor(r() * 5);
    const month = 1 + Math.floor(r() * 12);
    const day = 1 + Math.floor(r() * 28);
    const candidateId = `candidate${i}`;
    appRows.push({
      id: input.tag ? `app-${input.tag}-${candidateId}` : `app-${candidateId}`,
      candidateId,
      fullName: `${FIRST[Math.floor(r() * FIRST.length)]} ${LAST[Math.floor(r() * LAST.length)]}`,
      dob: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      category: waived ? "SC" : "GEN",
      feeWaived: waived,
      feeAmount: waived ? 0 : FEE_PAISE,
      pref1: first,
      pref2: second,
      pref3: third,
      needsAccessible,
      photoVersion: 1,
      status: "submitted",
      paymentStatus: waived ? "waived" : input.paid ? "paid" : "unpaid",
      // ~37 s apart with jitter; a few exact ties on purpose (broken by candidateId).
      appliedAt: new Date(base + i * 37_000 + (i % 50 === 0 ? -37_000 : Math.floor(r() * 30_000))).toISOString(),
      createdAt,
      updatedAt: createdAt,
    });
  }

  await db.transaction(async (tx) => {
    await tx.execute(sql`truncate centres, applications, payment_orders, payment_ledger, allocation_runs,
      seat_allocations, admit_card_batches, admit_card_chunks, admit_cards`);
    for (const part of chunk(centreRows, 1000)) await tx.insert(centres).values(part);
    for (const part of chunk(appRows, 2000)) await tx.insert(applications).values(part);
  });

  const summary = {
    applicants: appRows.length,
    centres: centreRows.length,
    cities: usable.length,
    seatsPerShift,
    accessibleSeatsPerShift: Math.min(accessibleSeats, seatsPerShift),
    totalSeats: seatsPerShift * 3 * centreRows.length,
    waived: appRows.filter((a) => a.feeWaived).map((a) => ({ candidateId: a.candidateId, applicationId: a.id })).slice(0, 20),
    feePaying: appRows.filter((a) => !a.feeWaived).map((a) => ({ candidateId: a.candidateId, applicationId: a.id })).slice(0, 20),
    needsAccessible: appRows.filter((a) => a.needsAccessible).length,
    ms: Date.now() - t0,
  };
  log.info(summary, "seeded admissions");
  return summary;
}
