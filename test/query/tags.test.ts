import assert from "node:assert/strict";
import { test } from "node:test";

import { countFacets } from "../../src/query/search.ts";
import { suggestTags } from "../../src/query/tags.ts";
import { openTestLibrary } from "../support/library.ts";
import { addPack } from "../support/searchable-packs.ts";

test("AC-U109 the tags that begin with the typed text come with their assets, most used first", async () => {
  const lib = await openTestLibrary();
  try {
    const { ctx } = lib;
    const wall = { name: "Wall", tags: ["stone"] };
    await addPack(ctx, "Castle", [wall, { ...wall, status: "ignored" }, { name: "Gate" }], {
      tags: ["Stone Age"],
    });
    // Both the pack and its asset have the tag, and it is counted once.
    await addPack(ctx, "Quarry", [wall, wall, { name: "Cart", tags: ["Steel", "wood"] }], {
      tags: ["stone"],
    });
    await addPack(ctx, "Ruins", [{ name: "Arch", status: "ignored", tags: ["stucco"] }]);
    // An older library can have the same tag in two spellings.
    const { id } = await ctx.db
      .selectFrom("tags")
      .selectAll()
      .where("name", "=", "Steel")
      .executeTakeFirstOrThrow()
      .then(async ({ id: _, ...row }) => {
        const twin = { ...row, id: ctx.newId(), name: "steel" };
        await ctx.db.insertInto("tags").values(twin).execute();
        return twin;
      });
    const link = await ctx.db.selectFrom("pack_tags").selectAll().executeTakeFirstOrThrow();
    const { id: quarry } = await ctx.db
      .selectFrom("packs")
      .select("id")
      .where("name", "=", "Quarry")
      .executeTakeFirstOrThrow();
    const twin = { ...link, id: ctx.newId(), pack_id: quarry, tag_id: id };
    await ctx.db.insertInto("pack_tags").values(twin).execute();

    const found = await suggestTags(ctx, "ST");
    assert.deepEqual(found, [
      { name: "stone", count: 4 },
      { name: "Steel", count: 3 },
      { name: "Stone Age", count: 2 },
    ]);
    for (const { name, count } of found) {
      assert.equal((await countFacets(ctx, { tags: [name] })).total, count, "As the filter finds.");
    }
    assert.deepEqual(await suggestTags(ctx, "stone a"), [{ name: "Stone Age", count: 2 }]);
    for (const typed of ["tone", " ", "%", "stucco"]) {
      assert.deepEqual(await suggestTags(ctx, typed), [], typed);
    }
    const many = Array.from({ length: 30 }, (_, n) => `zone ${n}`);
    await addPack(ctx, "Map", [{ name: "Map", tags: many }]);
    assert.equal((await suggestTags(ctx, "z")).length, 20);
  } finally {
    await lib.close();
  }
});
