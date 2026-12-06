import { redis } from "./queues.ts";
import { log } from "./log.ts";

export const CLOCK_KEY = "clock:offsetMs";

let offsetMs = 0;
let lastRefresh = 0;
let refreshing = false;
let timer: NodeJS.Timeout | undefined;

async function refresh(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    const raw = await redis().get(CLOCK_KEY);
    offsetMs = raw ? Number(raw) || 0 : 0;
    lastRefresh = Date.now();
  } catch (err) {
    log.warn({ err }, "clock offset refresh failed");
  } finally {
    refreshing = false;
  }
}

function ensureTimer(): void {
  if (timer) return;
  void refresh();
  timer = setInterval(() => void refresh(), 1000);
  timer.unref();
}

/**
 * Domain time in ms. Always use this instead of Date.now(): tests shift it via
 * Redis key `clock:offsetMs` (cached at most 1 s).
 */
export function now(): number {
  ensureTimer();
  return Date.now() + offsetMs;
}

/** Refresh the cached offset immediately (used after a test changes the clock). */
export async function syncClock(): Promise<number> {
  ensureTimer();
  await refresh();
  return offsetMs;
}

export async function setClockOffset(ms: number): Promise<void> {
  await redis().set(CLOCK_KEY, String(Math.trunc(ms)));
  await refresh();
}

/** @internal for health/debug output */
export function clockState() {
  return { offsetMs, lastRefresh };
}
