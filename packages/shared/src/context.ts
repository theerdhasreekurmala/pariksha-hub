import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface RequestContext {
  correlationId: string;
}

export const contextStorage = new AsyncLocalStorage<RequestContext>();

/** Correlation id of the current request/job, if any. */
export function currentCorrelationId(): string | undefined {
  return contextStorage.getStore()?.correlationId;
}

/** Run `fn` with the given correlation id (generated when missing). */
export function withCorrelation<T>(correlationId: string | undefined, fn: () => T): T {
  return contextStorage.run({ correlationId: correlationId || randomUUID() }, fn);
}
