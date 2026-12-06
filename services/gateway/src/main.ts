import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { HttpError, createApp, listen, log, onShutdown, signToken, type Role } from "@ph/shared";
import { withPublicDemo } from "./public-demo.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

// Demo accounts (AGENTS.md). Password is the same for all of them.
const DEMO_PASSWORD = "Demo@2026";
const DEMO_USERS: Record<string, Role> = {
  candidate1: "candidate",
  candidate2: "candidate",
  candidate3: "candidate",
  candidate4: "candidate",
  candidate5: "candidate",
  board: "board",
  hub1: "hub",
  department1: "department",
  reviewer: "reviewer",
};

const UPSTREAMS: Record<string, string> = {
  admissions: process.env.ADMISSIONS_URL ?? "http://admissions-api:3000",
  exam: process.env.EXAM_URL ?? "http://exam-api:3000",
  results: process.env.RESULTS_URL ?? "http://results-api:3000",
};

// Proxied bodies must stream untouched, so no global JSON parser.
const app = createApp("gateway", { json: false });

function passwordMatches(given: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(DEMO_PASSWORD);
  return a.length === b.length && timingSafeEqual(a, b);
}

app.post("/api/login", express.json(), (req, res) => {
  const { username, password } = z.object({ username: z.string(), password: z.string() }).parse(req.body);
  const role = Object.hasOwn(DEMO_USERS, username) ? DEMO_USERS[username] : undefined;
  if (!role || !passwordMatches(password)) {
    throw new HttpError(401, "INVALID_CREDENTIALS", "invalid username or password");
  }
  res.json({ token: signToken(username, role), role, sub: username });
});

/** Stream the request to `base` + the path below the mount point (prefix stripped). */
function proxyTo(name: string, base: string) {
  const target = new URL(base);
  return (req: Request, res: Response, next: NextFunction) => {
    const upstream = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url, // already relative to the mount point
        headers: { ...req.headers, host: target.host, "x-forwarded-prefix": `/api/${name}` },
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      log.warn({ err: err.message, upstream: name }, "upstream request failed");
      if (!res.headersSent) next(new HttpError(502, "UPSTREAM_UNAVAILABLE", `${name} service unavailable`));
      else res.destroy(err);
    });
    req.pipe(upstream);
  };
}

for (const [name, base] of Object.entries(UPSTREAMS)) {
  app.use(`/api/${name}`, proxyTo(name, base));
}

// Serve the web build (apps/web/dist) when it exists, with SPA fallback.
const webDist = path.resolve(here, "../../../apps/web/dist");
if (existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get(/^\/(?!api\/|__test\/|health$).*/, (_req, res) => res.sendFile(path.join(webDist, "index.html")));
  log.info({ webDist }, "serving web build");
}

const server = await listen(process.env.PUBLIC_DEMO === "1" ? withPublicDemo(app) : app);
onShutdown(() => new Promise((r) => server.close(r)));
