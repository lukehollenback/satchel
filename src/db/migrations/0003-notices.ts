import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

const STATEMENTS: readonly string[] = [
  // They tell one occurrence in the Inbox from the next one (spec §11.1). What is gone or ready
  // already counts from its last change.
  "ALTER TABLE files ADD COLUMN gone_at TEXT",
  "UPDATE files SET gone_at = updated_at WHERE missing = 1",
  "ALTER TABLE packs ADD COLUMN ready_at TEXT",
  "UPDATE packs SET ready_at = updated_at WHERE status = 'analyzed'",

  // Holds only the files that are gone, so that looking for them never reads all the others.
  "CREATE INDEX files_missing ON files (pack_id, asset_id, gone_at) WHERE missing = 1",
];

async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of STATEMENTS) {
    await sql.raw(statement).execute(db);
  }
}

async function down(): Promise<void> {
  throw new Error("The migration for notices cannot be reversed.");
}

export const noticesMigration: Migration = { up, down };
