import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { clockState, setClockOffset } from "./clock.ts";
import { contextStorage, currentCorrelationId } from "./context.ts";
import { HttpError } from "./errors.ts";
import { log } from "./log.ts";

export const CORRELATION_HEADER = "x-correlation-id";

export interface CreateAppOptions {
  /** Install express.json() for every route (default true). The gateway turns it off to stream proxied bodies. */
  json?: boolean;
  /** Extra readiness check for GET /health; throw to report 503. */
  health?: () => Promise<Record<string, unknown> | void>;
}

/**
 * Express app with x-correlation-id handling, JSON bodies, GET /health and, when
 * TEST_MODE=1, POST /__test/clock. Register routes, then call `listen(app)`.
 */
export function createApp(serviceName: string, opts: CreateAppOptions = {}): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("serviceName", serviceName);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const incoming = req.get(CORRELATION_HEADER);
    const correlationId = incoming && incoming.length <= 128 ? incoming : randomUUID();
    req.headers[CORRELATION_HEADER] = correlationId;
    res.setHeader(CORRELATION_HEADER, correlationId);
    contextStorage.run({ correlationId }, () => next());
  });

  if (opts.json !== false) app.use(express.json({ limit: "20mb" }));

  app.get("/health", async (_req, res) => {
    try {
      const extra = (await opts.health?.()) ?? {};
      res.json({ status: "ok", service: serviceName, ...extra });
    } catch (err) {
      log.warn({ err }, "health check failed");
      res.status(503).json({
        code: "UNHEALTHY",
        message: err instanceof Error ? err.message : String(err),
        correlationId: currentCorrelationId(),
      });
    }
  });

  if (process.env.TEST_MODE === "1") {
    app.post("/__test/clock", express.json(), async (req, res) => {
      const { offsetMs } = z.object({ offsetMs: z.number().finite() }).parse(req.body);
      await setClockOffset(offsetMs);
      res.json(clockState());
    });
  }

  return app;
}

function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  const correlationId = currentCorrelationId();
  if (res.headersSent) {
    log.error({ err }, "error after headers sent");
    return;
  }
  if (err instanceof HttpError) {
    return res.status(err.status).json({ code: err.code, message: err.message, correlationId, details: err.details });
  }
  if (err instanceof z.ZodError) {
    return res.status(400).json({ code: "VALIDATION", message: "invalid request", correlationId, details: err.issues });
  }
  const e = err as { type?: string; status?: number; message?: string };
  if (e?.type === "entity.parse.failed") {
    return res.status(400).json({ code: "BAD_JSON", message: "request body is not valid JSON", correlationId });
  }
  if (e?.type === "entity.too.large") {
    return res.status(413).json({ code: "TOO_LARGE", message: "request body too large", correlationId });
  }
  log.error({ err }, "unhandled error");
  res.status(500).json({ code: "INTERNAL", message: "internal error", correlationId });
}

/** Attach the 404 + JSON error handlers (must come after routes) and listen. */
export function listen(app: Express, port: number = Number(process.env.PORT ?? 3000)): Promise<Server> {
  app.use((req: Request, _res: Response, next: NextFunction) =>
    next(new HttpError(404, "NOT_FOUND", `no route for ${req.method} ${req.path}`)),
  );
  app.use(errorHandler);
  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      log.info({ port, service: app.get("serviceName") }, "listening");
      resolve(server);
    });
  });
}

/** Run `fn` on SIGTERM/SIGINT, then exit. */
export function onShutdown(fn: () => Promise<unknown>): void {
  let done = false;
  const handler = async (signal: string) => {
    if (done) return;
    done = true;
    log.info({ signal }, "shutting down");
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      await fn();
    } catch (err) {
      log.error({ err }, "shutdown error");
    }
    process.exit(0);
  };
  process.on("SIGTERM", handler);
  process.on("SIGINT", handler);
}
