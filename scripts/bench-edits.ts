// Measures AC-D12: how long a change of a collection or tag that every asset has takes, how long
// anybody who reads waits meanwhile, and how long an edit does. Run nothing else at the same time.
//
// node scripts/make-synthetic-library.ts <new folder>
// node scripts/bench-edits.ts <that folder>
//
// It changes the library, so never give it a real one.
import { join, resolve } from "node:path";

import { sql } from "kysely";

import type { Context } from "../src/context.ts";
import {
  createContext,
  inTransaction,
  openDatabase,
  openDatabaseForReading,
} from "../src/db/database.ts";
import { writeFields } from "../src/query/fields.ts";
import { assignPackGroup, getPackGroup, renamePackGroup } from "../src/query/pack-groups.ts";
import { rebuildSearch } from "../src/query/search-index.ts";
import { getTagNamed, removeTag, renameTag } from "../src/query/tag-edits.ts";
import { replaceTags } from "../src/query/tags.ts";

const ORIGIN = { source: "importer", confidence: null } as const;

/** Runs a change while requests are asked for all the time, and prints what it cost them. */
async function measure(
  name: string,
  reading: Context,
  change: () => Promise<unknown>,
  write: () => Promise<unknown>,
): Promise<void> {
  let isRunning = true;
  let longestRequest = 0;
  let requests = 0;
  let longestBlock = 0;
  let last = performance.now();
  const watch = (): void => {
    longestBlock = Math.max(longestBlock, performance.now() - last);
    last = performance.now();
    if (isRunning) setImmediate(watch);
  };
  const ask = async (): Promise<void> => {
    while (isRunning) {
      const began = performance.now();
      await reading.db.selectFrom("collections").select(["id", "name"]).execute();
      longestRequest = Math.max(longestRequest, performance.now() - began);
      requests += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  watch();
  const asking = ask();
  const began = performance.now();
  // Asked for right after the change, so it waits for nearly all of it.
  const changing = change();
  await write();
  const waited = performance.now() - began;
  await changing;
  const total = performance.now() - began;
  isRunning = false;
  await asking;
  const parts = await sql<{ count: number }>`
    SELECT count(DISTINCT segid) AS count FROM assets_fts_idx
  `.execute(reading.db);
  console.log(
    `${name}: ${(total / 1000).toFixed(2)} s. An edit waited ${(waited / 1000).toFixed(2)} s. Of ${requests} reads the longest took ${longestRequest.toFixed(0)} ms, the longest block ${longestBlock.toFixed(0)} ms. The index of words has ${parts.rows[0]?.count} parts.`,
  );
}

const folder = process.argv[2];
if (!folder) throw new Error("Give the folder of a synthetic library.");
const file = join(resolve(folder), "data", "satchel.sqlite");
const db = await openDatabase(file);
const readingDb = await openDatabaseForReading(file);
if (!readingDb) throw new Error("The library cannot be read.");
const ctx = createContext(db, { source: "human", name: "bench" });
const reading = createContext(readingDb, ctx.actor);

// As a person, because the names of an earlier run would lead anybody else to what has them now.
await inTransaction(ctx, async (tx) => {
  const packs = await tx.db.selectFrom("packs").select("id").orderBy("id").execute();
  for (const [index, { id }] of packs.entries()) {
    await assignPackGroup(tx, "collection", id, index === 0 ? "Other" : "Everything");
  }
  const assets = await tx.db.selectFrom("assets").select("id").execute();
  // One half has both tags, so a merge has to find out which record stays.
  const tags = (index: number) => (index % 2 === 0 ? ["everywhere", "elsewhere"] : ["everywhere"]);
  await replaceTags(
    tx,
    "asset",
    assets.map(({ id }, index) => ({ id, tags: tags(index), ...ORIGIN })),
  );
  await rebuildSearch(tx);
  console.log(`${packs.length} packs and ${assets.length} assets.`);
});

const collectionNamed = async (name: string) => {
  const row = await db
    .selectFrom("collections")
    .select("id")
    .where("name", "=", name)
    .executeTakeFirstOrThrow();
  return getPackGroup(ctx, "collection", row.id);
};
const { id: anyPack } = await db.selectFrom("packs").select("id").executeTakeFirstOrThrow();
let edits = 0;
const write = () => writeFields(ctx, "pack", anyPack, { version: `${++edits}` });
const everything = await collectionNamed("Everything");
await measure(
  "Rename a collection",
  reading,
  () => renamePackGroup(ctx, "collection", { ...everything, name: "All of It" }),
  write,
);
const all = await collectionNamed("All of It");
const other = await collectionNamed("Other");
await measure(
  "Merge a collection",
  reading,
  () => renamePackGroup(ctx, "collection", { ...all, name: other.name, mergeInto: other.id }),
  write,
);
const tag = await getTagNamed(ctx, "everywhere");
await measure("Rename a tag", reading, () => renameTag(ctx, { ...tag, name: "anywhere" }), write);
const renamed = await getTagNamed(ctx, "anywhere");
const elsewhere = await getTagNamed(ctx, "elsewhere");
await measure(
  "Merge a tag",
  reading,
  () => renameTag(ctx, { ...renamed, name: elsewhere.name, mergeInto: elsewhere.id }),
  write,
);
const merged = await getTagNamed(ctx, "elsewhere");
await measure(
  "Remove a tag",
  reading,
  () => removeTag(ctx, { ...merged, count: merged.assets }),
  write,
);
await readingDb.destroy();
await db.destroy();
