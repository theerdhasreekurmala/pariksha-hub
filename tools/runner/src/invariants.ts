/**
 * Invariant checks run after every scenario. Each `sql` must return the VIOLATING
 * rows: zero rows = pass. Lanes append their checks here (keep them read-only).
 */
export type ServiceDb = "admissions" | "exam" | "results";

export interface Invariant {
  name: string;
  db: ServiceDb;
  sql: string;
}

export const INVARIANTS: Invariant[] = [
  {
    name: "outbox: no event older than 60s left unpublished",
    db: "admissions",
    sql: `select seq from outbox where published_at is null and occurred_at < now() - interval '60 seconds' limit 10`,
  },
  {
    name: "outbox: no event older than 60s left unpublished",
    db: "exam",
    sql: `select seq from outbox where published_at is null and occurred_at < now() - interval '60 seconds' limit 10`,
  },
  {
    name: "outbox: no event older than 60s left unpublished",
    db: "results",
    sql: `select seq from outbox where published_at is null and occurred_at < now() - interval '60 seconds' limit 10`,
  },
];

/** Connection string per service DB; overridable for running from the host. */
export function dbUrl(db: ServiceDb): string {
  const env = process.env[`${db.toUpperCase()}_DATABASE_URL`];
  const host = process.env.PGHOST_RUNNER ?? "postgres";
  return env ?? `postgres://${db}:${db}@${host}:5432/${db}`;
}
