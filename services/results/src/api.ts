import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { createApp, createDb, listen, onShutdown, runMigrations } from "@ph/shared";
import * as schema from "./schema.ts";

const SERVICE = "results";
const here = path.dirname(fileURLToPath(import.meta.url));

await runMigrations(path.join(here, "../drizzle"));
const db = createDb(process.env.DATABASE_URL, schema);

const app = createApp(SERVICE, {
  health: async () => {
    await db.execute(sql`select 1`);
  },
});

app.get("/", (_req, res) => {
  res.json({ service: SERVICE, message: "hello from results-api" });
});

const server = await listen(app);
onShutdown(async () => {
  await new Promise((r) => server.close(r));
  await db.$client.end();
});
