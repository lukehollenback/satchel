import assert from "node:assert/strict";
import { test } from "node:test";

import { inTransaction } from "../../src/db/database.ts";
import { countFacets, searchShelves } from "../../src/query/search.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { openDatabaseFolder } from "../support/library.ts";
import { recordStatements } from "../support/query-hook.ts";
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
      const counts = statements.filter((text) => /GROUP BY/i.test(text));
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
