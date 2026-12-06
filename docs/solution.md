# ParikshaHub — solution notes

## Running
```
docker compose up --build -d --wait          # whole stack; gateway on http://localhost:8080
curl localhost:8080/api/admissions/health
npm run scenario -- 1 --seed 42              # runs in the `runner` container (profile tools)
docker compose down -v                       # wipe volumes
```

## Libraries beyond the Stack list
- `pg` — the PostgreSQL driver drizzle-orm's node-postgres adapter runs on.
- `ioredis` — BullMQ 6's Redis client (optional peer); reused for the clock offset and the results read model.
- `@types/*` — type definitions only.

The gateway's reverse proxy uses `node:http` directly, so no proxy library.

## Conflicts and decisions
- **BullMQ job ids use `__`, not `:`.** AGENTS.md says `jobId: eventId+':'+queue` and `cards:<runId>:<chunk>`, but
  BullMQ 6 rejects ':' in custom ids (only a legacy 3-part form passes and is marked for removal). Use
  `jobId(...parts)` from `@ph/shared`: the relay uses `jobId(eventId, queue)` = `<eventId>__<queue>`; admit cards
  should use `jobId("cards", runId, chunk)`. Same idempotency, different separator.
(Copy the domain rules from AGENTS.md here and add any decision the lanes make.)

## Scenarios
| # | Scenario | Status |
|---|---|---|
| — | (lanes fill this in honestly: pass / partial / not built) | |
| 1 | Payment timeout + duplicate success (admissions) | **pass** — `s01` + `npm run scenario -- 1 --seed 42` |
| 2 | Deterministic allocation, 20k (admissions) | **pass** — `s02` + `npm run scenario -- 2 --seed 42`; `--size 900000` not run |
| 3 | Cancel a centre (admissions) | **pass** — `s03` + `npm run scenario -- 3 --seed 42` (3,000 candidates) |
| 4 | Card worker killed halfway (admissions) | **pass** — `s04` + `npm run scenario -- 4 --seed 42` (2,000 candidates; worker exits mid-batch via TEST kill switch, compose restarts it, BullMQ re-runs stalled chunks) |
| 5 | Photo priority (admissions) | **pass** — `s05` + `npm run scenario -- 5 --seed 42` (4,000 candidates) |
| 6 | Admit card downloads while generation is running | **not built** |
| 7 | Hub upload, resume, and duplicate handling (exam) | **pass** — `tests/scenarios/s07-hub-upload-resume.test.ts` + `npm run scenario -- 7 --seed 42` (commit `2eeb19c`) |
| 8 | 3,000 unreadable sheets go to a manual review queue | **not built** |
| 9 | 12,000 paid objections, upheld ones refunded exactly once | **not built** |
| 10 | Revised answer key, new scoring run, and per-question explain (exam) | **pass** — `tests/scenarios/s10-revised-key.test.ts` + `npm run scenario -- 10 --seed 42` (commit `5f533fd`) |
| 11 | Scoring worker crashes halfway through re-scoring | **not built** |
| 12 | Results go live at announced minute for everyone; lookups work with scoring stopped (results + web) | **partial** — `tests/scenarios/s12-results-lookup-isolation.test.ts` + `npm run scenario -- 12 --seed 42` pass (precomputed Redis read model, 404 before `publishAt`, atomic switch at `now() >= publishAt`, candidate privacy 404, web portal served); lookups surviving `exam-api` and `admissions-api` stopped (`502` on both, `200` on `/api/results/*` and `/`) were verified externally from the host, while scores are injected via `results/__test/events` and container stop is not automated inside `runner` |
| 13 | SMS at 100/s with 2% silent drops; unreached candidates found and reached another way | **not built** |
| 14 | Corrected normalisation revision; departments notified, one endpoint down for a day | **not built** |
| 15 | Late, out-of-order attendance; sheet for an absent candidate flagged, not scored | **not built** |
| 16 | Corrupt sheet image does not block the queue and raises an alert | **not built** |
| 17 | Event type changes shape; old and new consumer versions run side by side | **not built** |
| 18 | Merit list deleted and rebuilt from history, matching the published one | **not built** |

## Invariant tests
Run via `npm test` (`vitest.config.ts` includes `tests/**/*.test.ts` and `services/**/*.test.ts`, which covers `tests/invariants/`):
- `services/results/src/normalisation.test.ts` — unit + `fast-check` property tests for population-SD normalisation, zero-SD shift fallback, half-away-from-zero rounding to 2 dp, and strict merit tie-breaking (**pass**)
- `tests/invariants/i05-normalisation-provenance.test.ts` — multi-shift normalisation, zero-SD shift, tie-breaking, invariant-5 provenance (`sheetId`, `imageKey`, `keyVersion`, `scoringRunId`, `normalisationVersion`), and data-driven `normalisation_versions` v2 (**pass**)
- `tests/invariants/i06-publication-gate.test.ts` — publication gate rejects incomplete roster, provisional keys, non-empty review queue, and missing sheets; holds scheduled publish at `publishAt` when unready (**pass**)
- `tests/invariants/i07-revisions-history.test.ts` — immutable published revisions, atomic cutoff for revision 2, candidate revision diff history, `AdmitCardInvalidated` audit trail, and outbox-relayed department/SMS/WhatsApp notifications (**pass**)

## Known limitations
- **S2 not run at 900k**: deterministic allocation was verified at 20,000 applicants (`npm run scenario -- 2 --seed 42`); `--size 900000` was not executed.
- **S12 is partial**: `tests/scenarios/s12-results-lookup-isolation.test.ts` verifies the precomputed Redis read model, `404` before `publishAt`, atomic visibility cutoff at `now() >= publishAt`, candidate privacy, and web portal serving inside `runner`, while stopping `exam-api` and `admissions-api` (`502` on both, `200` on `/api/results/*` and `/`) was verified separately from the host rather than automated inside `runner`, and scores are seeded via `__test/events`.
- **Laptop-hosted demo**: the full stack runs on a single laptop via Docker Compose (single Postgres, Redis, and SeaweedFS instances) rather than a multi-node production cluster.
- **Results tests seed via `__test/events`**: `s12` and invariant tests `i05`–`i07` inject `RosterChunk`, `ScoresChunk`, and `ScoringRunCompleted` through `results/__test/events` instead of running the full `admissions` → `exam` → `results` event pipeline end-to-end.

## AI use and how I checked it
- **Lane ownership**: Claude Code, Codex, and Antigravity each owned one lane under `AGENTS.md`, working within strict per-lane folder boundaries against the shared `@ph/shared` contract.
- **Executable verification**: every claimed pass is backed by a runnable scenario test plus `tools/runner` SQL invariant checks (`npm run scenario -- <N> --seed 42`) or an invariant/unit test under `npm test`.
- **Audit against git history**: I reviewed the lane reports against the git history (`git log`, commits, and committed files) to confirm each scenario's actual status (`pass`, `partial`, or `not built`).
