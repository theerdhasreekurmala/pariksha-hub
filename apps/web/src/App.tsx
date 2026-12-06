import React, { useEffect, useState } from "react";
import { ApiError, apiFetch, login, type Session } from "./api.ts";

const SESSION_KEY = "parikshahub.session";
const DEMO_USERS = [
  "candidate1",
  "candidate2",
  "candidate3",
  "candidate4",
  "candidate5",
  "board",
  "department1",
  "reviewer",
  "hub1",
];

interface AdmitCardResponse {
  candidateId: string;
  status: string;
  current: {
    cardId: string;
    version: number;
    status: string;
    centreId: string;
    shift: string;
    seatNo: string;
  } | null;
  history: Array<{ cardId: string; version: number; status: string; reason: string | null }>;
}

interface CandidateResult {
  revision: number;
  publishAt: string;
  reason: string;
  candidateId: string;
  shift: string;
  centreId: string;
  seatNo: string;
  dob: string;
  sheetId: string;
  imageKey: string;
  keyVersion: number;
  scoringRunId: string;
  normalisationVersion: number;
  quarterPoints: number;
  rawScore: number;
  normalisedScore: number;
  correct: number;
  wrong: number;
  blank: number;
  rank: number;
}

interface CandidateHistory {
  candidateId: string;
  latestRevision: number;
  revisions: Array<{
    revision: number;
    publishAt: string;
    reason: string;
    shift: string;
    rawScore: number;
    normalisedScore: number;
    rank: number;
    keyVersion: number;
    scoringRunId: string;
    normalisationVersion: number;
    deltaRawScore: number | null;
    deltaNormalisedScore: number | null;
    deltaRank: number | null;
    previousKeyVersion: number | null;
    previousScoringRunId: string | null;
    changedFromPrevious: boolean;
  }>;
}

interface MeritResponse {
  revision: number;
  publishAt: string;
  reason: string;
  total: number;
  offset: number;
  limit: number;
  items: Array<{
    rank: number;
    candidateId: string;
    shift: string;
    centreId: string;
    seatNo: string;
    rawScore: number;
    normalisedScore: number;
    correct: number;
    wrong: number;
    blank: number;
    keyVersion: number;
    normalisationVersion: number;
  }>;
}

function formatDelta(val: number | null, invertRank = false): string {
  if (val === null || val === 0) return "—";
  if (invertRank) return val < 0 ? `▲ ${Math.abs(val)}` : `▼ ${val}`;
  return val > 0 ? `+${val}` : String(val);
}

function LoginPage({ onLogin }: { onLogin: (s: Session) => void }) {
  const [username, setUsername] = useState("candidate1");
  const [password, setPassword] = useState("Demo@2026");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const session = await login(username.trim(), password);
      onLogin(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="container">
      <header className="topbar">
        <h1>ParikshaHub</h1>
        <span className="muted">Examination Portal</span>
      </header>
      <div className="card">
        <h2>Sign in</h2>
        <form onSubmit={submit} className="row">
          <div className="field">
            <label htmlFor="username">Username</label>
            <input
              id="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
            />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
          </div>
          <button type="submit" disabled={busy}>
            {busy ? "Signing in..." : "Sign in"}
          </button>
        </form>
        {error && <div className="error">{error}</div>}
        <div style={{ marginTop: 12 }}>
          <div className="muted">Demo accounts (password: Demo@2026):</div>
          <div className="demo-buttons">
            {DEMO_USERS.map((u) => (
              <button
                key={u}
                type="button"
                className="secondary"
                onClick={() => {
                  setUsername(u);
                  setPassword("Demo@2026");
                }}
              >
                {u}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function CandidatePage({ session }: { session: Session }) {
  const [appId, setAppId] = useState<string | null>(null);
  const [admitCard, setAdmitCard] = useState<AdmitCardResponse | null>(null);
  const [admitNote, setAdmitNote] = useState<string | null>(null);
  const [result, setResult] = useState<CandidateResult | null>(null);
  const [resultNote, setResultNote] = useState<string | null>(null);
  const [history, setHistory] = useState<CandidateHistory | null>(null);
  const [explainData, setExplainData] = useState<unknown>(null);
  const [explainNote, setExplainNote] = useState<string | null>(null);

  async function refresh() {
    setAdmitNote(null);
    setResultNote(null);
    setExplainData(null);
    setExplainNote(null);

    // 1. Admit card status (independent of results; handles admissions being offline)
    try {
      const app = await apiFetch<{ id: string; paymentStatus: string }>(
        "/api/admissions/applications/me",
        { token: session.token },
      );
      setAppId(app.id);
      const card = await apiFetch<AdmitCardResponse>(
        `/api/admissions/applications/${encodeURIComponent(app.id)}/admit-card`,
        { token: session.token },
      );
      setAdmitCard(card);
    } catch (err) {
      setAdmitCard(null);
      if (err instanceof ApiError && err.status === 404) {
        setAdmitNote("No application / admit card found yet.");
      } else {
        setAdmitNote("Admissions service is currently unavailable (your results below remain accessible).");
      }
    }

    // 2. My Result (served from results Redis read model)
    try {
      const r = await apiFetch<CandidateResult>("/api/results/me", { token: session.token });
      setResult(r);
    } catch (err) {
      setResult(null);
      if (err instanceof ApiError && err.status === 404) {
        setResultNote("Results are not published yet.");
      } else {
        setResultNote(err instanceof Error ? err.message : "Could not load result.");
      }
    }

    // 3. Revision History ("Why it changed")
    try {
      const h = await apiFetch<CandidateHistory>(
        `/api/results/candidates/${encodeURIComponent(session.sub)}/history`,
        { token: session.token },
      );
      setHistory(h);
    } catch {
      setHistory(null);
    }
  }

  useEffect(() => {
    void refresh();
  }, [session.token]);

  async function loadQuestionDiff(fromRun: string, toRun: string) {
    setExplainNote(null);
    try {
      const data = await apiFetch<unknown>(
        `/api/exam/candidates/${encodeURIComponent(session.sub)}/explain?from=${encodeURIComponent(fromRun)}&to=${encodeURIComponent(toRun)}`,
        { token: session.token },
      );
      setExplainData(data);
    } catch (err) {
      setExplainNote(
        err instanceof ApiError && err.status >= 500
          ? "Exam service is unavailable for per-question breakdown right now."
          : err instanceof Error
            ? err.message
            : "Per-question explanation not available.",
      );
    }
  }

  return (
    <div>
      <div className="row" style={{ marginBottom: 12 }}>
        <button type="button" className="secondary" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>

      <section className="card">
        <h2>My Admit Card Status</h2>
        {admitNote && <div className="muted">{admitNote}</div>}
        {admitCard && (
          <>
            <div className="kv">
              <div>
                <span>Status</span>
                <strong>
                  <span className={`badge ${admitCard.status === "ready" ? "ok" : "warn"}`}>
                    {admitCard.status}
                  </span>
                </strong>
              </div>
              {admitCard.current && (
                <>
                  <div>
                    <span>Card ID</span>
                    <strong className="mono">{admitCard.current.cardId}</strong>
                  </div>
                  <div>
                    <span>Version</span>
                    <strong>v{admitCard.current.version}</strong>
                  </div>
                  <div>
                    <span>Centre / Shift / Seat</span>
                    <strong>
                      {admitCard.current.centreId} / {admitCard.current.shift} / {admitCard.current.seatNo}
                    </strong>
                  </div>
                </>
              )}
            </div>
            {appId && admitCard.current && (
              <p className="muted" style={{ marginTop: 10 }}>
                Card PDF endpoint:{" "}
                <span className="mono">/api/admissions/applications/{appId}/admit-card.pdf</span>
              </p>
            )}
            {admitCard.history.length > 0 && (
              <>
                <h3>Card Versions</h3>
                <table>
                  <thead>
                    <tr>
                      <th>Version</th>
                      <th>Card ID</th>
                      <th>Status</th>
                      <th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {admitCard.history.map((c) => (
                      <tr key={c.cardId}>
                        <td>v{c.version}</td>
                        <td className="mono">{c.cardId}</td>
                        <td>
                          <span className={`badge ${c.status === "valid" ? "ok" : "err"}`}>
                            {c.status}
                          </span>
                        </td>
                        <td>{c.reason ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </>
        )}
      </section>

      <section className="card">
        <h2>My Result</h2>
        {resultNote && <div className="notice">{resultNote}</div>}
        {result && (
          <>
            <div className="kv">
              <div>
                <span>Published Revision</span>
                <strong>Rev {result.revision}</strong>
              </div>
              <div>
                <span>Merit Rank</span>
                <strong>#{result.rank}</strong>
              </div>
              <div>
                <span>Normalised Score</span>
                <strong>{result.normalisedScore.toFixed(2)}</strong>
              </div>
              <div>
                <span>Raw Score</span>
                <strong>{result.rawScore.toFixed(2)}</strong>
              </div>
              <div>
                <span>Breakdown (C / W / B)</span>
                <strong>
                  {result.correct} / {result.wrong} / {result.blank}
                </strong>
              </div>
              <div>
                <span>Shift / Centre / Seat</span>
                <strong>
                  {result.shift} / {result.centreId} / {result.seatNo}
                </strong>
              </div>
            </div>
            <p className="muted" style={{ marginTop: 10 }}>
              Reason: <strong>{result.reason}</strong> · Published at {result.publishAt}
            </p>
            <p className="muted mono">
              Provenance: sheet={result.sheetId} | image={result.imageKey} | key=v{result.keyVersion} |
              run={result.scoringRunId} | norm=v{result.normalisationVersion}
            </p>
          </>
        )}
      </section>

      <section className="card">
        <h2>Why It Changed (Revision History)</h2>
        {!history || history.revisions.length === 0 ? (
          <div className="muted">No published revisions yet.</div>
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th>Rev</th>
                  <th>Published At</th>
                  <th>Reason</th>
                  <th>Key</th>
                  <th>Norm</th>
                  <th>Raw (Δ)</th>
                  <th>Normalised (Δ)</th>
                  <th>Rank (Δ)</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {history.revisions.map((rev) => (
                  <tr key={rev.revision}>
                    <td>Rev {rev.revision}</td>
                    <td>{new Date(rev.publishAt).toLocaleString()}</td>
                    <td>{rev.reason}</td>
                    <td>v{rev.keyVersion}</td>
                    <td>v{rev.normalisationVersion}</td>
                    <td>
                      {rev.rawScore.toFixed(2)} ({formatDelta(rev.deltaRawScore)})
                    </td>
                    <td>
                      {rev.normalisedScore.toFixed(2)} ({formatDelta(rev.deltaNormalisedScore)})
                    </td>
                    <td>
                      #{rev.rank} ({formatDelta(rev.deltaRank, true)})
                    </td>
                    <td>
                      {rev.previousScoringRunId && rev.previousScoringRunId !== rev.scoringRunId ? (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() =>
                            void loadQuestionDiff(rev.previousScoringRunId!, rev.scoringRunId)
                          }
                        >
                          Question diff
                        </button>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {explainNote && <div className="muted" style={{ marginTop: 8 }}>{explainNote}</div>}
            {explainData !== null && (
              <pre
                className="mono"
                style={{
                  background: "#f9fafb",
                  padding: 10,
                  borderRadius: 4,
                  overflowX: "auto",
                  marginTop: 8,
                }}
              >
                {JSON.stringify(explainData, null, 2)}
              </pre>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function BoardPage({ session }: { session: Session }) {
  const [status, setStatus] = useState<{
    now: string;
    gate: { ready: boolean; reasons: string[]; rosterRunId: string | null; scoringRunId: string | null };
    revisions: Array<{
      revision: number;
      reason: string;
      publishAt: string;
      visible: boolean;
      candidateCount: number;
      changedCount: number;
      normalisationVersion: number;
    }>;
    normalisationVersions: Array<{
      version: number;
      name: string;
      formula: string;
      active: boolean;
    }>;
    schedules: Array<{
      id: number;
      publishAt: string;
      reason: string;
      status: string;
      revision: number | null;
      gateFailureReasons: string[] | null;
    }>;
  } | null>(null);
  const [merit, setMerit] = useState<MeritResponse | null>(null);
  const [reason, setReason] = useState("Initial official publication");
  const [publishAt, setPublishAt] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function refresh() {
    setErr(null);
    try {
      const s = await apiFetch<NonNullable<typeof status>>("/api/results/status", {
        token: session.token,
      });
      setStatus(s);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to load status");
    }
    try {
      const m = await apiFetch<MeritResponse>("/api/results/merit?limit=25", {
        token: session.token,
      });
      setMerit(m);
    } catch {
      setMerit(null);
    }
  }

  useEffect(() => {
    void refresh();
  }, [session.token]);

  async function handlePublish(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setErr(null);
    try {
      const body: Record<string, unknown> = { reason };
      if (publishAt.trim()) body.publishAt = new Date(publishAt).toISOString();
      const res = await apiFetch<{ revision: number; publishAt: string }>("/api/results/publish", {
        method: "POST",
        token: session.token,
        body,
      });
      setMsg(`Published revision ${res.revision} (publishAt ${res.publishAt}).`);
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Publish failed");
    }
  }

  return (
    <div>
      <div className="row" style={{ marginBottom: 12 }}>
        <button type="button" className="secondary" onClick={() => void refresh()}>
          Refresh
        </button>
        {status && <span className="muted">Domain clock: {status.now}</span>}
      </div>
      {msg && <div className="notice">{msg}</div>}
      {err && <div className="error">{err}</div>}

      <section className="card">
        <h2>Publication Gate</h2>
        {status && (
          <>
            <p>
              Gate status:{" "}
              <span className={`badge ${status.gate.ready ? "ok" : "err"}`}>
                {status.gate.ready ? "READY" : "BLOCKED"}
              </span>{" "}
              (roster={status.gate.rosterRunId ?? "none"}, scoring={status.gate.scoringRunId ?? "none"})
            </p>
            {status.gate.reasons.length > 0 && (
              <ul>
                {status.gate.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            )}
          </>
        )}
        <form onSubmit={handlePublish} className="row" style={{ marginTop: 10 }}>
          <div className="field" style={{ flex: 1 }}>
            <label>Revision Reason</label>
            <input value={reason} onChange={(e) => setReason(e.target.value)} required />
          </div>
          <div className="field">
            <label>Publish At (optional ISO)</label>
            <input
              placeholder="leave blank for now"
              value={publishAt}
              onChange={(e) => setPublishAt(e.target.value)}
            />
          </div>
          <button type="submit">Publish Revision</button>
        </form>
      </section>

      <section className="card">
        <h2>Published Revisions</h2>
        {!status || status.revisions.length === 0 ? (
          <div className="muted">No revisions published yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Rev</th>
                <th>Status</th>
                <th>Publish At</th>
                <th>Candidates</th>
                <th>Changed</th>
                <th>Norm</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {status.revisions.map((r) => (
                <tr key={r.revision}>
                  <td>Rev {r.revision}</td>
                  <td>
                    <span className={`badge ${r.visible ? "ok" : "warn"}`}>
                      {r.visible ? "visible" : "precomputed"}
                    </span>
                  </td>
                  <td>{r.publishAt}</td>
                  <td>{r.candidateCount}</td>
                  <td>{r.changedCount}</td>
                  <td>v{r.normalisationVersion}</td>
                  <td>{r.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <h2>Normalisation Versions</h2>
        {status && (
          <table>
            <thead>
              <tr>
                <th>Version</th>
                <th>Name</th>
                <th>Formula</th>
                <th>Active</th>
              </tr>
            </thead>
            <tbody>
              {status.normalisationVersions.map((nv) => (
                <tr key={nv.version}>
                  <td>v{nv.version}</td>
                  <td>{nv.name}</td>
                  <td className="mono">{nv.formula}</td>
                  <td>{nv.active ? "Yes" : "No"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <h2>Merit List (Top 25)</h2>
        {!merit ? (
          <div className="muted">No visible published revision yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Rank</th>
                <th>Candidate</th>
                <th>Shift</th>
                <th>Raw</th>
                <th>Normalised</th>
                <th>C / W / B</th>
              </tr>
            </thead>
            <tbody>
              {merit.items.map((row) => (
                <tr key={row.candidateId}>
                  <td>#{row.rank}</td>
                  <td className="mono">{row.candidateId}</td>
                  <td>{row.shift}</td>
                  <td>{row.rawScore.toFixed(2)}</td>
                  <td>{row.normalisedScore.toFixed(2)}</td>
                  <td>
                    {row.correct} / {row.wrong} / {row.blank}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function DepartmentPage({ session }: { session: Session }) {
  const [merit, setMerit] = useState<MeritResponse | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function refresh() {
    setNote(null);
    try {
      const m = await apiFetch<MeritResponse>("/api/results/merit?limit=50", {
        token: session.token,
      });
      setMerit(m);
    } catch (e) {
      setMerit(null);
      setNote(e instanceof Error ? e.message : "No published merit list yet.");
    }
  }

  useEffect(() => {
    void refresh();
  }, [session.token]);

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
        <h2>Department Merit Feed</h2>
        <button type="button" className="secondary" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
      {note && <div className="notice">{note}</div>}
      {merit && (
        <>
          <p className="muted">
            Revision {merit.revision} · {merit.total} candidates · {merit.reason}
          </p>
          <table>
            <thead>
              <tr>
                <th>Rank</th>
                <th>Candidate</th>
                <th>Shift</th>
                <th>Centre</th>
                <th>Raw</th>
                <th>Normalised</th>
                <th>Wrong</th>
              </tr>
            </thead>
            <tbody>
              {merit.items.map((r) => (
                <tr key={r.candidateId}>
                  <td>#{r.rank}</td>
                  <td className="mono">{r.candidateId}</td>
                  <td>{r.shift}</td>
                  <td>{r.centreId}</td>
                  <td>{r.rawScore.toFixed(2)}</td>
                  <td>{r.normalisedScore.toFixed(2)}</td>
                  <td>{r.wrong}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

function ReviewerPage({ session }: { session: Session }) {
  const [candidateId, setCandidateId] = useState("candidate1");
  const [history, setHistory] = useState<CandidateHistory | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function lookup(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      const h = await apiFetch<CandidateHistory>(
        `/api/results/candidates/${encodeURIComponent(candidateId.trim())}/history`,
        { token: session.token },
      );
      setHistory(h);
    } catch (ex) {
      setHistory(null);
      setErr(ex instanceof Error ? ex.message : "Lookup failed");
    }
  }

  return (
    <div className="card">
      <h2>Reviewer Result Audit Lookup</h2>
      <form onSubmit={lookup} className="row">
        <div className="field">
          <label>Candidate ID</label>
          <input value={candidateId} onChange={(e) => setCandidateId(e.target.value)} />
        </div>
        <button type="submit">Inspect History</button>
      </form>
      {err && <div className="error">{err}</div>}
      {history && (
        <table style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th>Rev</th>
              <th>Reason</th>
              <th>Raw</th>
              <th>Normalised</th>
              <th>Rank</th>
              <th>Key</th>
              <th>Scoring Run</th>
            </tr>
          </thead>
          <tbody>
            {history.revisions.map((r) => (
              <tr key={r.revision}>
                <td>Rev {r.revision}</td>
                <td>{r.reason}</td>
                <td>{r.rawScore.toFixed(2)}</td>
                <td>{r.normalisedScore.toFixed(2)}</td>
                <td>#{r.rank}</td>
                <td>v{r.keyVersion}</td>
                <td className="mono">{r.scoringRunId}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function HubPage({ session }: { session: Session }) {
  const [batchId, setBatchId] = useState("");
  const [batch, setBatch] = useState<unknown>(null);
  const [err, setErr] = useState<string | null>(null);

  async function lookup(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      const data = await apiFetch<unknown>(
        `/api/exam/hub/batches/${encodeURIComponent(batchId.trim())}`,
        { token: session.token },
      );
      setBatch(data);
    } catch (ex) {
      setBatch(null);
      setErr(ex instanceof Error ? ex.message : "Batch lookup failed");
    }
  }

  return (
    <div className="card">
      <h2>Scan Hub Batch Status</h2>
      <form onSubmit={lookup} className="row">
        <div className="field">
          <label>Batch ID</label>
          <input value={batchId} onChange={(e) => setBatchId(e.target.value)} required />
        </div>
        <button type="submit">Check Batch</button>
      </form>
      {err && <div className="error">{err}</div>}
      {batch !== null && (
        <pre className="mono" style={{ marginTop: 10 }}>
          {JSON.stringify(batch, null, 2)}
        </pre>
      )}
    </div>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null>(() => {
    try {
      const saved = sessionStorage.getItem(SESSION_KEY);
      return saved ? (JSON.parse(saved) as Session) : null;
    } catch {
      return null;
    }
  });

  function handleLogin(s: Session) {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
    setSession(s);
  }

  function logout() {
    sessionStorage.removeItem(SESSION_KEY);
    setSession(null);
  }

  if (!session) return <LoginPage onLogin={handleLogin} />;

  return (
    <div className="container">
      <header className="topbar">
        <h1>ParikshaHub</h1>
        <div className="row" style={{ alignItems: "center" }}>
          <span className="badge">{session.role}</span>
          <strong className="mono">{session.sub}</strong>
          <button type="button" className="secondary" onClick={logout}>
            Sign out
          </button>
        </div>
      </header>
      {session.role === "candidate" && <CandidatePage session={session} />}
      {session.role === "board" && <BoardPage session={session} />}
      {session.role === "department" && <DepartmentPage session={session} />}
      {session.role === "reviewer" && <ReviewerPage session={session} />}
      {session.role === "hub" && <HubPage session={session} />}
    </div>
  );
}
