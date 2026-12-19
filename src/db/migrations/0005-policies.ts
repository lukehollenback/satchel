import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

// The helper comes from the frozen migration, so nobody changes it under this one either.
import { table } from "./0001-initial.ts";

type Row = "OLD" | "NEW";

const packOfAsset = (row: Row, column: string) =>
  `(SELECT pack_id FROM assets WHERE id = ${row}.${column})`;

/** True when one of these has another value than before. Each begins with a column of the row. */
const isOther = (seen: readonly string[]) =>
  seen.map((part) => `(OLD.${part}) IS NOT (NEW.${part})`).join(" OR ");

/** The records of who gave a value, and the tags. A new one and one that is gone count too. */
const RECORDS = [
  {
    table: "provenance",
    // Not `set_at`, because a value that is written again as it was is no change.
    seen: ["entity_id", "source", "actor", "confidence", "evidence", "accepted_at IS NULL"],
    packId: (row: Row) =>
      `CASE ${row}.entity WHEN 'pack' THEN ${row}.entity_id ELSE ${packOfAsset(row, "entity_id")} END`,
    // A review does not accept a license (AC-R7).
    when: (row: Row) => `${row}.field <> 'license'`,
  },
  {
    table: "pack_tags",
    seen: ["pack_id", "tag_id", "source", "confidence"],
    packId: (row: Row) => `${row}.pack_id`,
    when: () => "1",
  },
  {
    table: "asset_tags",
    seen: ["asset_id", "tag_id", "source", "confidence"],
    packId: (row: Row) => packOfAsset(row, "asset_id"),
    when: () => "1",
  },
] as const;

/**
 * Where the values are, because a record does not say that its value is another one. The collection
 * of a pack is not here. `assignCollection` counts that, so that merging collections does not. Nor
 * is the license of an entitlement, which a review does not accept.
 */
const VALUES = [
  {
    table: "assets",
    columns: ["name", "kind", "description", "style", "status", "primary_file_id"],
    pack: "id = NEW.pack_id",
  },
  {
    table: "packs",
    columns: ["name", "description", "vendor", "source_url", "version", "entitlement_id"],
    pack: "id = NEW.id",
  },
  {
    table: "entitlements",
    columns: ["store", "account", "order_ref", "purchased_at", "seats", "receipt", "notes"],
    pack: "entitlement_id = NEW.id",
  },
] as const;

const revise = (name: string, event: string, when: string, pack: string) =>
  `CREATE TRIGGER ${name}_revision AFTER ${event} WHEN ${when} BEGIN
    UPDATE packs SET revision = revision + 1 WHERE ${pack};
  END`;

/**
 * Gives a pack another revision after each change of what a review accepts, so that it cannot
 * accept what nobody saw (AC-R8). These are triggers, and not a call in each function that writes,
 * because nobody would notice one that was forgotten. A new asset always has records of its values.
 * One that is removed takes its records along, and counts by itself in case it has none.
 */
const REVISIONS: readonly string[] = [
  "ALTER TABLE packs ADD COLUMN revision INTEGER NOT NULL DEFAULT 0",
  ...RECORDS.flatMap(({ table, seen, packId, when }) => [
    revise(`${table}_insert`, `INSERT ON ${table}`, when("NEW"), `id = ${packId("NEW")}`),
    revise(
      `${table}_update`,
      `UPDATE ON ${table}`,
      `${when("NEW")} AND (${isOther(seen)})`,
      `id = ${packId("NEW")}`,
    ),
    revise(`${table}_delete`, `DELETE ON ${table}`, when("OLD"), `id = ${packId("OLD")}`),
  ]),
  ...VALUES.map(({ table, columns, pack }) =>
    revise(`${table}_value`, `UPDATE OF ${columns.join(", ")} ON ${table}`, isOther(columns), pack),
  ),
  revise("assets_delete", "DELETE ON assets", "1", "id = OLD.pack_id"),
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
