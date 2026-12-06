/**
 * Result-lookup load test: GET /api/results/me as candidate1..5 through the gateway.
 *
 *   npm run load                         # 1, 8, 32, 64 clients x 20 s against http://localhost:8080
 *   npm run load -- --levels 1,8 --seconds 5 --url http://localhost:8080
 *
 * Each client is a closed loop (send, wait for the answer, send again), rotating candidate tokens
 * obtained via POST /api/login. Reports requests/s, p50/p95/p99 latency and errors per level.
 * "errors" = network failures and HTTP 5xx; other statuses (e.g. 404 before a candidate has a
 * published result) are valid lookup answers and are listed per status code.
 */
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: process.env.GATEWAY_URL ?? "http://localhost:8080" },
    levels: { type: "string", default: "1,8,32,64" },
    seconds: { type: "string", default: "20" },
    json: { type: "boolean", default: false },
  },
});
const base = values.url!.replace(/\/+$/, "");
const levels = values.levels!.split(",").map(Number).filter((n) => n > 0);
const seconds = Number(values.seconds);
const USERS = ["candidate1", "candidate2", "candidate3", "candidate4", "candidate5"];
const PASSWORD = "Demo@2026";

async function login(username: string, attempt = 1): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
  } catch (err) {
    if (attempt >= 3) throw err;
    await new Promise((r) => setTimeout(r, 1000));
    return login(username, attempt + 1);
  }
  if (!res.ok) throw new Error(`login ${username} failed: HTTP ${res.status}`);
  return ((await res.json()) as { token: string }).token;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)]!;
}

interface LevelResult {
  clients: number;
  seconds: number;
  requests: number;
  rps: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  errors: number;
  statuses: Record<string, number>;
}

async function runLevel(clients: number, tokens: string[]): Promise<LevelResult> {
  const latencies: number[] = [];
  const statuses: Record<string, number> = {};
  let errors = 0;
  const started = performance.now();
  const deadline = started + seconds * 1000;

  const client = async (id: number) => {
    let n = id;
    while (performance.now() < deadline) {
      const token = tokens[n++ % tokens.length]!;
      const t0 = performance.now();
      try {
        const res = await fetch(`${base}/api/results/me`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10_000),
        });
        await res.arrayBuffer();
        latencies.push(performance.now() - t0);
        statuses[res.status] = (statuses[res.status] ?? 0) + 1;
        if (res.status >= 500) errors++;
      } catch (err) {
        latencies.push(performance.now() - t0);
        const key = (err as Error).name === "TimeoutError" ? "timeout" : "network";
        statuses[key] = (statuses[key] ?? 0) + 1;
        errors++;
      }
    }
  };
  await Promise.all(Array.from({ length: clients }, (_, i) => client(i)));
  const elapsed = (performance.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  const r1 = (x: number) => Math.round(x * 10) / 10;
  return {
    clients,
    seconds: r1(elapsed),
    requests: latencies.length,
    rps: r1(latencies.length / elapsed),
    p50: r1(percentile(latencies, 50)),
    p95: r1(percentile(latencies, 95)),
    p99: r1(percentile(latencies, 99)),
    max: r1(latencies[latencies.length - 1] ?? NaN),
    errors,
    statuses,
  };
}

const tokens = await Promise.all(USERS.map(login));
console.log(`load: GET ${base}/api/results/me as ${USERS.join(", ")}; ${seconds}s per level\n`);
console.log("clients | requests |   req/s |  p50 ms |  p95 ms |  p99 ms |  max ms | errors | statuses");
console.log("--------|----------|---------|---------|---------|---------|---------|--------|---------");
const results: LevelResult[] = [];
for (const c of levels) {
  const r = await runLevel(c, tokens);
  results.push(r);
  const pad = (v: number | string, w: number) => String(v).padStart(w);
  console.log(
    `${pad(r.clients, 7)} | ${pad(r.requests, 8)} | ${pad(r.rps, 7)} | ${pad(r.p50, 7)} | ${pad(r.p95, 7)} | ${pad(r.p99, 7)} | ${pad(r.max, 7)} | ${pad(r.errors, 6)} | ${JSON.stringify(r.statuses)}`,
  );
}
if (values.json) console.log(JSON.stringify(results));
