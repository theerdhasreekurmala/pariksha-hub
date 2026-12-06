import { pino } from "pino";
import { currentCorrelationId } from "./context.ts";

/** pino logger; every line carries the service name and the current correlationId. */
export const log = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: process.env.SERVICE_NAME ?? "unknown" },
  mixin() {
    const correlationId = currentCorrelationId();
    return correlationId ? { correlationId } : {};
  },
});
