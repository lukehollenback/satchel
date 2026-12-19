// Measures the first page of shelves with its facets on a library of `make-synthetic-library.ts`
// (AC-Q4). Run it with nothing else running.
//
// node scripts/bench-search.ts <folder>
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { type Context, IMPORTER } from "../src/context.ts";
import { createContext, openDatabaseForReading } from "../src/db/database.ts";
import { listPolicies } from "../src/query/policies.ts";
import {
  type AssetFilter,
  countFacets,
  type Facets,
  listPackAssets,
  MAX_RANKED,
  searchShelves,
} from "../src/query/search.ts";
import { suggestNamed } from "../src/query/suggestions.ts";

const LIMIT_MS = 500;
/** Leaves room for a slower moment of the machine. */
const MEDIAN_LIMIT_MS = 400;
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
  return {
    rare: found("rare word", words.at(-1)),
    middle: found("word in some assets", middle),
    common: found("common word", words[0]),
    broad: found("word that is just ranked", await findBroadest(ctx, words)),
  };
}

/** Without its word, a case would measure "no query" under another name. */
function found(what: string, word: string | undefined): string {
  if (!word) throw new Error(`The library has no ${what}, so it cannot be measured.`);
  return word;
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

/** The same connection without the counts that a search keeps, so each round is a first one. */
const forget = (ctx: Context): Context => ({ ...ctx, db: ctx.db.withoutPlugins() });

interface Measured {
  readonly ms: readonly number[];
  readonly facets: Facets;
}

async function measure(ctx: Context, filter: AssetFilter): Promise<Measured> {
  const ms: number[] = [];
  let facets: Facets | null = null;
  for (let round = 0; round < ROUNDS; round += 1) {
    const fresh = forget(ctx);
    const start = performance.now();
    await searchShelves(fresh, filter, SHELVES);
    facets = await countFacets(fresh, filter);
    ms.push(performance.now() - start);
  }
  if (facets === null) throw new Error("Nothing was measured.");
  return { ms, facets };
}

const medianOf = (ms: readonly number[]): number =>
  ms.toSorted((a, b) => a - b)[Math.floor(ms.length / 2)] ?? 0;

function print(label: string, ms: readonly number[], detail: string): void {
  const isFast = Math.max(...ms) < LIMIT_MS && medianOf(ms) <= MEDIAN_LIMIT_MS;
  const verdict = isFast ? "ok" : "TOO SLOW";
  const times = ms.map((value) => value.toFixed(0)).join(" ");
  console.log(`${label.padEnd(36)} ${times.padEnd(26)} ms  ${verdict}  ${detail}`);
  if (!isFast) process.exitCode = 1;
}

const [folder] = process.argv.slice(2);
if (folder === undefined) throw new Error("Name the folder of the synthetic library.");
const db = await openDatabaseForReading(join(resolve(folder), "data", "satchel.sqlite"));
if (db === null) throw new Error(`"${folder}" holds no library.`);
try {
  const ctx = createContext(db, IMPORTER);
  const { rare, middle, common, broad } = await chooseWords(ctx);
  const tags = await chooseTags(ctx);
  const cases: [string, AssetFilter][] = [
    ["no query", {}],
    [`rare word "${rare}"`, { query: rare }],
    [`middle word "${middle}"`, { query: middle }],
    [`common word "${common}"`, { query: common }],
    [`broadest ranked "${broad}"`, { query: broad }],
    ["broadest ranked, any of three tags", { query: broad, tags, tagMode: "any" }],
    ["two words", { query: `${common} ${middle}` }],
    ["kind and license state", { kinds: ["icon"], licenseStates: ["confirmed"] }],
  ];
  cases.push(
    [`tag "${tags[0]}"`, { tags: tags.slice(0, 1) }],
    ["any of three tags", { tags, tagMode: "any" }],
  );
  // What a person has typed after one and two letters matches more than most whole words.
  for (const [label, query] of [
    ["one letter", common.slice(0, 1)],
    ["two letters", common.slice(0, 2)],
    ["png", "png"],
  ] as const) {
    cases.push(
      [label, { query }],
      [`${label}, any of three tags`, { query, tags, tagMode: "any" }],
      [`${label}, kind and license`, { query, kinds: ["ui"], licenseStates: ["unknown"] }],
    );
  }
  cases.push([
    "one letter, tags, kind and license",
    {
      query: common.slice(0, 1),
      tags,
      tagMode: "any",
      kinds: ["ui"],
      licenseStates: ["unknown"],
    },
  ]);
  // Judged by the licenses, so it costs about what the same search without a policy does (AC-Q18).
  const policyId = (await listPolicies(ctx)).find((policy) => policy.isDefault)?.id;
  if (policyId === undefined) throw new Error("The library has no default policy.");
  for (const result of ["allowed", "blocked"] as const) {
    const policy = { id: policyId, result };
    cases.push(
      [`${result} by a policy`, { policy }],
      [`${result}, broadest ranked`, { policy, query: broad }],
      [`${result}, one letter`, { policy, query: common.slice(0, 1) }],
      [
        `${result}, one letter, any tag`,
        { policy, query: common.slice(0, 1), tags, tagMode: "any" },
      ],
    );
  }
  // The most frequent ones, and the largest packs, whose ids a count of its own goes by (AC-Q19).
  const { vendors, licenses } = await countFacets(ctx, {});
  const idsOf = (rows: Facets["vendors"]) => rows.slice(0, 3).map((row) => row.value);
  const [vendorIds, licenseIds] = [idsOf(vendors), idsOf(licenses)];
  const packIds = (await suggestNamed(ctx, "pack")).map((pack) => pack.id);
  cases.push(
    ["three vendors", { vendorIds }],
    ["three vendors and licenses", { vendorIds, licenseIds }],
    ["three vendors, broadest ranked", { vendorIds, query: broad }],
    ["three licenses, one letter", { licenseIds, query: common.slice(0, 1) }],
    ["20 packs", { packIds }],
    ["20 packs, one letter", { packIds, query: common.slice(0, 1) }],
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
      const fresh = forget(ctx);
      const start = performance.now();
      await listPackAssets(fresh, { ...filter, packId: largest.pack_id }, { limit: PACK_PAGE });
      ms.push(performance.now() - start);
    }
    print(label, ms, "");
  }
} finally {
  await db.destroy();
}
