import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

import Database from "better-sqlite3";
import { sql } from "kysely";

import { listInbox } from "../../src/query/inbox.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { assignPackGroup, getPackGroup, renamePackGroup } from "../../src/query/pack-groups.ts";
import { rebuildSearch } from "../../src/query/search-index.ts";
import { namesFound } from "../support/edits.ts";
import { openDatabaseFolder } from "../support/library.ts";

/**
 * A library that the last Satchel without vendors made, with their names as texts of its packs. One
 * pack is reviewed, a collection and tags were renamed, and an item of the Inbox was dismissed.
 */
const OLD_LIBRARY = join(import.meta.dirname, "before-vendors.sqlite.gz");

/** What the old library has for each pack, in the order in which they were added. */
const TEXTS = {
  Forest: "blue sky",
  City: "Blue Sky",
  Sea: "Blue Sky",
  Desert: "red  Rock",
  Canyon: "Red Rock",
  Glass: "Blue-Sky",
  Cave: "BLUE SKY",
  Plain: null,
  Empty: "",
  Emptied: null,
};

type Rows = readonly Readonly<Record<string, unknown>>[];

/** Every row of every table, without the indexes of the search and what a pack says of its vendor. */
function readContent(file: string): Readonly<Record<string, Rows>> {
  const sqlite = new Database(file, { readonly: true });
  try {
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .pluck()
      .all() as string[];
    return Object.fromEntries(
      tables
        .filter((table) => !/^(sqlite|kysely|asset_search|assets_fts|vendors$)/.test(table))
        .map((table) => {
          const rows = sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Rows;
          return [table, rows.map(({ vendor: _, vendor_id: __, ...row }) => row)];
        }),
    );
  } finally {
    sqlite.close();
  }
}

async function unpackOldLibrary(file: string): Promise<void> {
  await writeFile(file, gunzipSync(await readFile(OLD_LIBRARY)));
}

test("AC-D23 texts for a vendor become vendors, and nothing else of the library changes", async (t) => {
  const { file, open } = await openDatabaseFolder(t);
  await unpackOldLibrary(file);
  const sqlite = new Database(file, { readonly: true });
  const texts = sqlite.prepare("SELECT name, vendor FROM packs ORDER BY id").raw().all();
  sqlite.close();
  assert.deepEqual(texts, Object.entries(TEXTS));
  const before = readContent(file);
  assert.ok((before.provenance?.length ?? 0) > 0 && (before.former_names?.length ?? 0) > 0);
  assert.equal(before.inbox_dismissals?.length, 1);

  const ctx = await open();
  assert.deepEqual(readContent(file), before);
  const packs = await ctx.db
    .selectFrom("packs")
    .leftJoin("vendors", "vendors.id", "packs.vendor_id")
    .select(["packs.name", "vendors.name as vendor", "vendors.slug"])
    .orderBy("packs.id")
    .execute();
  assert.deepEqual(
    packs.map(({ name, vendor, slug }) => [name, vendor, slug]),
    [
      ["Forest", "Blue Sky", "blue-sky"],
      ["City", "Blue Sky", "blue-sky"],
      ["Sea", "Blue Sky", "blue-sky"],
      // Both spellings are there once, so it is that of the pack that was added first.
      ["Desert", "red  Rock", "red-rock"],
      ["Canyon", "red  Rock", "red-rock"],
      ["Glass", "Blue-Sky", "blue-sky-2"],
      ["Cave", "Blue Sky", "blue-sky"],
      ["Plain", null, null],
      ["Empty", null, null],
      ["Emptied", null, null],
    ],
  );
  assert.equal((await ctx.db.selectFrom("vendors").select("id").execute()).length, 3);
  const { rows: problems } = await sql`PRAGMA foreign_key_check`.execute(ctx.db);
  assert.deepEqual(problems, []);
  const types = (await listInbox(ctx)).map((item) => item.type);
  assert.ok(types.includes("choose-license"));
  assert.ok(!types.includes("ready-for-review"), "What was dismissed is not offered again.");
});

test("AC-D23 AC-D8 an updated library finds packs by their vendors, also by a new name", async (t) => {
  const { file, open } = await openDatabaseFolder(t);
  await unpackOldLibrary(file);
  const ctx = await open();
  const found = ["Cave Asset", "City Asset", "Forest Asset", "Sea Asset"];
  assert.deepEqual(await namesFound(ctx, "blue sky"), [...found, "Glass Asset"].sort());
  await rebuildSearch(ctx);
  assert.deepEqual(await namesFound(ctx, "blue sky"), [...found, "Glass Asset"].sort());

  const packs = await ctx.db.selectFrom("packs").select(["id", "name"]).execute();
  const idOf = (name: string) => packs.find((pack) => pack.name === name)?.id ?? assert.fail(name);
  const forest = await getPack(ctx, idOf("Forest"));
  const shown = await getPackGroup(ctx, "vendor", forest.vendor?.id ?? "");
  assert.deepEqual([shown.packs, shown.assets], [4, 4]);
  await renamePackGroup(ctx, "vendor", { ...shown, name: "Green Field" });
  assert.deepEqual(await namesFound(ctx, "green field"), found);
  assert.deepEqual(await namesFound(ctx, "blue sky"), ["Glass Asset"]);
  assert.equal((await getPack(ctx, idOf("Forest"))).reviewRevision, forest.reviewRevision);

  // The trigger that counts changes of a pack is a new one, and still counts each other value.
  const revisionOf = async (id: string) => (await getPack(ctx, id)).reviewRevision;
  const plain = idOf("Plain");
  const before = await revisionOf(plain);
  await ctx.db.updateTable("packs").set({ version: "2" }).where("id", "=", plain).execute();
  const counted = await revisionOf(plain);
  assert.notEqual(counted, before);
  await assignPackGroup(ctx, "vendor", plain, "Green Field");
  assert.notEqual(await revisionOf(plain), counted);
});
