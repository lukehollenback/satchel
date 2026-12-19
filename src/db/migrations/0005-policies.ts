import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

// The helper comes from the frozen migration, so nobody changes it under this one either.
import { table } from "./0001-initial.ts";

const STATEMENTS: readonly string[] = [
  table(
    "policies",
    `name TEXT NOT NULL, rules TEXT NOT NULL,
    allow_unconfirmed INTEGER NOT NULL CHECK (allow_unconfirmed IN (0, 1)),
    is_default INTEGER NOT NULL CHECK (is_default IN (0, 1))`,
  ),
  // There can never be two (AC-L33).
  "CREATE UNIQUE INDEX policies_default ON policies (is_default) WHERE is_default = 1",

  // The result of a policy follows from the license that applies and its state, so both are in the
  // index that counts matches. The next start fills the column, because it builds the rows again.
  "ALTER TABLE asset_search ADD COLUMN license_id TEXT",
  "DROP INDEX asset_search_facets",
  `CREATE INDEX asset_search_facets
    ON asset_search (pack_id, kind, license_state, license_id, status, row_no)`,
];

async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of STATEMENTS) {
    await sql.raw(statement).execute(db);
  }
}

async function down(): Promise<void> {
  throw new Error("The migration for policies cannot be reversed.");
}

export const policiesMigration: Migration = { up, down };
