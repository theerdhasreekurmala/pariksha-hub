import { setTimeout as sleep } from "node:timers/promises";

const gateway = (process.env.GATEWAY_URL ?? "http://localhost:8080").replace(/\/+$/, "");
const admissions = "/api/admissions";
const candidates = ["candidate1", "candidate2", "candidate3", "candidate4", "candidate5"];
const demoPassword = process.env.DEMO_PASSWORD ?? "Demo@2026";
const pollTimeoutMs = 120_000;

type Auth = { token: string };
type Centre = { city: string; active: boolean; seatsPerShift: number };
type Application = { id: string; seat?: { runId: string } | null };
type Card = { status: string; current: { cardId: string } | null };
type Progress = { status: string; error?: string | null };

async function request<T>(path: string, options: { token?: string; body?: object } = {}): Promise<T> {
  const { token, body } = options;
  const method = body === undefined ? "GET" : "POST";
  const headers = new Headers({ accept: "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(`${gateway}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(`${method} ${path} returned ${response.status}${error?.message ? ` (${error.message})` : ""}`);
  }
  return await response.json() as T;
}

async function poll<T extends Progress>(label: string, read: () => Promise<T>, ready: string[]): Promise<T> {
  const deadline = performance.now() + pollTimeoutMs;
  let value: T;
  do {
    value = await read();
    if (ready.includes(value.status)) return value;
    if (value.status === "failed") throw new Error(`${label} failed${value.error ? ` (${value.error})` : ""}`);
    await sleep(500);
  } while (performance.now() < deadline);
  throw new Error(`${label} timed out with status ${value.status}`);
}

function login(username: string) {
  return request<Auth>("/api/login", { body: { username, password: demoPassword } });
}

async function main() {
  const board = await login("board");
  const centres = await request<Centre[]>(`${admissions}/centres`, board);
  const cities = [...new Set(centres.filter((centre) => centre.active && centre.seatsPerShift > 0).map((centre) => centre.city))];
  if (cities.length === 0) {
    throw new Error("No active centres. Load deploy/demo-centres.sql as described in README.md, then retry.");
  }

  const applications = [];
  for (const [index, username] of candidates.entries()) {
    const auth = await login(username);
    const application = await request<Application>(`${admissions}/applications`, {
      ...auth,
      body: {
        fullName: `Demo Candidate ${index + 1}`,
        dob: `2005-01-0${index + 1}`,
        category: "GEN",
        prefs: Array.from({ length: 3 }, (_, offset) => cities[(index + offset) % cities.length]),
      },
    });
    const path = `${admissions}/applications/${encodeURIComponent(application.id)}`;
    await request(`${path}/pay`, { ...auth, body: {} });
    const payment = await poll(`${username} payment`, () => request<Progress>(`${path}/payment`, auth), ["paid", "waived"]);
    const { seat } = await request<Application>(path, auth);
    applications.push({ username, auth, path, seat, payment: payment.status });
  }

  const needsAllocation = applications.some((application) => !application.seat);
  if (needsAllocation) {
    const { runId } = await request<{ runId: string }>(`${admissions}/allocation/runs`, { ...board, body: {} });
    await poll(`Allocation ${runId}`, () => request<Progress>(`${admissions}/allocation/runs/${encodeURIComponent(runId)}`, board), ["done"]);
    for (const { username, path, auth } of applications) {
      if (!(await request<Application>(path, auth)).seat) throw new Error(`No seat was allocated for ${username}`);
    }
  }

  const cards = await Promise.all(applications.map(({ auth, path }) => request<Card>(`${path}/admit-card`, auth)));
  if (needsAllocation || cards.some((card) => card.status !== "ready")) {
    const { batchId } = await request<{ batchId: string }>(`${admissions}/admit-cards/batches`, { ...board, body: {} });
    await poll(`Admit card batch ${batchId}`, () => request<Progress>(`${admissions}/admit-cards/batches/${encodeURIComponent(batchId)}`, board), ["done"]);
  }

  for (const { username, auth, path, payment } of applications) {
    const card = await request<Card>(`${path}/admit-card`, auth);
    if (card.status !== "ready" || !card.current) throw new Error(`No admit card was generated for ${username}`);
    console.log(`${username}: ${payment}, admit card ${card.current.cardId}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(`Demo seed failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
