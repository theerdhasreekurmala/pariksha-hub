import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { createApp, createDb, listen, log, onShutdown, runMigrations, s3 } from "@ph/shared";
import * as schema from "./schema.ts";

const SERVICE = "admissions";
const here = path.dirname(fileURLToPath(import.meta.url));

await runMigrations(path.join(here, "../drizzle"));
const db = createDb(process.env.DATABASE_URL, schema);

// admissions owns bucket creation (idempotent); retry while SeaweedFS finishes starting.
for (let attempt = 1; ; attempt++) {
  try {
    await s3.ensureBuckets();
    break;
  } catch (err) {
    if (attempt >= 30) throw err;
    log.warn({ err, attempt }, "s3 not ready, retrying");
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const app = createApp(SERVICE, {
  health: async () => {
    await db.execute(sql`select 1`);
  },
});

app.get("/", (_req, res) => {
  res.json({ service: SERVICE, message: "hello from admissions-api" });
});

const server = await listen(app);
onShutdown(async () => {
  await new Promise((r) => server.close(r));
  await db.$client.end();
});
