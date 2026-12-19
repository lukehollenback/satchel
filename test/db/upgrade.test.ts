import assert from "node:assert/strict";
import { test } from "node:test";

import Database from "better-sqlite3";
import { Kysely, sql } from "kysely";
import { Migrator } from "kysely/migration";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { openDatabase } from "../../src/db/database.ts";
import { ImmediateSqliteDialect } from "../../src/db/immediate-dialect.ts";
import { initialMigration } from "../../src/db/migrations/0001-initial.ts";
import { browseMigration } from "../../src/db/migrations/0002-browse.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { assignPackGroup, getPackGroup, renamePackGroup } from "../../src/query/pack-groups.ts";
import { countFacets, searchShelves } from "../../src/query/search.ts";
import { getTagNamed, removeTag, renameTag } from "../../src/query/tag-edits.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { namesFound } from "../support/edits.ts";
import { openDatabaseFolder } from "../support/library.ts";
import { addPack } from "../support/searchable-packs.ts";

const FTS_CONTENT = ["assets_fts_data", "assets_fts_idx", "assets_fts_docsize"];
const QUERIES = [
  {},
  { query: "oak" },
  { query: "nature" },
  { query: "elm works" },
  { query: "l" },
  { tags: ["leaf"] },
];

/** A library as milestone 2 left it: its tables, with the content of a library of today. */
async function writeMilestoneTwo(file: string, today: string): Promise<void> {
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  const db = new Kysely<unknown>({ dialect: new ImmediateSqliteDialect({ database: sqlite }) });
  const migrations = { "0001-initial": initialMigration, "0002-browse": browseMigration };
  const { error } = await new Migrator({
    db,
    provider: { getMigrations: async () => migrations },
  }).migrateToLatest();
  assert.equal(error, undefined);

  // The index of words has no content to read, so the tables behind it are copied instead.
  sqlite.unsafeMode();
  sqlite.pragma("foreign_keys = OFF");
  sqlite.prepare("ATTACH ? AS today").run(today);
  const tables = sqlite
    .prepare(
      `SELECT name FROM main.sqlite_schema WHERE type = 'table'
       AND name NOT LIKE 'kysely%' AND name NOT LIKE 'assets_fts%' AND name NOT LIKE 'sqlite%'`,
    )
    .pluck()
    .all() as string[];
  for (const table of [...tables, ...FTS_CONTENT]) {
    // Today's library has no text for the vendor any more.
    const columns = sqlite
      .prepare(
        "SELECT name FROM pragma_table_info(?, 'main') WHERE ? <> 'packs' OR name <> 'vendor'",
      )
      .pluck()
      .all(table, table)
      .join(", ");
    sqlite.exec(`DELETE FROM main.${table};
      INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM today.${table}`);
  }
  sqlite.exec(`UPDATE main.packs SET vendor =
    (SELECT vendors.name FROM today.vendors JOIN today.packs AS now ON now.vendor_id = vendors.id
     WHERE now.id = packs.id)`);
  // Milestone 2 kept a collection after its last pack had left it.
  sqlite.exec(`INSERT INTO main.collections
    SELECT 'empty', 'Left Behind', 'left-behind', created_at, created_by, updated_at, updated_by
    FROM main.collections LIMIT 1`);
  sqlite.pragma("main.user_version = 2");
  assert.deepEqual(sqlite.pragma("main.foreign_key_check"), []);
  await db.destroy();
}

/** The update makes the vendors, so the name of one stands for its id. */
async function resultsOf(ctx: Context): Promise<unknown> {
  const vendors = await ctx.db.selectFrom("vendors").select(["id", "name"]).execute();
  const names = new Map(vendors.map(({ id, name }) => [id, name]));
  const results = await Promise.all(
    QUERIES.map(async (filter) => ({
      filter,
      shelves: await searchShelves(ctx, filter, { limit: 50, perShelf: 50 }),
      facets: await countFacets(ctx, filter),
    })),
  );
  return JSON.parse(JSON.stringify(results), (_, value) => names.get(value) ?? value);
}

async function listIndexedLicenses({ db }: Context) {
  return db
    .selectFrom("asset_search")
    .select(["asset_id", "license_id"])
    .orderBy("row_no")
    .execute();
}

test("AC-A9 AC-Q8 a library of milestone 2 keeps its search and takes new names", async (t) => {
  const before = await openDatabaseFolder(t);
  const now = await before.open();
  const trees = [
    { name: "Oak", tags: ["leaf", "old"] },
    { name: "Pine", tags: ["old"] },
  ];
  const forest = await addPack(now, "Forest", trees, {
    collection: "Nature",
    vendor: "Elm Works",
    tags: ["green"],
    license: "confirmed",
  });
  const city = await addPack(now, "City", [{ name: "Oak Bench" }], { collection: "Towns" });
  const expected = await resultsOf(now);
  await sql`PRAGMA wal_checkpoint(TRUNCATE)`.execute(now.db);

  const { file, open } = await openDatabaseFolder(t);
  await writeMilestoneTwo(file, before.file);
  let isBuilt = false;
  const migrated = await openDatabase(file, { onIndexBuild: () => (isBuilt = true) });
  await migrated.destroy();
  // The index of milestone 2 does not know the licenses, which policies go by (AC-L32).
  assert.equal(isBuilt, true);
  const ctx = await open();
  assert.deepEqual(await resultsOf(ctx), expected);
  const licenses = await listIndexedLicenses(ctx);
  assert.deepEqual(licenses, await listIndexedLicenses(now));
  assert.equal(licenses.filter(({ license_id }) => license_id !== null).length, trees.length);
  const settings = await sql<{ k: string; v: number }>`
    SELECT k, v FROM assets_fts_config WHERE k <> 'version' ORDER BY k
  `.execute(ctx.db);
  assert.deepEqual(settings.rows, [
    { k: "automerge", v: 0 },
    { k: "crisismerge", v: 1999 },
  ]);
  const collections = await ctx.db
    .selectFrom("collections")
    .select("name")
    .orderBy("name")
    .execute();
  assert.deepEqual(
    collections.map(({ name }) => name),
    ["Nature", "Towns"],
  );

  // What a person renames from now on keeps its former name for sidecars.
  const nature = await getPack(ctx, forest);
  const shown = await getPackGroup(ctx, "collection", nature.collection?.id ?? "");
  await renamePackGroup(ctx, "collection", { ...shown, name: "Outdoors" });
  await renameTag(ctx, { ...(await getTagNamed(ctx, "leaf")), name: "foliage" });
  const old = await getTagNamed(ctx, "old");
  await removeTag(ctx, { ...old, count: old.assets });
  assert.deepEqual(await namesFound(ctx, "outdoors"), ["Oak", "Pine"]);
  assert.deepEqual(await namesFound(ctx, "nature"), []);
  assert.deepEqual(await namesFound(ctx, "foliage"), ["Oak"]);
  assert.deepEqual(await namesFound(ctx, "old"), []);
  const importer = withActor(ctx, IMPORTER);
  await assignPackGroup(importer, "collection", city, "Nature");
  const origin = { source: "importer", confidence: null } as const;
  await replaceTags(importer, "pack", [{ id: city, tags: ["leaf", "old"], ...origin }]);
  const later = await getPack(ctx, city);
  assert.equal(later.collection?.name, "Outdoors");
  assert.deepEqual(
    later.tags.map((tag) => tag.name),
    ["foliage"],
  );
});
