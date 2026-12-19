import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

import { quoted, table } from "./0001-initial.ts";

const STATEMENTS: readonly string[] = [
  // What sidecars still call by a name that a person took away (spec §3.1). Without a target it is
  // a tag that the person removed.
  table(
    "former_names",
    `entity TEXT NOT NULL CHECK (entity IN (${quoted(["collection", "tag", "license"])})),
    name_key TEXT NOT NULL, target_id TEXT`,
    "UNIQUE (entity, name_key)",
  ),
  // Earlier versions kept a collection after its last pack had left it.
  `DELETE FROM collections
    WHERE id NOT IN (SELECT collection_id FROM packs WHERE collection_id IS NOT NULL)`,
  // The index of words is many sorted parts, and SQLite joins them while it writes. For a large
  // library that can take it seconds in one statement, so `tidyWords` does it in small steps
  // instead (AC-D12). The database keeps both settings. The second is the highest one there is.
  "INSERT INTO assets_fts (assets_fts, rank) VALUES ('automerge', 0)",
  "INSERT INTO assets_fts (assets_fts, rank) VALUES ('crisismerge', 1999)",
];

async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of STATEMENTS) {
    await sql.raw(statement).execute(db);
  }
}

async function down(): Promise<void> {
  throw new Error("The migration for editing cannot be reversed.");
}

export const editingMigration: Migration = { up, down };
