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
