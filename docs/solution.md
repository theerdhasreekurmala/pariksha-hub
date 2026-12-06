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
| 6 | Scenario 6 | **not built** |
| 7 | Hub upload, resume, and duplicate handling (exam) | **not built** — scan hub simulator exists; `exam` service is hello-world |
| 8 | Unreadable sheet (`?`) manual review queue (exam) | **not built** — `exam` service is hello-world |
| 9 | Sheet scoring run (exam) | **not built** — `exam` service is hello-world |
| 10 | Revised answer key, new scoring run, and per-question explain (exam) | **not built** — `exam` service is hello-world (`results` revision diffs + web UI explain fallback are implemented) |
| 11 | Exam scenario 11 (exam) | **not built** — `exam` service is hello-world |
| 12 | Results go live at announced minute for everyone; lookups work with scoring stopped (results + web) | **partial** — `s12` + `npm run scenario -- 12 --seed 42` pass (precomputed Redis read model, 404 before `publishAt`, atomic switch at `now() >= publishAt`, candidate privacy 404, web portal served); lookups surviving `exam-api` and `admissions-api` stopped (`502` on both, `200` on `/api/results/*` and `/`) were verified externally from the host, while scores are injected via `results/__test/events` because `exam` is not built and container stop is not automated inside `runner` |
| 13 | Scenario 13 | **not built** |
| 14 | Scenario 14 | **not built** |
| 15 | Scenario 15 | **not built** |
| 16 | Unparsable sheet -> DLQ + ALERT without blocking other jobs (exam) | **not built** — `exam` service is hello-world |
| 17 | Scenario 17 | **not built** |
| 18 | Scenario 18 | **not built** |

## Invariant tests
Run via `npm test` (`vitest.config.ts` includes `tests/**/*.test.ts` and `services/**/*.test.ts`, which covers `tests/invariants/`):
- `services/results/src/normalisation.test.ts` — unit + `fast-check` property tests for population-SD normalisation, zero-SD shift fallback, half-away-from-zero rounding to 2 dp, and strict merit tie-breaking (**pass**)
- `tests/invariants/i05-normalisation-provenance.test.ts` — multi-shift normalisation, zero-SD shift, tie-breaking, invariant-5 provenance (`sheetId`, `imageKey`, `keyVersion`, `scoringRunId`, `normalisationVersion`), and data-driven `normalisation_versions` v2 (**pass**)
- `tests/invariants/i06-publication-gate.test.ts` — publication gate rejects incomplete roster, provisional keys, non-empty review queue, and missing sheets; holds scheduled publish at `publishAt` when unready (**pass**)
- `tests/invariants/i07-revisions-history.test.ts` — immutable published revisions, atomic cutoff for revision 2, candidate revision diff history, `AdmitCardInvalidated` audit trail, and outbox-relayed department/SMS/WhatsApp notifications (**pass**)
