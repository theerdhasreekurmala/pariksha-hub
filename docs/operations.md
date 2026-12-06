# ParikshaHub — operations

## Result-day and admit-card throughput arithmetic

| Workload | Volume & window | Required average rate | Operational implication |
|---|---|---|---|
| Result-day lookups | 20 lakh (2,000,000) lookups / 1 hour | `2,000,000 / 3,600` ≈ **556/s** average | Results are precomputed into Redis (`results:rev:<R>:candidates`, `results:rev:<R>:merit`) ahead of `publishAt`, so lookups stay sub-millisecond and completely isolated from `admissions` and `exam` (and survive peak bursts above average). |
| Result-day notifications | 9 lakh (900,000) notifications / 30 min | `900,000 / 1,800` = **500/s** | SMS is capped at **100/s**, so SMS alone takes `900,000 / 100 = 9,000 s` = **2.5 hours**. WhatsApp must run in parallel (outbox-driven via `results.notify`, with SMS paced within the 100/s limit + `429 Retry-After` backoff and idempotent delivery rows so retries never double-send). |
| Admit-card downloads | 9 lakh (900,000) downloads / 48 hours | `900,000 / (48 × 3,600)` ≈ **5.2/s** average | Admit-card PDFs are pre-generated asynchronously in SeaweedFS S3 (`admit-cards/<candidateId>/v<version>.pdf`), so candidate downloads stream pre-rendered bytes rather than generating PDFs on demand. |

## Load test

`tools/load` runs a result-lookup load test: `GET /api/results/me` through the gateway, logged in as `candidate1..candidate5` (tokens rotate per request). Each client is a closed loop: it sends a request, waits for the answer, then sends the next one. The test runs 1, 8, 32 and 64 concurrent clients for 20 s each and reports requests/s, p50/p95/p99/max latency and an error count.

```
npm run load                                   # http://localhost:8080, levels 1,8,32,64, 20 s each
npm run load -- --levels 8,32 --seconds 10 --url http://localhost:8080 [--json]
# from inside the compose network (bypasses Docker Desktop's host port forwarding):
MSYS_NO_PATHCONV=1 docker compose --profile tools run --rm --no-deps -v "$(pwd -W)/tools/load:/app/tools/load" \
  --entrypoint node runner --import tsx tools/load/src/load.ts --url http://gateway:3000
```

**errors** counts HTTP 5xx, network failures and timeouts. Each request has a 10 s timeout. Any other status is a valid lookup answer.

**Caveat:** every response in these runs was `404 NOT_FOUND "candidate result not found"`. A revision is published, but the demo candidates `candidate1..5` have no row in it. Each request still exercises the full path the real result-day lookup takes:
- gateway JWT pass-through and proxy;
- results-api auth;
- the Redis lookup of the visible revision and the candidate key.

The only thing these runs skip is serialising a found result.

**Setup:** Windows 11 host, Docker Desktop (WSL2 VM with 3.7 GiB RAM), full compose stack running, one gateway and one results-api container, no tuning, measured on 6 Dec 2026.

### Run 1 — host → localhost:8080, 20 s per level

| clients | requests | req/s | p50 ms | p95 ms | p99 ms | max ms | errors |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1,411 | 70.5 | 15.4 | 17.6 | 20.8 | 40.0 | 0 |
| 8 | 13,533 | 675.9 | 10.1 | 23.3 | 33.7 | 76.5 | 0 |
| 32 | 9,472 | 357.1 | 54.3 | 144.0 | 231.0 | 10,017.4 | 8 (timeouts) |
| 64 | 12,844 | 525.6 | 72.7 | 180.0 | 308.3 | 10,014.0 | 24 (timeouts) |

### Run 2 — host → localhost:8080, 20 s per level (repeat)

| clients | requests | req/s | p50 ms | p95 ms | p99 ms | max ms | errors |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1,274 | 63.7 | 15.3 | 26.2 | 46.1 | 184.5 | 0 |
| 8 | 15,590 | 779.1 | 8.6 | 19.6 | 33.0 | 396.5 | 0 |
| 32 | 15,933 | 537.7 | 29.3 | 69.3 | 111.2 | 10,019.6 | 10 (timeouts) |
| 64 | 13,246 | 446.7 | 34.2 | 118.0 | 528.1 | 10,014.9 | 78 (timeouts) |

### Run 3 — inside the compose network (runner container → gateway:3000), 10 s per level

| clients | requests | req/s | p50 ms | p95 ms | p99 ms | max ms | errors |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 8 | 7,658 | 765.0 | 8.5 | 22.0 | 32.3 | 152.0 | 0 |
| 32 | 13,502 | 1,347.3 | 20.5 | 43.7 | 67.9 | 204.0 | 0 |
| 64 | 11,710 | 1,167.1 | 46.0 | 108.2 | 141.0 | 184.7 | 0 |

### Where latency starts climbing

**From the host, latency climbs between 8 and 32 clients.** Throughput peaks at 8 clients (≈680–780 req/s, p50 ≈9–10 ms, p99 ≈34 ms). At 32 clients:
- p50 rises 3–5× to 29–54 ms;
- p99 rises to 111–231 ms;
- requests/s falls instead of rising.

64 clients makes it worse: p99 reaches 300–530 ms and a few requests hit the 10 s timeout.

**Inside the compose network the stack saturates at about 32 clients.** Throughput peaks there at ≈1,350 req/s with 0 errors and a p99 of 68 ms. From 32 to 64 clients, p50/p95/p99 roughly double while requests/s drops, so the extra clients are only queueing.

**The timeouts come from the host path, not the services.** They appear only through Docker Desktop's Windows port forwarding (localhost:8080) and never in-network.

**What this means for result day.** The ≈556/s average required (see the arithmetic above) is met:
- by one gateway and one results-api container on a laptop VM, in-network at 8–64 clients;
- through the host port at 8 clients.

It is not met through the host port at 32–64 clients (447–538 req/s). The production plan therefore relies on horizontal scaling: results-api is stateless and reads from Redis, so more gateway and results-api replicas behind a load balancer add capacity. This was not measured here.
