import { randomUUID } from "node:crypto";

export const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
export const SEED = Number(process.env.SEED ?? "42") || 42;

/** Deterministic Mulberry32 PRNG keyed by scenario SEED. */
export function makeRng(seed: number = SEED): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function apiJson<T = any>(
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";

  const res = await fetch(`${GATEWAY_URL}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, data: data as T };
}

export async function loginAs(username: string, password = "Demo@2026"): Promise<string> {
  const { status, data } = await apiJson<{ token: string }>("/api/login", {
    method: "POST",
    body: { username, password },
  });
  if (status !== 200 || !data?.token) {
    throw new Error(`loginAs(${username}) failed with HTTP ${status}: ${JSON.stringify(data)}`);
  }
  return data.token;
}

export async function resetResults(): Promise<void> {
  const { status, data } = await apiJson("/api/results/__test/reset", { method: "POST" });
  if (status !== 200) {
    throw new Error(`resetResults failed (${status}): ${JSON.stringify(data)}`);
  }
}

export async function setResultsClockOffset(offsetMs: number): Promise<void> {
  const { status, data } = await apiJson("/api/results/__test/clock", {
    method: "POST",
    body: { offsetMs },
  });
  if (status !== 200) {
    throw new Error(`setResultsClockOffset failed (${status}): ${JSON.stringify(data)}`);
  }
}

export async function enqueueResultsEvent(event: {
  id?: string;
  type: string;
  version?: number;
  data: Record<string, unknown>;
  allowDuplicateJob?: boolean;
}): Promise<{ eventId: string }> {
  const id = event.id ?? randomUUID();
  const { status, data } = await apiJson<{ eventId: string }>("/api/results/__test/events", {
    method: "POST",
    body: {
      id,
      type: event.type,
      version: event.version ?? 1,
      data: event.data,
      allowDuplicateJob: event.allowDuplicateJob ?? false,
    },
  });
  if (status !== 202 && status !== 200) {
    throw new Error(`enqueueResultsEvent(${event.type}) failed (${status}): ${JSON.stringify(data)}`);
  }
  return { eventId: data.eventId };
}

export async function pollUntil<T>(
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
  intervalMs = 150,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`,
  );
}
