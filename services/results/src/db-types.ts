import type { createDb } from "@ph/shared";
import type * as schema from "./schema.ts";

export type Db = ReturnType<typeof createDb<typeof schema>>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
