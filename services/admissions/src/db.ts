import { createDb } from "@ph/shared";
import * as schema from "./schema.ts";

export const db = createDb(process.env.DATABASE_URL, schema);
export type AdmissionsDb = typeof db;

export const SHIFTS = ["S1", "S2", "S3"] as const;
export type Shift = (typeof SHIFTS)[number];

export const QUEUE_ALLOCATION = "admissions.allocation";
export const QUEUE_CARDS = "admissions.cards";
export const CARD_CHUNK_SIZE = 500;
export const ROSTER_CHUNK_SIZE = 1000;

/** Deterministic PRNG (mulberry32) so seeds reproduce exactly. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
