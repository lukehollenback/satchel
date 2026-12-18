// Measures the first page of shelves with its facets on a library of `make-synthetic-library.ts`
// (AC-Q4). Run it with nothing else running.
//
// node scripts/bench-search.ts <folder>
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { type Context, IMPORTER } from "../src/context.ts";
import { createContext, openDatabaseForReading } from "../src/db/database.ts";
import {
  type AssetFilter,
  countFacets,
  type Facets,
  listPackAssets,
  MAX_RANKED,
  searchShelves,
} from "../src/query/search.ts";

const LIMIT_MS = 500;
const ROUNDS = 5;
const SHELVES = { limit: 20, perShelf: 24 };
const PACK_PAGE = 200;

/** Words of one letter or of digits alone say little about how fast a word is found. */
const WORD = /^\p{L}{4,}$/u;

/** A word in very few assets, one in some of them, the most common one, and one just rankable. */
async function chooseWords(ctx: Context) {
  const counts = new Map<string, number>();
  const rows = await ctx.db.selectFrom("asset_search").select("name_key").execute();
  for (const { name_key } of rows) {
    for (const word of name_key.split(" ").filter((part) => WORD.test(part))) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  const words = [...counts].sort((a, b) => b[1] - a[1]).map(([word]) => word);
  const middle = words.find((word) => (counts.get(word) ?? 0) < rows.length * 0.01);
  const first = (word: string | undefined): string => word ?? "";
  return {
    rare: first(words.at(-1)),
    middle: first(middle),
    common: first(words[0]),
    broad: first(await findBroadest(ctx, words)),
  };
}

/** Ranking reads every match, so the word with the most matches that are ranked costs the most. */
async function findBroadest(ctx: Context, words: readonly string[]): Promise<string | undefined> {
  for (const query of words) {
    if ((await countFacets(ctx, { query })).total < MAX_RANKED) return query;
  }
  return undefined;
}

/** The three tags that most assets have. */
async function chooseTags(ctx: Context): Promise<string[]> {
  const rows = await ctx.db
    .selectFrom("asset_tags")
    .innerJoin("tags", "tags.id", "asset_tags.tag_id")
    .select(["tags.name"])
    .groupBy("tags.id")
    .orderBy((eb) => eb.fn.countAll(), "desc")
    .limit(3)
    .execute();
  return rows.map((row) => row.name);
}

interface Measured {
  readonly ms: readonly number[];
  readonly facets: Facets;
}

async function measure(ctx: Context, filter: AssetFilter): Promise<Measured> {
  const ms: number[] = [];
  let facets: Facets | null = null;
  for (let round = 0; round < ROUNDS; round += 1) {
    const start = performance.now();
    await searchShelves(ctx, filter, SHELVES);
    facets = await countFacets(ctx, filter);
    ms.push(performance.now() - start);
  }
  if (facets === null) throw new Error("Nothing was measured.");
  return { ms, facets };
}

function print(label: string, ms: readonly number[], detail: string): void {
  const slowest = Math.max(...ms);
  const verdict = slowest < LIMIT_MS ? "ok" : "TOO SLOW";
  const times = ms.map((value) => value.toFixed(0)).join(" ");
  console.log(`${label.padEnd(34)} ${times.padEnd(26)} ms  ${verdict}  ${detail}`);
  if (slowest >= LIMIT_MS) process.exitCode = 1;
}

const [folder] = process.argv.slice(2);
if (folder === undefined) throw new Error("Name the folder of the synthetic library.");
const db = await openDatabaseForReading(join(resolve(folder), "data", "satchel.sqlite"));
if (db === null) throw new Error(`"${folder}" holds no library.`);
try {
  const ctx = createContext(db, IMPORTER);
  const { rare, middle, common, broad } = await chooseWords(ctx);
  const cases: [string, AssetFilter][] = [
    ["no query", {}],
    [`rare word "${rare}"`, { query: rare }],
    [`middle word "${middle}"`, { query: middle }],
    [`common word "${common}"`, { query: common }],
    [`broadest ranked "${broad}"`, { query: broad }],
    ["png", { query: "png" }],
    ["one letter", { query: middle.slice(0, 1) }],
    ["two words", { query: `${common} ${middle}` }],
    ["kind and license state", { kinds: ["icon"], licenseStates: ["confirmed"] }],
    ["png, kind and license state", { query: "png", kinds: ["ui"], licenseStates: ["unknown"] }],
  ];
  const tags = await chooseTags(ctx);
  cases.push(
    [`tag "${tags[0]}"`, { tags: tags.slice(0, 1) }],
    ["png with any of three tags", { query: "png", tags, tagMode: "any" }],
  );
  console.log(`First page of ${SHELVES.limit} shelves with facets, ${ROUNDS} rounds each.`);
  for (const [label, filter] of cases) {
    const { ms, facets } = await measure(ctx, filter);
    print(label, ms, `${facets.total} assets in ${facets.packs} packs`);
  }

  const largest = await db
    .selectFrom("asset_search")
    .select((eb) => ["pack_id", eb.fn.countAll<number>().as("count")])
    .groupBy("pack_id")
    .orderBy("count", "desc")
    .executeTakeFirstOrThrow();
  console.log(`A page of ${PACK_PAGE} from the pack of ${largest.count} assets.`);
  for (const [label, filter] of cases) {
    const ms: number[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const start = performance.now();
      await listPackAssets(ctx, { ...filter, packId: largest.pack_id }, { limit: PACK_PAGE });
      ms.push(performance.now() - start);
    }
    print(label, ms, "");
  }
} finally {
  await db.destroy();
}
