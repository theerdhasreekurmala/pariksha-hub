# ParikshaHub — shared contract for every AI agent (READ FULLY BEFORE CODING)

Deadline: Sun 6 Dec 2026 23:59 IST. Feature freeze 21:50 IST. Small, working, honest > big, broken.
Three agents work in parallel. **Only edit the folders your lane owns.** Shared code changes go through the skeleton owner.

## Stack (final — do not add libraries without a one-line reason in docs/solution.md)
- Node 22, TypeScript, run with `tsx` (no build step). npm workspaces. ESM (`"type":"module"`).
- Express 5 + zod validation. PostgreSQL 17 + drizzle-orm + drizzle-kit migrations (one DB + one DB user per service).
- Redis 7 (AOF on) = BullMQ queues + results cache. **Broker = BullMQ on Redis, fed by a Postgres outbox.**
- Object storage = SeaweedFS S3 (`chrislusf/seaweedfs:4.17 server -s3`), AWS SDK v3, `forcePathStyle: true`, `requestChecksumCalculation: "WHEN_REQUIRED"`.
- pdfkit + qrcode (admit cards), jsonwebtoken (HS256), pino (logs), vitest + fast-check (tests). React + Vite (one plain page).

## Repo layout
```
packages/shared/        @ph/shared  (skeleton owner)
services/gateway/       login, reverse proxy, serves apps/web build   (skeleton owner)
services/admissions/    applications, fees, allocation, admit cards   (Lane A)
services/exam/          hub uploads, answer keys, scoring             (Lane B)
services/results/       normalisation, merit, publication, lookups    (Lane C)
simulators/             payment gateway, scan hub, sms, whatsapp, department (Lane B2)
apps/web/               React+Vite, one page per role, plain          (Lane C)
tests/scenarios/        sNN-*.test.ts  (each lane writes its own scenarios)
tools/runner/           `npm run scenario -- <n> --seed 42` + invariant SQL checks
docs/                   solution.md, openapi.yaml, events.md, operations.md
docker-compose.yml, Dockerfile (one image, many commands)
```
Each service: `src/api.ts` (HTTP), `src/worker.ts` (BullMQ workers + outbox relay), `src/schema.ts` (drizzle), `drizzle/` (migrations, applied on api start under a pg advisory lock).

## Runtime ports and env
All containers listen on 3000 internally. Only `gateway` is published: http://localhost:8080.
Gateway proxies `/api/admissions/*` → admissions-api, `/api/exam/*` → exam-api, `/api/results/*` → results-api (strips the prefix), `POST /api/login`.
Env: `DATABASE_URL`, `REDIS_URL`, `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `JWT_SECRET`, `PAYMENT_URL`, `PAYMENT_SECRET`, `TEST_MODE=1` (enables `/__test/*`), `SERVICE_NAME`.
Buckets: `photos`, `admit-cards`, `sheets`.
Demo logins (password `Demo@2026`): `candidate1..candidate5` (role candidate), `board`, `hub1`, `department1`, `reviewer`.

## @ph/shared API (skeleton owner builds this FIRST; lanes import only these)
- `createApp(serviceName)` → express app with `x-correlation-id` middleware (generate if missing), JSON errors `{code,message,correlationId}`, `GET /health`.
- `log` (pino, always includes correlationId).
- `createDb(url)` → drizzle db. `outboxTable`, `inboxTable` drizzle definitions every service includes in its schema.
- `emit(tx, type, version, data, correlationId)` → INSERT into `outbox` **inside the caller's transaction**.
- `startRelay(db, serviceName)` → loop every 200 ms: `SELECT … FROM outbox WHERE published_at IS NULL ORDER BY seq LIMIT 200 FOR UPDATE SKIP LOCKED`; for each event and each queue in `SUBSCRIPTIONS[type]`: `queue.add(type, envelope, {jobId: eventId+':'+queue})`; then set `published_at`. Crash between add and update ⇒ re-sent ⇒ consumers dedupe.
- `once(tx, eventId, consumer)` → `INSERT INTO inbox(event_id, consumer) … ON CONFLICT DO NOTHING`, returns false if already processed. Use in the SAME transaction as the effect.
- `makeQueue(name)`, `makeWorker(name, handler, {concurrency})` → attempts 5, exponential backoff 1s; on final failure copies job to queue `dlq` with error + correlationId and logs `ALERT`. Priorities: urgent = 1, bulk = 10.
- `now()` → `Date.now() + clockOffset` (offset in Redis key `clock:offsetMs`, cached 1 s). `POST /__test/clock {offsetMs}` on every service when TEST_MODE=1. **Never call Date.now() in domain code.**
- `signToken(sub, role)`, `requireRole(...roles)` middleware (sets `req.user`). Candidates may only read their own data (404 otherwise).
- `s3.put(bucket,key,bytes,type)`, `s3.get`, `s3.ensureBuckets()`.
- Envelope: `{ id: uuid, type, version, occurredAt, correlationId, data }`. Zod schema per type+version in `packages/shared/src/events.ts`. Consumers must accept v1 and v2 of a type and ignore unknown fields.

## Events (outbox → BullMQ queue per consumer)
| Type v1 | Producer | Consumer queues | data |
|---|---|---|---|
| RosterChunk | admissions | `exam.events`, `results.events` | `{runId, chunkNo, totalChunks, rows:[{candidateId, shift, centreId, seatNo, dob}]}` (≤1000 rows) |
| AdmitCardInvalidated | admissions | `results.events` | `{candidateId, cardId, reason}` |
| ScoresChunk | exam | `results.events` | `{scoringRunId, final, keyVersions:{S1,S2,S3}, chunkNo, totalChunks, rows:[{candidateId, shift, sheetId, imageKey, quarterPoints, correct, wrong, blank}]}` |
| ScoringRunCompleted | exam | `results.events` | `{scoringRunId, final, keyVersions, totalChunks, sheetCount, pendingReview}` |
| ResultRevisionPublished | results | `results.notify` | `{revision, reason, publishAt, changedCandidates}` |
Work queues: `admissions.allocation`, `admissions.cards`, `exam.ingest`, `exam.scoring`, `results.notify`, `dlq`.

## Domain rules (decided — copy into docs/solution.md "Conflicts and decisions")
- Marks in integer quarter-points: correct +4, wrong −1, blank 0. Dropped question: everyone +4 (incl. blank). Multiple correct: any accepted option = correct.
- Normalised = (raw − shiftMean)/shiftSD × overallSD + overallMean, population SD, raw in points, round half away from zero to 2 dp. Zero-SD shift ⇒ overall mean. Normalisation is versioned data (`normalisation_versions` table), not code.
- Merit: normalised desc, wrong asc, dob asc, candidateId asc.
- Publication gate: every expected sheet scored with the FINAL key for all shifts, review queue empty, roster complete. If not ready at the announced minute ⇒ **do not publish** (correctness beats punctuality). Results are precomputed into Redis before `publishAt`; lookup returns 404 until `now() >= publishAt`, then everyone sees the same revision.
- Published revisions are immutable rows `(revision, candidateId, …, reason)`. A correction = new revision number + reason.
- Payment: one order per application, id `fee-<applicationId>`. Ledger row unique `(application_id, kind)`. Callback HMAC-verified; settled status never goes back; disagreement between callback and status query ⇒ stay pending, reconcile job re-queries. Waiver ⇒ no order at all.
- Allocation: deterministic, no randomness. Order: preference round (1,2,3) → application time → candidateId. Accessible (ground-floor/scribe) seats assigned to candidates needing them first. Seat row unique `(centre_id, shift, seat_no)` and unique `(run_id, candidate_id)` ⇒ DB enforces invariants 2–3. Run stores SHA-256 digest of sorted rows; rerun must match.
- Admit cards: one job per chunk of 500 candidates, jobId `cards:<runId>:<chunk>`; card row unique `(candidate_id, version)`; object key `admit-cards/<candidateId>/v<version>.pdf`; idempotent so a killed worker's chunk simply reruns. Photo change ⇒ new version, priority 1 job. Old versions `status=invalid`; public `GET /verify/:cardId` shows only valid/invalid, centre, shift, masked name.
- Sheet "image" (simulated): JSON bytes `{candidateId, shift, answers:"150 chars of A|B|C|D|-|?"}`, stored at `sheets/<sha256>`. `?` = unreadable ⇒ manual review. Unparsable ⇒ DLQ + ALERT, never blocks other jobs. Sheet row unique `(sha256)` and `(candidate_id, exam)`; score row unique `(sheet_id, scoring_run_id)`.
- Hub upload: `POST /hub/batches` manifest (batchId, sheets[{sheetNo, sha256}]) idempotent; `PUT /hub/batches/:batchId/sheets/:sheetNo` raw bytes, sha256 verified, re-upload = 200 no-op; `GET /hub/batches/:batchId` → `{received, missing}` so a hub resumes.
- Every mark row stores sheetId, imageKey, keyVersion, scoringRunId, normalisationVersion (invariant 5).

## Scope by lane (in priority order; stop at freeze)
- **Skeleton (first ~40 min):** shared package, gateway, compose (postgres with init script creating DBs/users `admissions exam results sim`, redis, seaweed, 3 apis, 3 workers, gateway, simulators, runner profile `tools`), Dockerfile, root scripts, runner CLI shell, hello-world api+worker per service that passes `docker compose up --build -d --wait`.
- **Lane A admissions:** `POST /__test/seed {applicants, centres, seed}`; applications; S1 payment; S2 allocation (test 20k default, `--size 900000` optional); S4 admit cards + kill test; then S5, S3.
- **Lane B exam:** keys `POST /keys` (immutable per shift+version); S7 hub upload/resume/duplicate; scoring worker; S10 revised key → new scoring run, per-question diff endpoint `GET /candidates/:id/explain?from=&to=`; then S16, S8, S11.
- **Lane B2 simulators:** payment `POST /orders`, `GET /orders/:id`, fault switches `PUT /__faults/orders/:id {timeout, duplicateCallback, lateCallbackMs}`; hub generator `POST /__hub/run {sheets, seed, breakAfter, duplicate}`; sms (100/s, 2% silent drop), whatsapp (late receipts), department (down switch).
- **Lane C results + web:** consume chunks (idempotent), normalisation, merit, publication gate, Redis read model, lookups that work with exam/admissions stopped (S12), revision history; web page: login, my admit card status, my result + why it changed.

## Definition of done for any scenario
A vitest file `tests/scenarios/sNN-*.test.ts` that runs against the live compose stack AND `npm run scenario -- NN --seed 42` passes, then runner invariant checks pass. Update the scenario table in docs/solution.md honestly (pass / partial / not built).

## Git
Small commits with real messages (`admissions: idempotent payment callback`). Never commit `.env`, secrets, `node_modules`. Do not rewrite history.
