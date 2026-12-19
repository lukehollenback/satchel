import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

// The helper comes from the frozen migration, so nobody changes it under this one either.
import { table } from "./0001-initial.ts";

type Row = "OLD" | "NEW";

const packOfAsset = (row: Row, column: string) =>
  `(SELECT pack_id FROM assets WHERE id = ${row}.${column})`;

/** Where each table has the pack of a row. `columns` are those in which a change counts. */
const SOURCES = [
  {
    table: "provenance",
    // Accepting a value is no change of it, so the columns for that are left out.
    columns: "entity_id, source, actor, confidence, evidence, set_at",
    packId: (row: Row) =>
      `CASE ${row}.entity WHEN 'pack' THEN ${row}.entity_id ELSE ${packOfAsset(row, "entity_id")} END`,
    // A review does not accept a license (AC-R7).
    when: (row: Row) => `${row}.field <> 'license'`,
  },
  {
    table: "pack_tags",
    columns: "pack_id, tag_id",
    packId: (row: Row) => `${row}.pack_id`,
    when: () => "1",
  },
  {
    table: "asset_tags",
    columns: "asset_id, tag_id",
    packId: (row: Row) => packOfAsset(row, "asset_id"),
    when: () => "1",
  },
] as const;

/**
 * Gives a pack another revision after each change of what a review accepts, so that it cannot
 * accept what nobody saw (AC-R8). These are triggers, and not a call in each function that writes,
 * because nobody would notice one that was forgotten. A new asset always has records of its values.
 * One that is removed takes its records along, and counts by itself in case it has none.
 */
const REVISIONS: readonly string[] = [
  "ALTER TABLE packs ADD COLUMN revision INTEGER NOT NULL DEFAULT 0",
  ...SOURCES.flatMap(({ table, columns, packId, when }) =>
    (
      [
        ["insert", "INSERT", "NEW"],
        ["update", `UPDATE OF ${columns}`, "NEW"],
        ["delete", "DELETE", "OLD"],
      ] as const
    ).map(
      ([name, event, row]) => `CREATE TRIGGER ${table}_${name}_revision
        AFTER ${event} ON ${table} WHEN ${when(row)} BEGIN
          UPDATE packs SET revision = revision + 1 WHERE id = ${packId(row)};
        END`,
    ),
  ),
  `CREATE TRIGGER assets_delete_revision AFTER DELETE ON assets BEGIN
    UPDATE packs SET revision = revision + 1 WHERE id = OLD.pack_id;
  END`,
];

const STATEMENTS: readonly string[] = [
  ...REVISIONS,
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
