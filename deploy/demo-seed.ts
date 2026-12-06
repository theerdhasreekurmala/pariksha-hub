import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const gateway = (process.env.GATEWAY_URL ?? "http://localhost:8080").replace(/\/+$/, "");
const admissions = "/api/admissions";
const exam = "/api/exam";
const results = "/api/results";
const candidates = ["candidate1", "candidate2", "candidate3", "candidate4", "candidate5"];
const shifts = ["S1", "S2", "S3"] as const;
const demoPassword = process.env.DEMO_PASSWORD ?? "Demo@2026";
const pollTimeoutMs = 120_000;
const publicationDelayMs = 120_000;
const publicationReason = "Demo final key with question 1 corrected";
const provisionalKey = "A".repeat(150);
const finalKey = `B${provisionalKey.slice(1)}`;

type Auth = { token: string };
type Centre = { city: string; active: boolean; seatsPerShift: number };
type Shift = (typeof shifts)[number];
type Seat = { runId: string; shift: Shift };
type Application = { id: string; seat?: Seat | null };
type Card = { status: string; current: { cardId: string } | null };
type Progress = { status: string; error?: string | null };
type DemoCandidate = { username: string; auth: Auth; seat: Seat };
type BatchStatus = { missing: number[] };
type KeyVersions = Record<Shift, number>;
type ScoringProgress = Progress & { sheetCount: number; pendingReview: number };
type IngestedRun = { scoringRunId: string; keyVersions: KeyVersions; final: boolean; complete: boolean };
type Gate = { ready: boolean; reasons: string[]; normalisationVersion: number | null };
type Publication = { reason: string; rosterRunId: string; scoringRunId: string; publishAt: string };
type Schedule = Publication & { id: number; status: "scheduled" | "published" | "held" };
type Revision = Publication & { revision: number };
type RequestOptions = { token?: string; body?: object };

class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<{ status: number; data: T }> {
  const { token, body } = options;
  const raw = Buffer.isBuffer(body);
  const method = raw ? "PUT" : body === undefined ? "GET" : "POST";
  const headers = new Headers({ accept: "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("content-type", raw ? "application/octet-stream" : "application/json");
  const response = await fetch(`${gateway}${path}`, {
    method,
    headers,
    body: raw ? new Uint8Array(body) : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { message?: string } | null;
    throw new ApiError(response.status, `${method} ${path} returned ${response.status}${error?.message ? ` (${error.message})` : ""}`);
  }
  return { status: response.status, data: await response.json() as T };
}

async function request<T>(path: string, options?: RequestOptions): Promise<T> {
  return (await apiRequest<T>(path, options)).data;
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

async function seedAdmissions(board: Auth): Promise<DemoCandidate[]> {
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
    for (const application of applications) {
      application.seat = (await request<Application>(application.path, application.auth)).seat;
    }
  }

  const seated = applications.map(({ username, auth, seat }) => {
    if (!seat || !shifts.includes(seat.shift)) throw new Error(`No valid exam seat for ${username}`);
    return { username, auth, seat };
  });
  const rosterRunId = seated[0]!.seat.runId;
  const roster = await request<{ allocated: number }>(`${admissions}/allocation/runs/${encodeURIComponent(rosterRunId)}`, board);
  if (roster.allocated !== candidates.length || seated.some(({ seat }) => seat.runId !== rosterRunId)) {
    throw new Error("The demo needs one allocation containing exactly the five demo candidates. Use an isolated demo stack.");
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
  return seated;
}

async function uploadSheets(seated: DemoCandidate[]) {
  const hub = await login("hub1");
  const sheets = seated.map(({ username, seat }, index) => {
    const firstAnswer = ["B", "A", "C", "B", "-"][index];
    const answers = `${firstAnswer}${"A".repeat(149 - index * 3)}${"-".repeat(index * 3)}`;
    const bytes = Buffer.from(JSON.stringify({ candidateId: username, shift: seat.shift, answers }));
    return { sheetNo: index + 1, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
  });
  const batchId = "parikshahub-demo-candidates-v1";
  const batchPath = `${exam}/hub/batches/${batchId}`;
  const manifest = sheets.map(({ sheetNo, sha256 }) => ({ sheetNo, sha256 }));
  const batch = await request<BatchStatus>(`${exam}/hub/batches`, { ...hub, body: { batchId, sheets: manifest } });
  for (const sheetNo of batch.missing) {
    const sheet = sheets[sheetNo - 1];
    if (!sheet) throw new Error(`Unexpected missing sheet ${sheetNo} in demo batch`);
    await request(`${batchPath}/sheets/${sheetNo}`, { ...hub, body: sheet.bytes });
  }
  if ((await request<BatchStatus>(batchPath, hub)).missing.length > 0) {
    throw new Error("The demo batch still has missing sheets");
  }
}

async function ensureScoring(board: Auth, version: number, answers: string, final: boolean): Promise<string> {
  const keyVersions = { S1: version, S2: version, S3: version };
  const keys = await Promise.all(shifts.map((shift) => apiRequest(`${exam}/keys`, {
    ...board, body: { shift, version, answers },
  })));
  const readRuns = () => request<{ scoringRuns: IngestedRun[] }>(`${results}/status`, board);

  async function findRun() {
    const { scoringRuns } = await readRuns();
    return scoringRuns.find((run) => run.final === final && shifts.every((shift) => run.keyVersions[shift] === version));
  }

  let existing = await findRun();
  if (!existing && keys.every(({ status }) => status === 200)) {
    // The workers can still be delivering a run submitted just before a restart.
    const discoveryDeadline = performance.now() + 5_000;
    while (!existing && performance.now() < discoveryDeadline) {
      await sleep(500);
      existing = await findRun();
    }
  }

  const runId = existing?.scoringRunId ?? (await request<{ runId: string }>(`${exam}/scoring/runs`, {
    ...board, body: { keyVersions, final },
  })).runId;
  const runPath = `${exam}/scoring/runs/${encodeURIComponent(runId)}`;
  const run = await poll(`Scoring run ${runId}`, () => request<ScoringProgress>(runPath, board), ["done"]);
  if (run.sheetCount !== candidates.length || run.pendingReview !== 0) {
    throw new Error(`Scoring run ${runId} must contain exactly five scored sheets and no pending reviews`);
  }
  if (!existing?.complete) {
    await poll(`Results ingestion for ${runId}`, async () => {
      const { scoringRuns } = await readRuns();
      const complete = scoringRuns.some((scoring) => scoring.scoringRunId === runId && scoring.complete);
      return { status: complete ? "done" : "waiting for scoring events" };
    }, ["done"]);
  }
  return runId;
}

async function assertResultsHidden(seated: DemoCandidate[]) {
  for (const { username, auth } of seated) {
    try {
      await request(`${results}/me`, auth);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) continue;
      throw error;
    }
    throw new Error(`${username} already has a visible result. Use a fresh demo stack to show the 404 transition.`);
  }
}

async function ensurePublication(board: Auth, seated: DemoCandidate[], scoringRunId: string) {
  const rosterRunId = seated[0]!.seat.runId;
  const target = { rosterRunId, scoringRunId };
  const matchesDemo = (publication: Publication) => publication.reason === publicationReason &&
    publication.rosterRunId === rosterRunId;

  async function findPublication() {
    const [history, schedule] = await Promise.all([
      request<{ revisions: Revision[]; now: string }>(`${results}/revisions`, board),
      request<{ items: Schedule[] }>(`${results}/publications/schedules`, board),
    ]);
    const revision = history.revisions.find(matchesDemo);
    const active = schedule.items.find((item) => item.status !== "held" && matchesDemo(item));
    return { revision, active, now: history.now };
  }

  let publication = await findPublication();
  if (!publication.revision && !publication.active) {
    const gatePath = `${results}/gate?${new URLSearchParams(target)}`;
    const gate = await poll("Publication gate", async () => {
      const state = await request<Gate>(gatePath, board);
      return { ...state, status: state.ready ? "ready" : state.reasons.join(" | ") };
    }, ["ready"]);

    await assertResultsHidden(seated);
    publication = await findPublication();
    if (!publication.revision && !publication.active) {
      const publishAt = new Date(Date.parse(publication.now) + publicationDelayMs).toISOString();
      publication.active = await request<Schedule>(`${results}/publications/schedule`, {
        ...board,
        body: { ...target, reason: publicationReason, publishAt, normalisationVersion: gate.normalisationVersion },
      });
    }
  }

  if (publication.revision) {
    console.log(`Demo result revision ${publication.revision.revision} is published at ${publication.revision.publishAt}.`);
    return;
  }
  const scheduled = publication.active!;
  const localTime = new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium", timeStyle: "long", timeZone: "Asia/Kolkata",
  }).format(new Date(scheduled.publishAt));
  console.log(`Demo publication ${scheduled.id} is ${scheduled.status} for ${localTime} (${scheduled.publishAt}).`);
  console.log(`Sign in at ${gateway} as a demo candidate and refresh My Result after publication.`);
}

async function main() {
  const board = await login("board");
  const seated = await seedAdmissions(board);
  await uploadSheets(seated);
  const provisionalRunId = await ensureScoring(board, 1001, provisionalKey, false);
  const finalRunId = await ensureScoring(board, 1002, finalKey, true);
  console.log(`Question 1 changed from A to B. Compare scoring runs ${provisionalRunId} and ${finalRunId}.`);
  await ensurePublication(board, seated, finalRunId);
}

try {
  await main();
} catch (error) {
  console.error(`Demo seed failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
