# Event contracts

Each event is wrapped in `{id, type, version, occurredAt, correlationId, data}`. `id` is a UUID, `version` is a positive integer, and `occurredAt` is an ISO timestamp. `correlationId` ties the event to its originating request or job. The executable schemas and queue names are defined in [packages/shared/src/events.ts](../packages/shared/src/events.ts).

## Event types

| Type (v1) | Producer | Consumer queues | `data` |
| --- | --- | --- | --- |
| `RosterChunk` | Admissions | `exam.events`, `results.events` | `{runId, chunkNo, totalChunks, rows: [{candidateId, shift, centreId, seatNo, dob}]}`. At most 1,000 rows per chunk. |
| `AdmitCardInvalidated` | Admissions | `results.events` | `{candidateId, cardId, reason}` |
| `ScoresChunk` | Exam | `results.events` | `{scoringRunId, final, keyVersions, chunkNo, totalChunks, rows: [{candidateId, shift, sheetId, imageKey, quarterPoints, correct, wrong, blank}]}` |
| `ScoringRunCompleted` | Exam | `results.events` | `{scoringRunId, final, keyVersions, totalChunks, sheetCount, pendingReview}` |
| `ResultRevisionPublished` | Results | `results.notify` | `{revision, reason, publishAt, changedCandidates}`. `changedCandidates` is an array of candidate IDs. |

Chunk numbers are zero-based. `keyVersions` maps `S1`, `S2`, and `S3` to integer key versions. Scores use integer quarter-points. A completed scoring run can contain zero chunks. Consumers accept v1 and v2 payloads and ignore unknown fields. Both versions currently use the same schemas.

## Delivery and retries

The producer inserts an outbox row in the same Postgres transaction as the domain write. The relay polls approximately every 200 ms, locks up to 200 unpublished rows using `FOR UPDATE SKIP LOCKED`, and adds a job to each subscribed BullMQ queue on Redis. It marks an outbox row published after all sends succeed.

A crash between enqueue and the update can replay an event. The relay uses a stable job ID for each event and queue. Each consumer also records `(event_id, consumer)` in its inbox in the same transaction as its domain changes. Consumers use chunk and run IDs to assemble data, since parallel delivery can change the order in which chunks finish.

Work queues are `admissions.allocation`, `admissions.cards`, `exam.ingest`, `exam.scoring`, and `results.notify`. Shared workers default to five attempts with exponential backoff starting at one second. Exhausted jobs go to `dlq` with their error and correlation ID and produce an `ALERT` log. Urgent jobs have priority `1` and bulk jobs have priority `10`.
