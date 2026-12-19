import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";
import { monotonicFactory } from "ulid";

import { findFreeSlug } from "../../query/slugs.ts";
import { foldName } from "../../rules/words.ts";
// The helpers come from the frozen migration, so nobody changes them under this one either.
import { quoted, table } from "./0001-initial.ts";

/** Whoever made the rows that no person and no import asked for, as in the seeds. */
const MIGRATOR = "importer:seed";

/** What is a change of a pack for a review (AC-R8), without the vendor. It is not a text any more. */
const VALUES = ["name", "description", "source_url", "version", "entitlement_id"];

const NEW_TABLES: readonly string[] = [
  table("vendors", "name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE"),
  // No trigger listens to this column, so that filling it raises no revision (AC-D23).
  "ALTER TABLE packs ADD COLUMN vendor_id TEXT REFERENCES vendors(id)",

  // SQLite cannot change a check, so the table is built anew.
  table(
    "new_former_names",
    `entity TEXT NOT NULL CHECK (entity IN (${quoted(["collection", "vendor", "tag", "license"])})),
    name_key TEXT NOT NULL, target_id TEXT`,
    "UNIQUE (entity, name_key)",
  ),
  `INSERT INTO new_former_names
      (id, entity, name_key, target_id, created_at, created_by, updated_at, updated_by)
    SELECT id, entity, name_key, target_id, created_at, created_by, updated_at, updated_by
    FROM former_names`,
  "DROP TABLE former_names",
  "ALTER TABLE new_former_names RENAME TO former_names",
];

const WITHOUT_TEXT: readonly string[] = [
  // It names the column, which cannot go before it. `assignPackGroup` counts another vendor.
  "DROP TRIGGER packs_value_revision",
  "ALTER TABLE packs DROP COLUMN vendor",
  `CREATE TRIGGER packs_value_revision AFTER UPDATE OF ${VALUES.join(", ")} ON packs
    WHEN ${VALUES.map((column) => `(OLD.${column}) IS NOT (NEW.${column})`).join(" OR ")} BEGIN
    UPDATE packs SET revision = revision + 1 WHERE id = NEW.id;
  END`,
];

interface NamedPack {
  readonly id: string;
  readonly vendor: string;
}

/** The spelling that most packs have, and of equally frequent ones that of the first pack. */
function chooseSpelling(packs: readonly NamedPack[]): string {
  const spellings = [...Map.groupBy(packs, (pack) => pack.vendor)];
  // The packs are in the order of their ids, and a sort keeps the order of equal ones.
  return spellings.sort(([, a], [, b]) => b.length - a.length)[0]?.[0] ?? "";
}

/** Turns the texts into vendors. Those that differ only in case and spacing are one (AC-D23). */
async function makeVendors(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<NamedPack>`
    SELECT id, vendor FROM packs WHERE vendor IS NOT NULL ORDER BY id
  `.execute(db);
  const named = rows.filter(({ vendor }) => foldName(vendor) !== "");
  const newId = monotonicFactory();
  const at = new Date().toISOString();
  const slugs = new Set<string>();
  for (const packs of Map.groupBy(named, (pack) => foldName(pack.vendor)).values()) {
    const name = chooseSpelling(packs);
    const slug = await findFreeSlug(name, async (text) => slugs.has(text));
    slugs.add(slug);
    const id = newId();
    await sql`
      INSERT INTO vendors (id, name, slug, created_at, created_by, updated_at, updated_by)
      VALUES (${id}, ${name}, ${slug}, ${at}, ${MIGRATOR}, ${at}, ${MIGRATOR})
    `.execute(db);
    await sql`
      UPDATE packs SET vendor_id = ${id}
      WHERE id IN (SELECT value FROM json_each(${JSON.stringify(packs.map((pack) => pack.id))}))
    `.execute(db);
  }
}

async function run(db: Kysely<unknown>, statements: readonly string[]): Promise<void> {
  for (const statement of statements) await sql.raw(statement).execute(db);
}

/** The next start also builds the index of the search again, which knows the vendors from now on. */
async function up(db: Kysely<unknown>): Promise<void> {
  await run(db, NEW_TABLES);
  await makeVendors(db);
  await run(db, WITHOUT_TEXT);
}

async function down(): Promise<void> {
  throw new Error("The migration for vendors cannot be reversed.");
}

export const vendorsMigration: Migration = { up, down };
