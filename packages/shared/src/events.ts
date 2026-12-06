import { z } from "zod";

/** Consumer queues (one per consuming service) and work queues. */
export const QUEUES = {
  examEvents: "exam.events",
  resultsEvents: "results.events",
  resultsNotify: "results.notify",
  admissionsAllocation: "admissions.allocation",
  admissionsCards: "admissions.cards",
  examIngest: "exam.ingest",
  examScoring: "exam.scoring",
  dlq: "dlq",
} as const;

export const envelopeSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  version: z.number().int().positive(),
  occurredAt: z.string(),
  correlationId: z.string(),
  data: z.unknown(),
});
export type Envelope<T = unknown> = Omit<z.infer<typeof envelopeSchema>, "data"> & { data: T };

const shift = z.string();
const keyVersions = z.record(z.string(), z.number().int());

export const RosterChunkV1 = z.object({
  runId: z.string(),
  chunkNo: z.number().int().nonnegative(),
  totalChunks: z.number().int().positive(),
  rows: z
    .array(
      z.object({
        candidateId: z.string(),
        shift,
        centreId: z.string(),
        seatNo: z.union([z.string(), z.number()]),
        dob: z.string(),
      }),
    )
    .max(1000),
});

export const AdmitCardInvalidatedV1 = z.object({
  candidateId: z.string(),
  cardId: z.string(),
  reason: z.string(),
});

export const ScoresChunkV1 = z.object({
  scoringRunId: z.string(),
  final: z.boolean(),
  keyVersions,
  chunkNo: z.number().int().nonnegative(),
  totalChunks: z.number().int().positive(),
  rows: z.array(
    z.object({
      candidateId: z.string(),
      shift,
      sheetId: z.string(),
      imageKey: z.string(),
      quarterPoints: z.number().int(),
      correct: z.number().int(),
      wrong: z.number().int(),
      blank: z.number().int(),
    }),
  ),
});

export const ScoringRunCompletedV1 = z.object({
  scoringRunId: z.string(),
  final: z.boolean(),
  keyVersions,
  totalChunks: z.number().int().nonnegative(),
  sheetCount: z.number().int().nonnegative(),
  pendingReview: z.number().int().nonnegative(),
});

export const ResultRevisionPublishedV1 = z.object({
  revision: z.number().int().positive(),
  reason: z.string(),
  publishAt: z.string(),
  changedCandidates: z.array(z.string()),
});

/**
 * Schema registry by type and version. Object schemas strip unknown fields, so
 * consumers ignore fields they do not know. v2 = v1 until a lane defines a real v2.
 */
export const EVENT_SCHEMAS = {
  RosterChunk: { 1: RosterChunkV1, 2: RosterChunkV1 },
  AdmitCardInvalidated: { 1: AdmitCardInvalidatedV1, 2: AdmitCardInvalidatedV1 },
  ScoresChunk: { 1: ScoresChunkV1, 2: ScoresChunkV1 },
  ScoringRunCompleted: { 1: ScoringRunCompletedV1, 2: ScoringRunCompletedV1 },
  ResultRevisionPublished: { 1: ResultRevisionPublishedV1, 2: ResultRevisionPublishedV1 },
} as const satisfies Record<string, Record<number, z.ZodType>>;

export type EventType = keyof typeof EVENT_SCHEMAS;
export type EventData<T extends EventType> = z.infer<(typeof EVENT_SCHEMAS)[T][1]>;

/** Which consumer queues receive each event type (the outbox relay fans out). */
export const SUBSCRIPTIONS: Record<EventType, readonly string[]> = {
  RosterChunk: [QUEUES.examEvents, QUEUES.resultsEvents],
  AdmitCardInvalidated: [QUEUES.resultsEvents],
  ScoresChunk: [QUEUES.resultsEvents],
  ScoringRunCompleted: [QUEUES.resultsEvents],
  ResultRevisionPublished: [QUEUES.resultsNotify],
};

export function isEventType(type: string): type is EventType {
  return Object.hasOwn(EVENT_SCHEMAS, type);
}

function schemaFor(type: string, version: number): z.ZodType {
  if (!isEventType(type)) throw new Error(`unknown event type ${type}`);
  const versions = EVENT_SCHEMAS[type] as Record<number, z.ZodType>;
  const schema = versions[version];
  if (!schema) throw new Error(`unsupported version ${version} of ${type}`);
  return schema;
}

/** Validate `data` for a type+version (used by emit before writing to the outbox). */
export function validateEventData<T extends EventType>(type: T, version: number, data: unknown): EventData<T> {
  return schemaFor(type, version).parse(data) as EventData<T>;
}

/** Parse an incoming envelope; throws on unknown type/version or invalid data. */
export function parseEvent(raw: unknown): Envelope {
  const env = envelopeSchema.parse(raw);
  return { ...env, data: schemaFor(env.type, env.version).parse(env.data) };
}
