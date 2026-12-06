import { createHash } from "node:crypto";
import { SHIFTS } from "./db.ts";

/**
 * Deterministic seat allocation (no randomness).
 *  - Candidates needing accessible seats are placed first, into accessible seats only.
 *  - Then everyone else. Within each group: preference round 1, 2, 3 (round-major: every
 *    candidate's first choice before anyone's second), and within a round by application
 *    time then candidateId.
 *  - Inside a city the slot (centre, shift) with the most free seats of the needed kind wins;
 *    ties by centre id then shift. Seats are numbered 1..seatsPerShift; 1..accessibleSeats are
 *    accessible. Regular candidates use regular seats first, then spare accessible seats.
 */

export interface CentreIn {
  id: string;
  city: string;
  seatsPerShift: number;
  accessibleSeats: number;
}

export interface ApplicantIn {
  candidateId: string;
  prefs: [string, string, string];
  needsAccessible: boolean;
  appliedAt: string; // ISO; compared as time
}

export interface SeatOut {
  candidateId: string;
  centreId: string;
  shift: string;
  seatNo: number;
  accessible: boolean;
  prefRound: number;
}

/** Free seats of one kind, ascending; `next` points at the lowest still free (O(1) take). */
class FreeList {
  seats: number[] = [];
  next = 0;
  get size() {
    return this.seats.length - this.next;
  }
  take(): number {
    return this.seats[this.next++]!;
  }
}

interface Slot {
  centreId: string;
  shift: string;
  accessibleFree: FreeList;
  regularFree: FreeList;
}

export function buildSlots(centres: CentreIn[], occupied: Set<string> = new Set()) {
  const byCity = new Map<string, Slot[]>();
  const sorted = [...centres].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const c of sorted) {
    for (const shift of SHIFTS) {
      const slot: Slot = { centreId: c.id, shift, accessibleFree: new FreeList(), regularFree: new FreeList() };
      for (let seat = 1; seat <= c.seatsPerShift; seat++) {
        if (occupied.has(`${c.id}|${shift}|${seat}`)) continue;
        (seat <= c.accessibleSeats ? slot.accessibleFree : slot.regularFree).seats.push(seat);
      }
      const list = byCity.get(c.city) ?? [];
      list.push(slot);
      byCity.set(c.city, list);
    }
  }
  return byCity;
}

function best(slots: Slot[] | undefined, pick: (s: Slot) => number): Slot | undefined {
  if (!slots) return undefined;
  let chosen: Slot | undefined;
  let max = 0;
  for (const s of slots) {
    // slots are in (centre id, shift) order and strict > keeps the first on ties.
    const n = pick(s);
    if (n > max) {
      chosen = s;
      max = n;
    }
  }
  return max > 0 ? chosen : undefined;
}

function order(a: ApplicantIn, b: ApplicantIn): number {
  const ta = Date.parse(a.appliedAt);
  const tb = Date.parse(b.appliedAt);
  if (ta !== tb) return ta - tb;
  return a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0;
}

export function allocate(
  centres: CentreIn[],
  applicants: ApplicantIn[],
  occupied: Set<string> = new Set(),
): { seats: SeatOut[]; unallocated: string[] } {
  const byCity = buildSlots(centres, occupied);
  const seats: SeatOut[] = [];
  const placed = new Set<string>();

  const groups = [
    applicants.filter((a) => a.needsAccessible).sort(order),
    applicants.filter((a) => !a.needsAccessible).sort(order),
  ];

  for (const group of groups) {
    for (let round = 0; round < 3; round++) {
      for (const a of group) {
        if (placed.has(a.candidateId)) continue;
        const slots = byCity.get(a.prefs[round]);
        let slot: Slot | undefined;
        let accessible = false;
        if (a.needsAccessible) {
          slot = best(slots, (s) => s.accessibleFree.size);
          accessible = true;
        } else {
          slot = best(slots, (s) => s.regularFree.size);
          if (!slot) {
            slot = best(slots, (s) => s.accessibleFree.size);
            accessible = !!slot;
          }
        }
        if (!slot) continue;
        const seatNo = (accessible ? slot.accessibleFree : slot.regularFree).take();
        seats.push({
          candidateId: a.candidateId,
          centreId: slot.centreId,
          shift: slot.shift,
          seatNo,
          accessible,
          prefRound: round + 1,
        });
        placed.add(a.candidateId);
      }
    }
  }
  const unallocated = applicants.filter((a) => !placed.has(a.candidateId)).map((a) => a.candidateId).sort();
  return { seats, unallocated };
}

/** SHA-256 over the seating sorted by candidateId (plus unallocated ids), so reruns can be compared. */
export function seatingDigest(seats: Pick<SeatOut, "candidateId" | "centreId" | "shift" | "seatNo">[], unallocated: string[] = []): string {
  const h = createHash("sha256");
  const rows = [...seats].sort((a, b) => (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0));
  for (const s of rows) h.update(`${s.candidateId}|${s.centreId}|${s.shift}|${s.seatNo}\n`);
  for (const id of [...unallocated].sort()) h.update(`${id}|-\n`);
  return h.digest("hex");
}
