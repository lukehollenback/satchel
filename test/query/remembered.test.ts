import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { auditStamp, type Context } from "../../src/context.ts";
import { inTransaction } from "../../src/db/database.ts";
import { remember } from "../../src/query/remembered.ts";
import { type AssetFilter, countFacets, searchShelves } from "../../src/query/search.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { openDatabaseFolder } from "../support/library.ts";
import { recordStatements, withQueryHook } from "../support/query-hook.ts";
import { addPack, withThreePacks } from "../support/searchable-packs.ts";

const SHELVES = { limit: 2, perShelf: 2 };

test("AC-Q4 shelves and facets of one search count its matches once", () =>
  withThreePacks(async (ctx) => {
    for (const filter of [{}, { query: "wall" }, { query: "wall", tags: ["old"] }]) {
      const narrow = { ...filter, kinds: ["sprite"] } as const;
      const statements = await recordStatements(ctx, async (hooked) => {
        await Promise.all([countFacets(hooked, filter), searchShelves(hooked, filter, SHELVES)]);
        // Another kind is another choice in the same list.
        await countFacets(hooked, narrow);
        const { nextCursor } = await searchShelves(hooked, narrow, SHELVES);
        await searchShelves(hooked, narrow, { ...SHELVES, cursor: nextCursor ?? "" });
      });
      const counts = statements.filter((text) => /GROUP BY s\.pack_id/.test(text));
      assert.equal(counts.length, 1, JSON.stringify(filter));
    }
  }));

test("a search shows every change at once, whoever made it", async (t) => {
  // Two connections are two processes as far as SQLite can tell.
  const { open } = await openDatabaseFolder(t);
  const [ctx, other] = [await open(), await open()];
  const count = async (from = ctx) => {
    const { items } = await searchShelves(from, { query: "wall" }, { limit: 9, perShelf: 9 });
    const { total } = await countFacets(from, { query: "wall" });
    assert.equal(
      items.reduce((sum, shelf) => sum + shelf.total, 0),
      total,
    );
    return total;
  };
  const wall = [{ name: "Wall" }];

  assert.equal(await count(), 0);
  const packId = await addPack(ctx, "Own", wall);
  assert.equal(await count(), 1);
  await addPack(other, "Of another process", wall);
  assert.equal(await count(), 2);
  await assert.rejects(
    inTransaction(ctx, async (tx) => {
      await tx.db.updateTable("assets").set({ name: "Gate" }).execute();
      await refreshPackSearch(tx, packId);
      assert.equal(await count(tx), 1, "The transaction sees its own change.");
      throw new Error("undone");
    }),
    /undone/,
  );
  assert.equal(await count(), 2);
});

/** Adds a tag with a name that another one has already, which only another category allows. */
async function addToCategory(ctx: Context, packId: string, name: string): Promise<void> {
  const tagId = ctx.newId();
  const stamp = auditStamp(ctx);
  await ctx.db
    .insertInto("tags")
    .values({ id: tagId, name, category: "theme", ...stamp })
    .execute();
  await ctx.db
    .insertInto("pack_tags")
    .values({ id: ctx.newId(), pack_id: packId, tag_id: tagId, source: "importer", ...stamp })
    .execute();
  await refreshPackSearch(ctx, packId);
}

test("a commit at any moment of a search leaves no older count behind", async (t) => {
  // Two connections are two processes as far as SQLite can tell.
  const { open } = await openDatabaseFolder(t);
  const [ctx, other] = [await open(), await open()];
  const wall = [{ name: "Wall" }];
  const searches = {
    facets: countFacets,
    shelves: (from: Context, filter: AssetFilter) => searchShelves(from, filter, SHELVES),
  };
  let serial = 0;
  for (const isNew of [true, false]) {
    for (const [name, search] of Object.entries(searches)) {
      let moment = 1;
      for (; ; moment += 1) {
        serial += 1;
        const tag = `Tag ${serial}`;
        const filter = { query: "wall", tags: [tag] };
        if (!isNew) await addPack(other, `Before ${serial}`, wall, { tags: [tag] });
        const commit = () =>
          inTransaction(other, async (tx) => {
            const packId = await addPack(tx, `Pack ${serial}`, wall, isNew ? { tags: [tag] } : {});
            if (!isNew) await addToCategory(tx, packId, tag);
          });
        let queries = 0;
        const hooked = withQueryHook(ctx, {
          after: async () => {
            queries += 1;
            if (queries === moment) await commit();
          },
        });
        await search(hooked, filter);
        if (queries < moment) break;

        const label = `${isNew ? "new tag" : "other category"}, ${name}, after query ${moment}`;
        const expected = isNew ? 1 : 2;
        assert.equal((await countFacets(hooked, filter)).total, expected, label);
        assert.equal((await searchShelves(hooked, filter, SHELVES)).items.length, expected, label);
      }
      assert.ok(moment > 3, `A search has more than ${moment - 1} queries to commit after.`);
    }
  }
});

test("only the last few results are kept, and the one used longest ago goes first", () =>
  withThreePacks(async (ctx) => {
    const reads: number[] = [];
    const use = (key: number) =>
      remember(ctx, String(key), async () => {
        reads.push(key);
      });
    for (const key of [1, 2, 3, 4, 5, 6, 7, 8]) await use(key);
    await use(1);
    assert.deepEqual(reads.splice(0), [1, 2, 3, 4, 5, 6, 7, 8]);
    await use(9);
    await use(1);
    await use(2);
    assert.deepEqual(reads, [9, 2]);
  }));

test("a change lets go of every result from before it", () =>
  withThreePacks(async (ctx) => {
    const readOnce = async () => new WeakRef(await remember(ctx, "old", async () => ({})));
    const old = await readOnce();
    await collectGarbage();
    assert.ok(old.deref(), "It is kept while nothing changes.");

    await addPack(ctx, "Four", [{ name: "Wall" }]);
    await remember(ctx, "another", async () => null);
    await collectGarbage();
    assert.equal(old.deref(), undefined);
  }));

/** Frees everything that nobody refers to any more. */
async function collectGarbage(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  // A weak reference keeps its target until the running task ends.
  await setImmediate();
  collect();
}
