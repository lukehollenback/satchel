import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

import { quoted, table } from "./0001-initial.ts";

const OUTCOMES = quoted(["written", "unchanged", "left_out"]);

const STATEMENTS: readonly string[] = [
  // When the last sidecar claimed what only a person can say, and was not trusted (spec §6.4).
  "ALTER TABLE archives ADD COLUMN sidecar_claims_at TEXT",
  // The content that an export is about to put there, so that a kill cannot hide whose it is.
  "ALTER TABLE archives ADD COLUMN sidecar_writing TEXT",

  // Only the last export is kept. `part` counts how often it gave way to other work.
  table("sidecar_exports", "started_at TEXT NOT NULL, finished_at TEXT, part INTEGER NOT NULL"),
  table(
    "sidecar_export_packs",
    `pack_id TEXT NOT NULL UNIQUE REFERENCES packs(id),
    outcome TEXT CHECK (outcome IN (${OUTCOMES})), reason TEXT`,
  ),
];

async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of STATEMENTS) {
    await sql.raw(statement).execute(db);
  }
}

async function down(): Promise<void> {
  throw new Error("The migration for backups cannot be reversed.");
}

export const backupMigration: Migration = { up, down };
