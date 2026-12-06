# ParikshaHub — operations

## Result-day and admit-card throughput arithmetic

| Workload | Volume & window | Required average rate | Operational implication |
|---|---|---|---|
| Result-day lookups | 20 lakh (2,000,000) lookups / 1 hour | `2,000,000 / 3,600` ≈ **556/s** average | Results are precomputed into Redis (`results:rev:<R>:candidates`, `results:rev:<R>:merit`) ahead of `publishAt`, so lookups stay sub-millisecond and completely isolated from `admissions` and `exam` (and survive peak bursts above average). |
| Result-day notifications | 9 lakh (900,000) notifications / 30 min | `900,000 / 1,800` = **500/s** | SMS is capped at **100/s**, so SMS alone takes `900,000 / 100 = 9,000 s` = **2.5 hours**. WhatsApp must run in parallel (outbox-driven via `results.notify`, with SMS paced within the 100/s limit + `429 Retry-After` backoff and idempotent delivery rows so retries never double-send). |
| Admit-card downloads | 9 lakh (900,000) downloads / 48 hours | `900,000 / (48 × 3,600)` ≈ **5.2/s** average | Admit-card PDFs are pre-generated asynchronously in SeaweedFS S3 (`admit-cards/<candidateId>/v<version>.pdf`), so candidate downloads stream pre-rendered bytes rather than generating PDFs on demand. |
