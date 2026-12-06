import { randomUUID } from "node:crypto";
import express, { type Express } from "express";

const privatePath = /\/__(?:test|faults|hub)/i;

function blocksPath(path: string): boolean {
  try {
    return privatePath.test(decodeURIComponent(path));
  } catch {
    return true; // Malformed escape sequences are not valid request paths.
  }
}

// Wrap the gateway so this runs before shared routes such as POST /__test/clock.
export function withPublicDemo(gateway: Express): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("serviceName", gateway.get("serviceName"));
  app.use((req, res, next) => {
    if (!blocksPath(req.path)) return next();

    const incoming = req.get("x-correlation-id");
    const correlationId = incoming && incoming.length <= 128 ? incoming : randomUUID();
    res.setHeader("x-correlation-id", correlationId);
    res.status(404).json({ code: "NOT_FOUND", message: "not found", correlationId });
  });
  app.use(gateway);
  return app;
}
