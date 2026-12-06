// Helpers for the admissions (Lane A) scenarios s01-s05. Not a test file.
import pg from "pg";
import jwt from "jsonwebtoken";

export const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:8080";
export const ADM = `${GATEWAY}/api/admissions`;
export const SIM = process.env.SIMULATORS_URL ?? "http://simulators:3000";
export const SEED = Number(process.env.SEED ?? 42);
export const SIZE = process.env.SIZE ? Number(process.env.SIZE) : undefined;
const JWT_SECRET = process.env.JWT_SECRET ?? "local-dev-jwt-secret-change-me";

export function token(sub: string, role: string): string {
  return jwt.sign({ role }, JWT_SECRET, { algorithm: "HS256", subject: sub, expiresIn: "1h" });
}
export const board = () => token("board", "board");
export const candidate = (id: string) => token(id, "candidate");

export interface Res<T = any> {
  status: number;
  body: T;
}

export async function call<T = any>(method: string, url: string, body?: unknown, auth?: string, headers: Record<string, string> = {}): Promise<Res<T>> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}),
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : body instanceof Uint8Array ? (body as unknown as BodyInit) : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    /* keep text */
  }
  return { status: res.status, body: parsed };
}

export async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 120_000, everyMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    try {
      last = await fn();
      if (ok(last)) return last;
    } catch (err) {
      if (Date.now() > deadline) throw err;
    }
    if (Date.now() > deadline) throw new Error(`timed out; last value: ${JSON.stringify(last)?.slice(0, 500)}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

let pool: pg.Pool | undefined;
/** Direct read access to the admissions DB for invariant checks. */
export function admissionsDb(): pg.Pool {
  pool ??= new pg.Pool({
    connectionString: process.env.ADMISSIONS_DATABASE_URL ?? "postgres://admissions:admissions@postgres:5432/admissions",
    max: 4,
  });
  return pool;
}
export async function q<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await admissionsDb().query(text, params)).rows as T[];
}
export async function closeDb() {
  await pool?.end();
  pool = undefined;
}

export async function seed(body: Record<string, unknown>) {
  const res = await call("POST", `${ADM}/__test/seed`, body);
  if (res.status !== 200) throw new Error(`seed failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function runAllocation(dryRun = false, timeoutMs = 240_000) {
  const start = await call("POST", `${ADM}/allocation/runs`, { dryRun }, board());
  if (start.status !== 202) throw new Error(`allocation start failed: ${start.status} ${JSON.stringify(start.body)}`);
  return waitRun(start.body.runId, timeoutMs);
}

export async function waitRun(runId: string, timeoutMs = 240_000) {
  const run = await until(
    () => call("GET", `${ADM}/allocation/runs/${runId}`, undefined, board()),
    (r) => r.status === 200 && (r.body.status === "done" || r.body.status === "failed"),
    timeoutMs,
    1000,
  );
  if (run.body.status !== "done") throw new Error(`run ${runId} failed: ${run.body.error}`);
  return run.body;
}

export async function startCards() {
  const res = await call("POST", `${ADM}/admit-cards/batches`, {}, board());
  if (res.status !== 202) throw new Error(`card batch failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { batchId: string; totalCandidates: number; totalChunks: number };
}

export async function waitBatch(batchId: string, timeoutMs = 280_000) {
  return (
    await until(
      () => call("GET", `${ADM}/admit-cards/batches/${batchId}`, undefined, board()),
      (r) => r.status === 200 && r.body.status === "done",
      timeoutMs,
      1000,
    )
  ).body;
}
