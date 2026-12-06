import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { HttpError, PRIORITY, emit, jobId, log, makeQueue, now } from "@ph/shared";
import { allocate, seatingDigest, type ApplicantIn, type CentreIn, type SeatOut } from "./allocation.ts";
import { CARD_CHUNK_SIZE, QUEUE_ALLOCATION, QUEUE_CARDS, ROSTER_CHUNK_SIZE, chunk, db } from "./db.ts";
import { admitCardBatches, allocationRuns, applications, centres, seatAllocations } from "./schema.ts";

const iso = () => new Date(now()).toISOString();
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface AllocationJob {
  runId: string;
}

async function loadEligible(): Promise<(ApplicantIn & { dob: string })[]> {
  const rows = await db
    .select({
      candidateId: applications.candidateId,
      pref1: applications.pref1,
      pref2: applications.pref2,
      pref3: applications.pref3,
      needsAccessible: applications.needsAccessible,
      appliedAt: applications.appliedAt,
      dob: applications.dob,
    })
    .from(applications)
    .where(and(eq(applications.status, "submitted"), inArray(applications.paymentStatus, ["paid", "waived"])));
  return rows.map((r) => ({
    candidateId: r.candidateId,
    prefs: [r.pref1, r.pref2, r.pref3],
    needsAccessible: r.needsAccessible,
    appliedAt: r.appliedAt,
    dob: r.dob,
  }));
}

async function loadCentres(): Promise<CentreIn[]> {
  return db
    .select({ id: centres.id, city: centres.city, seatsPerShift: centres.seatsPerShift, accessibleSeats: centres.accessibleSeats })
    .from(centres)
    .where(eq(centres.active, true))
    .orderBy(asc(centres.id));
}

/** Replace the live seating with `seats` under `runId` and publish the full roster through the outbox. */
async function commitSeating(tx: Tx, runId: string, seats: SeatOut[], dobs: Map<string, string>) {
  const at = iso();
  await tx.update(seatAllocations).set({ isActive: false }).where(eq(seatAllocations.isActive, true));
  for (const part of chunk(seats, 3000)) {
    await tx.insert(seatAllocations).values(part.map((s) => ({ ...s, runId, isActive: true, createdAt: at })));
  }
  const sorted = [...seats].sort((a, b) => (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0));
  const parts = chunk(sorted, ROSTER_CHUNK_SIZE);
  for (let i = 0; i < parts.length; i++) {
    await emit(tx, "RosterChunk", 1, {
      runId,
      chunkNo: i,
      totalChunks: parts.length,
      rows: parts[i]!.map((s) => ({
        candidateId: s.candidateId,
        shift: s.shift,
        centreId: s.centreId,
        seatNo: s.seatNo,
        dob: dobs.get(s.candidateId) ?? "",
      })),
    });
  }
  return parts.length;
}

export async function startAllocationRun(opts: { dryRun?: boolean; kind?: string; parentRunId?: string | null } = {}) {
  const runId = `run-${new Date(now()).toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
  await db.insert(allocationRuns).values({
    id: runId,
    kind: opts.kind ?? "full",
    parentRunId: opts.parentRunId ?? null,
    dryRun: opts.dryRun ?? false,
    status: "queued",
    createdAt: iso(),
  });
  await makeQueue(QUEUE_ALLOCATION).add("allocate", { runId }, { jobId: jobId("alloc", runId), priority: PRIORITY.urgent });
  return runId;
}

/** Worker: compute (and unless dry-run, commit) one allocation run. Safe to re-run. */
export async function runAllocation({ runId }: AllocationJob) {
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, runId));
  if (!run) throw new Error(`unknown run ${runId}`);
  if (run.status === "done") return { runId, skipped: true };
  await db.update(allocationRuns).set({ status: "running" }).where(eq(allocationRuns.id, runId));
  const t0 = Date.now();

  const applicants = await loadEligible();
  const dobs = new Map(applicants.map((a) => [a.candidateId, a.dob]));
  let seats: SeatOut[];
  let unallocated: string[];

  if (run.kind === "centre-cancel") {
    ({ seats, unallocated } = await reallocateAfterCancel(applicants));
  } else {
    ({ seats, unallocated } = allocate(await loadCentres(), applicants));
  }
  const digest = seatingDigest(seats, unallocated);

  await db.transaction(async (tx) => {
    const rosterChunks = run.dryRun ? 0 : await commitSeating(tx, runId, seats, dobs);
    await tx
      .update(allocationRuns)
      .set({
        status: "done",
        totalCandidates: applicants.length,
        allocated: seats.length,
        unallocated: unallocated.length,
        digest,
        rosterChunks,
        completedAt: iso(),
      })
      .where(eq(allocationRuns.id, runId));
  });
  log.info({ runId, allocated: seats.length, unallocated: unallocated.length, digest, ms: Date.now() - t0 }, "allocation run done");

  if (run.kind === "centre-cancel" && !run.dryRun) await reissueMovedCards(runId);
  return { runId, digest };
}

/**
 * Centre cancellation: everyone not at a cancelled centre keeps their exact seat; displaced
 * candidates are re-placed with the same deterministic rules into the remaining free seats.
 */
async function reallocateAfterCancel(applicants: (ApplicantIn & { dob: string })[]) {
  const active = await db.select().from(seatAllocations).where(eq(seatAllocations.isActive, true));
  const activeCentres = await loadCentres();
  const open = new Set(activeCentres.map((c) => c.id));
  const kept = active.filter((s) => open.has(s.centreId));
  const occupied = new Set(kept.map((s) => `${s.centreId}|${s.shift}|${s.seatNo}`));
  const keptIds = new Set(kept.map((s) => s.candidateId));
  const displaced = applicants.filter((a) => !keptIds.has(a.candidateId));
  const placed = allocate(activeCentres, displaced, occupied);
  const seats: SeatOut[] = [
    ...kept.map((s) => ({
      candidateId: s.candidateId,
      centreId: s.centreId,
      shift: s.shift,
      seatNo: s.seatNo,
      accessible: s.accessible,
      prefRound: s.prefRound,
    })),
    ...placed.seats,
  ];
  return { seats, unallocated: placed.unallocated };
}

/** After reseating, queue urgent card re-issue for candidates whose seat changed. */
async function reissueMovedCards(runId: string) {
  const moved = await db.execute<{ candidate_id: string }>(sql`
    select c.candidate_id from admit_cards c
    left join seat_allocations s on s.candidate_id = c.candidate_id and s.is_active
    where c.status = 'valid'
      and (s.id is null or s.centre_id <> c.centre_id or s.shift <> c.shift or s.seat_no <> c.seat_no)`);
  const q = makeQueue(QUEUE_CARDS);
  for (const row of moved.rows) {
    await q.add("reissue", { candidateId: row.candidate_id, reason: "centre-cancelled" }, {
      jobId: jobId("reissue", runId, row.candidate_id),
      priority: PRIORITY.urgent,
    });
  }
  log.info({ runId, moved: moved.rows.length }, "queued card re-issue for moved candidates");
}

export async function cancelCentre(centreId: string, reason: string) {
  const [centre] = await db.select().from(centres).where(eq(centres.id, centreId));
  if (!centre) throw new HttpError(404, "NOT_FOUND", "centre not found");
  if (centre.active) {
    await db.update(centres).set({ active: false, cancelledReason: reason }).where(eq(centres.id, centreId));
  }
  const [parent] = await db
    .select({ id: allocationRuns.id })
    .from(allocationRuns)
    .where(and(eq(allocationRuns.status, "done"), eq(allocationRuns.dryRun, false)))
    .orderBy(sql`${allocationRuns.completedAt} desc`)
    .limit(1);
  const runId = await startAllocationRun({ kind: "centre-cancel", parentRunId: parent?.id ?? null });
  return { centreId, runId };
}

/** One bulk job per 500 candidates of the live seating (priority bulk). */
export async function startCardBatch() {
  const seated = await db
    .select({ candidateId: seatAllocations.candidateId })
    .from(seatAllocations)
    .where(eq(seatAllocations.isActive, true))
    .orderBy(asc(seatAllocations.candidateId));
  if (seated.length === 0) throw new HttpError(409, "NO_SEATING", "run an allocation first");
  const batchId = `cards-${randomUUID().slice(0, 8)}`;
  const parts = chunk(seated.map((s) => s.candidateId), CARD_CHUNK_SIZE);
  await db.insert(admitCardBatches).values({
    id: batchId,
    totalCandidates: seated.length,
    totalChunks: parts.length,
    status: "running",
    createdAt: iso(),
  });
  const q = makeQueue(QUEUE_CARDS);
  await q.addBulk(
    parts.map((candidateIds, chunkNo) => ({
      name: "chunk",
      data: { batchId, chunkNo, candidateIds },
      opts: { jobId: jobId("cards", batchId, chunkNo), priority: PRIORITY.bulk },
    })),
  );
  return { batchId, totalCandidates: seated.length, totalChunks: parts.length };
}
