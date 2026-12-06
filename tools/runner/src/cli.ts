/**
 * Scenario runner: `npm run scenario -- <NN> [--seed 42] [--size N] [--skip-invariants] [--local]`
 * On the host it re-runs itself in the `runner` compose container unless --local is given.
 *  1. finds tests/scenarios/s<NN>-*.test.ts and runs it with vitest against the live stack
 *  2. runs the invariant SQL checks in ./invariants.ts
 * Exit code 0 only if both pass.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { INVARIANTS, dbUrl } from "./invariants.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const scenariosDir = path.join(root, "tests", "scenarios");

function usage(code = 1): never {
  console.log("usage: npm run scenario -- <NN> [--seed 42] [--size N] [--skip-invariants] [--local]");
  process.exit(code);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    seed: { type: "string", default: "42" },
    size: { type: "string" },
    "skip-invariants": { type: "boolean", default: false },
    local: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) usage(0);
const raw = positionals[0];
if (!raw || !/^\d{1,2}$/.test(raw)) usage();
const nn = raw.padStart(2, "0");

function findScenario(): string | undefined {
  let files: string[] = [];
  try {
    files = readdirSync(scenariosDir);
  } catch {
    return undefined;
  }
  const match = files.find((f) => f.startsWith(`s${nn}-`) && f.endsWith(".test.ts"));
  return match && path.join(scenariosDir, match);
}

function runVitest(file: string): boolean {
  const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
  const env = {
    ...process.env,
    SEED: values.seed,
    ...(values.size ? { SIZE: values.size } : {}),
    GATEWAY_URL: process.env.GATEWAY_URL ?? "http://localhost:8080",
  };
  console.log(`\n▶ scenario ${nn}: ${path.relative(root, file)} (seed ${values.seed}${values.size ? `, size ${values.size}` : ""})`);
  const res = spawnSync(process.execPath, [vitest, "run", path.relative(root, file)], {
    cwd: root,
    env,
    stdio: "inherit",
  });
  return res.status === 0;
}

async function runInvariants(): Promise<boolean> {
  console.log(`\n▶ invariants (${INVARIANTS.length})`);
  let ok = true;
  const clients = new Map<string, pg.Client>();
  try {
    for (const inv of INVARIANTS) {
      let client = clients.get(inv.db);
      if (!client) {
        client = new pg.Client({ connectionString: dbUrl(inv.db) });
        client.on("error", (err) => console.error(`  db ${inv.db} connection error: ${err.message}`));
        await client.connect();
        clients.set(inv.db, client);
      }
      try {
        const { rows } = await client.query(inv.sql);
        if (rows.length === 0) {
          console.log(`  ✓ [${inv.db}] ${inv.name}`);
        } else {
          ok = false;
          console.log(`  ✗ [${inv.db}] ${inv.name}: ${rows.length} violation(s)`, rows.slice(0, 5));
        }
      } catch (err) {
        ok = false;
        console.log(`  ✗ [${inv.db}] ${inv.name}: ${(err as Error).message}`);
      }
    }
  } finally {
    await Promise.allSettled([...clients.values()].map((c) => c.end()));
  }
  return ok;
}

// On the host only the gateway is published, so delegate to the `runner` container
// (compose profile `tools`), which can reach every service DB. --local skips that.
if (process.env.RUNNER_IN_DOCKER !== "1" && !values.local) {
  const args = ["compose", "--profile", "tools", "run", "--rm", "runner", ...process.argv.slice(2)];
  console.log(`delegating to container: docker ${args.join(" ")}`);
  const res = spawnSync("docker", args, { cwd: root, stdio: "inherit" });
  process.exit(res.status ?? 1);
}

const file = findScenario();
if (!file) {
  console.error(`scenario ${nn} not found (expected tests/scenarios/s${nn}-*.test.ts)`);
  process.exit(2);
}

const testsOk = runVitest(file);
let invariantsOk = true;
if (!values["skip-invariants"]) {
  try {
    invariantsOk = await runInvariants();
  } catch (err) {
    invariantsOk = false;
    console.error(`invariant checks could not run: ${(err as Error).message}`);
  }
}

console.log(`\nscenario ${nn}: tests ${testsOk ? "PASS" : "FAIL"}, invariants ${invariantsOk ? "PASS" : "FAIL"}`);
process.exit(testsOk && invariantsOk ? 0 : 1);
