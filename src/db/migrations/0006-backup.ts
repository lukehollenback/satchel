import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

import { quoted, table } from "./0001-initial.ts";

const TRUSTS = quoted(["unknown", "none", "lost", "settled", "written"]);
const OUTCOMES = quoted(["written", "unchanged", "left_out"]);

const STATEMENTS: readonly string[] = [
  // What is known about the claims of the applied sidecar (spec §6.4). Nobody wrote that down before.
  `ALTER TABLE archives ADD COLUMN sidecar_trust TEXT CHECK (sidecar_trust IN (${TRUSTS}))`,
  "UPDATE archives SET sidecar_trust = 'unknown' WHERE sidecar_sha256 IS NOT NULL",
  // When it claimed what only a person can say, and was not trusted.
  "ALTER TABLE archives ADD COLUMN sidecar_claims_at TEXT",
  // The content that an export is about to put there, so that a kill cannot hide whose it is.
  "ALTER TABLE archives ADD COLUMN sidecar_writing TEXT",
  // Where it is until it has its name.
  "ALTER TABLE archives ADD COLUMN sidecar_hidden TEXT",
  // What it replaces, so that a file that a kill left is known for that or for a later save.
  "ALTER TABLE archives ADD COLUMN sidecar_replaced TEXT",

  // Only the last export is kept. `part` counts how often it gave way to other work.
  table("sidecar_exports", "started_at TEXT NOT NULL, finished_at TEXT, part INTEGER NOT NULL"),
  table(
    "sidecar_export_packs",
    `pack_id TEXT NOT NULL UNIQUE REFERENCES packs(id),
    outcome TEXT CHECK (outcome IN (${OUTCOMES})), reason TEXT,
    kept_original INTEGER NOT NULL DEFAULT 0 CHECK (kept_original IN (0, 1))`,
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
