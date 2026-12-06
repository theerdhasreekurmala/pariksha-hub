import { createHmac } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { emit, log, now, redis, s3 } from "@ph/shared";
import { db } from "./db.ts";
import { admitCardBatches, admitCardChunks, admitCards, applications, centres, seatAllocations } from "./schema.ts";

const iso = () => new Date(now()).toISOString();

/** Deterministic card id, so a re-run chunk produces the same id and object key. */
export function cardIdFor(candidateId: string, version: number): string {
  const key = process.env.JWT_SECRET ?? "card-ids";
  return "AC" + createHmac("sha256", key).update(`${candidateId}:${version}`).digest("hex").slice(0, 16).toUpperCase();
}

export const cardObjectKey = (candidateId: string, version: number) => `${candidateId}/v${version}.pdf`;

export function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0] + "*".repeat(Math.max(0, w.length - 1)))
    .join(" ");
}

interface CardData {
  cardId: string;
  version: number;
  candidateId: string;
  fullName: string;
  dob: string;
  photoVersion: number;
  centreName: string;
  city: string;
  centreId: string;
  shift: string;
  seatNo: number;
  accessible: boolean;
}

async function renderPdf(c: CardData): Promise<Buffer> {
  const qr = await QRCode.toBuffer(`/api/admissions/verify/${c.cardId}`, { type: "png", width: 140, margin: 1 });
  const doc = new PDFDocument({ size: "A5", margin: 36, compress: true, info: { Title: `Admit card ${c.cardId}` } });
  const parts: Buffer[] = [];
  doc.on("data", (b: Buffer) => parts.push(b));
  const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));
  doc.fontSize(16).text("ParikshaHub — Admit Card", { align: "center" });
  doc.moveDown(0.5).fontSize(10).text(`Card ${c.cardId}  ·  version ${c.version}`, { align: "center" });
  doc.moveDown(1).fontSize(12);
  doc.text(`Candidate: ${c.fullName} (${c.candidateId})`);
  doc.text(`Date of birth: ${c.dob}`);
  doc.text(`Centre: ${c.centreName}, ${c.city} (${c.centreId})`);
  doc.text(`Shift: ${c.shift}    Seat: ${c.seatNo}${c.accessible ? " (accessible)" : ""}`);
  doc.text(`Photo version: ${c.photoVersion}`);
  doc.image(qr, { fit: [110, 110] });
  doc.fontSize(8).text("Scan to verify. Only the latest version of this card is valid.");
  doc.end();
  await done;
  return Buffer.concat(parts);
}

const stateColumns = {
  candidateId: applications.candidateId,
  fullName: applications.fullName,
  dob: applications.dob,
  photoVersion: applications.photoVersion,
  seatId: seatAllocations.id,
  centreId: seatAllocations.centreId,
  shift: seatAllocations.shift,
  seatNo: seatAllocations.seatNo,
  accessible: seatAllocations.accessible,
  centreName: centres.name,
  city: centres.city,
};

function stateQuery() {
  return db
    .select(stateColumns)
    .from(applications)
    .innerJoin(seatAllocations, and(eq(seatAllocations.candidateId, applications.candidateId), eq(seatAllocations.isActive, true)))
    .innerJoin(centres, eq(centres.id, seatAllocations.centreId));
}
type State = Awaited<ReturnType<typeof stateQuery>>[number];
type Card = typeof admitCards.$inferSelect;

async function currentState(candidateId: string): Promise<State | undefined> {
  const [row] = await stateQuery().where(eq(applications.candidateId, candidateId));
  return row;
}

const matches = (c: Card | undefined, st: State) =>
  !!c && c.status === "valid" && c.photoVersion === st.photoVersion && c.centreId === st.centreId && c.shift === st.shift && c.seatNo === st.seatNo;

export type EnsureResult = "generated" | "unchanged" | "no-seat";

/**
 * Make sure the candidate has exactly one valid card matching their current photo and seat.
 * Idempotent: re-running after a crash finds the card (or regenerates the same id/key).
 * Older valid cards are invalidated in the same transaction and AdmitCardInvalidated is emitted.
 */
export async function ensureCard(
  candidateId: string,
  reason = "superseded",
  preloaded?: { state: State | undefined; cards: Card[] },
): Promise<EnsureResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const st = attempt === 0 && preloaded ? preloaded.state : await currentState(candidateId);
    if (!st) {
      // No live seat any more (e.g. centre cancelled and no capacity left): no card may stay valid.
      await db.transaction(async (tx) => {
        const gone = await tx
          .update(admitCards)
          .set({ status: "invalid", invalidatedReason: reason, invalidatedAt: iso() })
          .where(and(eq(admitCards.candidateId, candidateId), eq(admitCards.status, "valid")))
          .returning({ cardId: admitCards.cardId });
        for (const old of gone) await emit(tx, "AdmitCardInvalidated", 1, { candidateId, cardId: old.cardId, reason });
      });
      return "no-seat";
    }
    const cards =
      attempt === 0 && preloaded
        ? preloaded.cards
        : await db.select().from(admitCards).where(eq(admitCards.candidateId, candidateId)).orderBy(desc(admitCards.version));
    if (matches(cards.find((c) => c.status === "valid"), st)) return "unchanged";

    // An earlier attempt may have written the object but not the row: reuse the next version id.
    const version = (cards[0]?.version ?? 0) + 1;
    const cardId = cardIdFor(candidateId, version);
    const pdf = await renderPdf({ cardId, version, ...st });
    await s3.put("admit-cards", cardObjectKey(candidateId, version), pdf, "application/pdf");

    const outcome = await db.transaction(async (tx) => {
      // Serialise with photo changes / reseating for this candidate.
      const [app] = await tx
        .select({ photoVersion: applications.photoVersion })
        .from(applications)
        .where(eq(applications.candidateId, candidateId))
        .for("update");
      const [seat] = await tx
        .select()
        .from(seatAllocations)
        .where(and(eq(seatAllocations.candidateId, candidateId), eq(seatAllocations.isActive, true)));
      const [latest] = await tx
        .select({ version: admitCards.version })
        .from(admitCards)
        .where(eq(admitCards.candidateId, candidateId))
        .orderBy(desc(admitCards.version))
        .limit(1);
      const stale =
        !app || !seat || app.photoVersion !== st.photoVersion || seat.centreId !== st.centreId ||
        seat.shift !== st.shift || seat.seatNo !== st.seatNo || (latest?.version ?? 0) !== version - 1;
      if (stale) return "retry" as const;

      const at = iso();
      const invalidated = await tx
        .update(admitCards)
        .set({ status: "invalid", invalidatedReason: reason, invalidatedAt: at })
        .where(and(eq(admitCards.candidateId, candidateId), eq(admitCards.status, "valid")))
        .returning({ cardId: admitCards.cardId });
      await tx.insert(admitCards).values({
        cardId,
        candidateId,
        version,
        status: "valid",
        objectKey: `admit-cards/${cardObjectKey(candidateId, version)}`,
        seatId: seat.id,
        centreId: seat.centreId,
        shift: seat.shift,
        seatNo: seat.seatNo,
        photoVersion: app.photoVersion,
        createdAt: at,
      });
      for (const old of invalidated) {
        await emit(tx, "AdmitCardInvalidated", 1, { candidateId, cardId: old.cardId, reason });
      }
      return "ok" as const;
    });
    if (outcome === "ok") return "generated";
  }
  throw new Error(`card for ${candidateId} kept changing underneath; will retry`);
}

/** TEST_MODE kill switch: after N generated cards the worker process dies mid-chunk. */
async function maybeCrash() {
  if (process.env.TEST_MODE !== "1") return;
  const r = redis();
  const armed = await r.get("test:cards:crashAfter");
  if (!armed) return;
  const n = await r.incr("test:cards:sinceArm");
  if (n >= Number(armed)) {
    // Several cards run in parallel: only the one that disarms the switch records the crash.
    if ((await r.del("test:cards:crashAfter")) === 1) await r.incr("test:cards:crashes");
    log.error({ afterCards: n }, "TEST: simulated worker kill in the middle of a card chunk");
    process.exit(137);
  }
}

export interface ChunkJob {
  batchId: string;
  chunkNo: number;
  candidateIds: string[];
}

const CHUNK_PARALLELISM = 6;

export async function processChunk(job: ChunkJob) {
  // Two queries for the whole chunk instead of two per candidate.
  const states = new Map((await stateQuery().where(inArray(applications.candidateId, job.candidateIds))).map((r) => [r.candidateId, r]));
  const cardsBy = new Map<string, Card[]>();
  const existing = await db
    .select()
    .from(admitCards)
    .where(inArray(admitCards.candidateId, job.candidateIds))
    .orderBy(desc(admitCards.version));
  for (const c of existing) cardsBy.set(c.candidateId, [...(cardsBy.get(c.candidateId) ?? []), c]);

  let generated = 0;
  let next = 0;
  const lane = async () => {
    while (next < job.candidateIds.length) {
      const candidateId = job.candidateIds[next++]!;
      const res = await ensureCard(candidateId, "superseded", { state: states.get(candidateId), cards: cardsBy.get(candidateId) ?? [] });
      if (res === "generated") {
        generated++;
        await maybeCrash();
      }
    }
  };
  await Promise.all(Array.from({ length: CHUNK_PARALLELISM }, lane));
  await db.transaction(async (tx) => {
    // Lock the batch row first so concurrent last chunks serialise and one of them sees the full count.
    await tx.select({ id: admitCardBatches.id }).from(admitCardBatches).where(eq(admitCardBatches.id, job.batchId)).for("update");
    await tx
      .insert(admitCardChunks)
      .values({ batchId: job.batchId, chunkNo: job.chunkNo, generated, completedAt: iso() })
      .onConflictDoNothing();
    const [{ done }] = (await tx
      .select({ done: sql<number>`count(*)::int` })
      .from(admitCardChunks)
      .where(eq(admitCardChunks.batchId, job.batchId))) as [{ done: number }];
    const [batch] = await tx.select().from(admitCardBatches).where(eq(admitCardBatches.id, job.batchId));
    if (batch && batch.status !== "done" && done >= batch.totalChunks) {
      await tx.update(admitCardBatches).set({ status: "done", completedAt: iso() }).where(eq(admitCardBatches.id, job.batchId));
    }
  });
  return { generated };
}
