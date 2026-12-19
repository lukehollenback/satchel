import assert from "node:assert/strict";
import { test } from "node:test";

import { sql } from "kysely";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { editAsset } from "../../src/query/edit-asset.ts";
import { editPack } from "../../src/query/edit-pack.ts";
import { EditConflictError, NameTakenError, NotFoundError } from "../../src/query/errors.ts";
import { getPack } from "../../src/query/pack-details.ts";
import {
  assignPackGroup,
  getPackGroup,
  type NamedGroup,
  PACK_GROUP_KINDS,
  PACK_GROUP_TABLES,
  type PackGroupKind,
  renamePackGroup,
} from "../../src/query/pack-groups.ts";
import { refreshAssetSearch } from "../../src/query/search-index.ts";
import { suggestNamed, suggestValues } from "../../src/query/suggestions.ts";
import { getTagNamed, removeTag, renameTag } from "../../src/query/tag-edits.ts";
import { replaceTags } from "../../src/query/tags.ts";
import {
  assertFormerNamesLead,
  assetNamed,
  contentOf,
  editAssetShown,
  editPackShown,
  namesFound,
  payloadsOf,
} from "../support/edits.ts";
import { killWhileOpening } from "../support/killed-process.ts";
import { openDatabaseFolder, openTestLibrary } from "../support/library.ts";
import { PAGES_ALLOWED } from "../support/licenses.ts";
import { addPack } from "../support/searchable-packs.ts";

async function withContext(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
    await assertFormerNamesLead(lib.ctx);
  } finally {
    await lib.close();
  }
}

async function groupOf(ctx: Context, kind: PackGroupKind, packId: string): Promise<NamedGroup> {
  return getPackGroup(ctx, kind, (await getPack(ctx, packId))[kind]?.id ?? "");
}

/** The tags of each asset itself, with who gave them. */
async function ownTags(ctx: Context): Promise<Readonly<Record<string, string>>> {
  const rows = await ctx.db
    .selectFrom("asset_tags")
    .innerJoin("assets", "assets.id", "asset_tags.asset_id")
    .innerJoin("tags", "tags.id", "asset_tags.tag_id")
    .select(["assets.name as asset", "tags.name", "asset_tags.source"])
    .orderBy("assets.name")
    .orderBy("tags.name")
    .execute();
  return Object.fromEntries(
    [...Map.groupBy(rows, (row) => row.asset)].map(([asset, tags]) => [
      asset,
      tags.map((tag) => `${tag.name}:${tag.source}`).join(" "),
    ]),
  );
}

for (const kind of PACK_GROUP_KINDS) {
  test(`AC-D8 AC-D13 a renamed ${kind} is found by its new name, and its folders stay`, () =>
    withContext(async (ctx) => {
      const one = await addPack(ctx, "Forest", [{ name: "Oak" }], { [kind]: "Nature" });
      await addPack(ctx, "Desert", [{ name: "Cactus" }], { [kind]: "Nature" });
      await addPack(ctx, "City", [{ name: "House" }]);
      const shown = await groupOf(ctx, kind, one);
      assert.deepEqual([shown.name, shown.packs, shown.assets], ["Nature", 2, 2]);
      const folders = () => ctx.db.selectFrom("packs").select("root_path").orderBy("id").execute();
      const before = await folders();
      const renaming = { id: shown.id, revision: shown.revision, name: "Outdoors" };
      assert.equal(await renamePackGroup(ctx, kind, renaming), shown.id);
      assert.deepEqual(await namesFound(ctx, "outdoors"), ["Cactus", "Oak"]);
      assert.deepEqual(await namesFound(ctx, "nature"), []);
      assert.deepEqual(await folders(), before);
      await assert.rejects(
        renamePackGroup(ctx, kind, { ...renaming, name: "Lost" }),
        EditConflictError,
      );
      const [event] = await payloadsOf(ctx, `${kind}.renamed`);
      assert.deepEqual(
        [event?.fields, event?.from.name, event?.to],
        [["name"], "Nature", "Outdoors"],
      );
      // Only the way of writing changes.
      const now = await groupOf(ctx, kind, one);
      await renamePackGroup(ctx, kind, {
        id: now.id,
        revision: now.revision,
        name: "OutDoors",
      });
      assert.equal((await groupOf(ctx, kind, one)).name, "OutDoors");
      assert.deepEqual(await ctx.db.selectFrom("former_names").select("name_key").execute(), [
        { name_key: "nature" },
      ]);
    }));
}

for (const kind of PACK_GROUP_KINDS) {
  test(`AC-D10 a ${kind} takes a name that is taken only by a merge`, () =>
    withContext(async (ctx) => {
      const one = await addPack(ctx, "Forest", [{ name: "Oak" }], { [kind]: "Nature" });
      const two = await addPack(ctx, "City", [{ name: "House" }], { [kind]: "Dry Lands" });
      const from = await groupOf(ctx, kind, one);
      const target = await groupOf(ctx, kind, two);
      const before = await contentOf(ctx);
      const renaming = { id: from.id, revision: from.revision, name: "dry  lands" };
      await assert.rejects(renamePackGroup(ctx, kind, renaming), (error) => {
        assert.ok(error instanceof NameTakenError);
        assert.deepEqual(error.taken, { id: target.id, name: "Dry Lands" });
        return true;
      });
      assert.deepEqual(await contentOf(ctx), before);
      await assert.rejects(
        renamePackGroup(ctx, kind, { ...renaming, name: "Deserts", mergeInto: target.id }),
        EditConflictError,
      );
      await assert.rejects(
        renamePackGroup(ctx, kind, { ...renaming, mergeInto: one }),
        NameTakenError,
      );
      assert.deepEqual(await contentOf(ctx), before);
      assert.equal(
        await renamePackGroup(ctx, kind, { ...renaming, mergeInto: target.id }),
        target.id,
      );
      assert.deepEqual(
        [(await groupOf(ctx, kind, one)).name, (await groupOf(ctx, kind, one)).packs],
        ["Dry Lands", 2],
      );
      await assert.rejects(getPackGroup(ctx, kind, from.id), NotFoundError);
      assert.deepEqual(await namesFound(ctx, "lands"), ["House", "Oak"]);
    }));
}

test("AC-D8 AC-D10 a tag is renamed and merged on packs and assets, each has it once", () =>
  withContext(async (ctx) => {
    const tree = (name: string, ...tags: string[]) => ({ name, tags });
    await addPack(ctx, "Forest", [tree("Oak", "tree", "plant"), tree("Pine", "tree")]);
    await addPack(ctx, "City", [tree("House"), tree("Ivy", "plant")], { tags: ["tree"] });
    await addPack(ctx, "Sea", [tree("Boat", "wood")]);
    await editAssetShown(ctx, await assetNamed(ctx, "Ivy"), { tags: ["plant", "climber"] });
    const shown = await getTagNamed(ctx, "TREE");
    assert.deepEqual([shown.name, shown.packs, shown.assets], ["tree", 2, 4]);

    const renamed = { id: shown.id, revision: shown.revision, name: "timber" };
    assert.equal(await renameTag(ctx, renamed), shown.id);
    assert.deepEqual(await namesFound(ctx, "timber"), ["House", "Ivy", "Oak", "Pine"]);
    assert.deepEqual(await namesFound(ctx, "tree"), []);
    assert.deepEqual(await namesFound(ctx, "wood"), ["Boat"]);

    const timber = await getTagNamed(ctx, "timber");
    const plant = await getTagNamed(ctx, "plant");
    const merging = { id: timber.id, revision: timber.revision, name: "Plant" };
    const before = await contentOf(ctx);
    await assert.rejects(renameTag(ctx, merging), NameTakenError);
    assert.deepEqual(await contentOf(ctx), before);
    const gone = { ...merging, name: "bush", mergeInto: plant.id };
    await assert.rejects(renameTag(ctx, gone), EditConflictError);
    await assert.rejects(renameTag(ctx, { ...merging, mergeInto: timber.id }), NameTakenError);
    assert.deepEqual(await contentOf(ctx), before);
    assert.equal(await renameTag(ctx, { ...merging, mergeInto: plant.id }), plant.id);
    assert.deepEqual(await ownTags(ctx), {
      Boat: "wood:importer",
      Ivy: "climber:human plant:importer",
      Oak: "plant:importer",
      Pine: "plant:importer",
    });
    assert.deepEqual(await namesFound(ctx, "plant"), ["House", "Ivy", "Oak", "Pine"]);
    assert.deepEqual(await namesFound(ctx, "timber"), []);
  }));

test("AC-D10 a tag that a person gave stays theirs after a merge", () =>
  withContext(async (ctx) => {
    await addPack(ctx, "Forest", [{ name: "Oak", tags: ["tree"] }]);
    await editAssetShown(ctx, await assetNamed(ctx, "Oak"), { tags: ["tree", "plant"] });
    const { id, revision } = await getTagNamed(ctx, "plant");
    const { id: mergeInto } = await getTagNamed(ctx, "tree");
    await renameTag(ctx, { id, revision, name: "tree", mergeInto });
    assert.deepEqual(await ownTags(ctx), { Oak: "tree:human" });
  }));

test("AC-D22 a tag is not removed from more or fewer assets than were shown", () =>
  withContext(async (ctx) => {
    await addPack(ctx, "Forest", [{ name: "Oak", tags: ["tree"] }]);
    const shown = await getTagNamed(ctx, "tree");
    await addPack(ctx, "City", [{ name: "Elm" }, { name: "Ash" }], { tags: ["tree"] });
    const now = await getTagNamed(ctx, "tree");
    assert.deepEqual([shown.assets, now.assets], [1, 3]);
    const before = await contentOf(ctx);
    for (const count of [shown.assets, 4]) {
      await assert.rejects(removeTag(ctx, { ...now, count }), (error) => {
        assert.ok(error instanceof EditConflictError);
        assert.match(
          error.message,
          new RegExp(`is on 3 assets now and not on ${count}, so it was`),
        );
        return true;
      });
    }
    assert.deepEqual(await contentOf(ctx), before);
    await removeTag(ctx, { ...now, count: 3 });
    await assert.rejects(getTagNamed(ctx, "tree"), NotFoundError);
  }));

test("AC-D8 AC-D14 a removed tag is gone from everything until a person types it again", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", [{ name: "Oak", tags: ["tree", "old"] }], {
      tags: ["tree"],
    });
    const { id, revision, assets } = await getTagNamed(ctx, "tree");
    await removeTag(ctx, { id, revision, count: assets });
    assert.deepEqual(await namesFound(ctx, "tree"), []);
    assert.deepEqual(await ownTags(ctx), { Oak: "old:importer" });
    assert.deepEqual(
      (await payloadsOf(ctx, "tag.removed")).map((event) => event.name),
      ["tree"],
    );

    // A pack that is imported later does not bring it back either.
    await addPack(ctx, "Grove", [{ name: "Elm", tags: ["Tree", "new"] }], { tags: ["tree"] });
    assert.deepEqual(await ownTags(ctx), { Elm: "new:importer", Oak: "old:importer" });
    await editPackShown(ctx, packId, { tags: ["tree"] });
    await addPack(ctx, "Park", [{ name: "Ash", tags: ["tree"] }]);
    assert.deepEqual(await namesFound(ctx, "tree"), ["Ash", "Oak"]);
  }));

for (const kind of PACK_GROUP_KINDS) {
  test(`AC-D14 former names of a ${kind} and a tag lead to the present one, however often it changed`, () =>
    withContext(async (ctx) => {
      const importer = withActor(ctx, IMPORTER);
      const packId = await addPack(ctx, "Forest", [{ name: "Oak", tags: ["a"] }], {
        [kind]: "A",
      });
      const assetId = await assetNamed(ctx, "Oak");
      const give = async (name: string): Promise<readonly (string | undefined)[]> => {
        await assignPackGroup(importer, kind, packId, name);
        const origin = { source: "importer", confidence: null } as const;
        await replaceTags(importer, "asset", [{ id: assetId, tags: [name], ...origin }]);
        return [(await getPack(ctx, packId))[kind]?.name, (await ownTags(ctx)).Oak];
      };
      const rename = async (name: string): Promise<void> => {
        const { id, revision } = await groupOf(ctx, kind, packId);
        await renamePackGroup(ctx, kind, { id, revision, name });
        const tagName = (await ownTags(ctx)).Oak?.split(":")[0] ?? "";
        const tag = await getTagNamed(ctx, tagName);
        await renameTag(ctx, { id: tag.id, revision: tag.revision, name });
      };
      await rename("B");
      await rename("C");
      for (const name of ["A", "b", "C"]) assert.deepEqual(await give(name), ["C", "C:importer"]);
      await rename("A");
      for (const name of ["A", "B", "c"]) assert.deepEqual(await give(name), ["A", "A:importer"]);

      // For a person, the old name is that of a new one, and sidecars mean that from then on.
      const other = await addPack(ctx, "City", [{ name: "House" }]);
      await editPackShown(ctx, other, { [kind]: "B", tags: ["B"] });
      assert.notEqual((await groupOf(ctx, kind, other)).id, (await groupOf(ctx, kind, packId)).id);
      assert.deepEqual(await give("B"), ["B", "B:importer"]);
    }));
}

test("AC-U191 a tag is found by a former name, unless another one has that name now", () =>
  withContext(async (ctx) => {
    const forest = await addPack(ctx, "Forest", [{ name: "Oak" }], { tags: ["tree", "plant"] });
    const rename = async (from: string, name: string, mergeInto?: string) => {
      const { id, revision } = await getTagNamed(ctx, from);
      return renameTag(ctx, { id, revision, name, mergeInto });
    };
    const id = await rename("tree", "timber");
    await rename("timber", "wood");
    for (const name of ["TREE", "timber", "wood"]) {
      const { name: present, ...found } = await getTagNamed(ctx, name);
      assert.deepEqual([present, found.id, found.packs, found.assets], ["wood", id, 1, 1]);
    }

    const other = await addPack(ctx, "City", [{ name: "House" }]);
    await editPackShown(ctx, other, { tags: ["tree"] });
    assert.notEqual((await getTagNamed(ctx, "tree")).id, id);
    assert.equal((await getTagNamed(ctx, "timber")).id, id);

    const plant = await rename("timber", "plant", (await getTagNamed(ctx, "plant")).id);
    assert.equal((await getTagNamed(ctx, "wood")).id, plant);
    await editPackShown(ctx, forest, { tags: [] });
    for (const name of ["plant", "wood"]) {
      await assert.rejects(getTagNamed(ctx, name), NotFoundError, "Nothing has it any more.");
    }
    const tree = await getTagNamed(ctx, "tree");
    await removeTag(ctx, { id: tree.id, revision: tree.revision, count: tree.assets });
    await assert.rejects(getTagNamed(ctx, "tree"), NotFoundError);
  }));

test("a name that only an unused tag has is free", () =>
  withContext(async (ctx) => {
    await addPack(ctx, "Forest", [{ name: "Oak", tags: ["tree", "plant"] }]);
    await editAssetShown(ctx, await assetNamed(ctx, "Oak"), { tags: ["tree"] });
    const { id, revision } = await getTagNamed(ctx, "tree");
    assert.equal(await renameTag(ctx, { id, revision, name: "plant" }), id);
    assert.deepEqual(await ownTags(ctx), { Oak: "plant:importer" });
  }));

test("AC-D14 a name that an unused tag leaves takes the former names of that tag along", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", [
      { name: "Oak", tags: ["tree"] },
      { name: "Fern", tags: ["plant"] },
    ]);
    await renameTag(ctx, { ...(await getTagNamed(ctx, "tree")), name: "wood" });
    await editAssetShown(ctx, await assetNamed(ctx, "Oak"), { tags: [] });
    await renameTag(ctx, { ...(await getTagNamed(ctx, "plant")), name: "wood" });
    await assertFormerNamesLead(ctx);
    const origin = { source: "importer", confidence: null } as const;
    const importer = withActor(ctx, IMPORTER);
    await replaceTags(importer, "pack", [{ id: packId, tags: ["tree"], ...origin }]);
    const { tags } = await getPack(ctx, packId);
    assert.deepEqual(
      tags.map((tag) => tag.name),
      ["wood"],
    );
  }));

test("AC-D12 an edit during a rename waits for it, and is refused only about the same thing", () =>
  withContext(async (ctx) => {
    await addPack(ctx, "Forest", [
      { name: "Oak", tags: ["old"] },
      { name: "Pine", tags: ["old"] },
    ]);
    const [oak, pine] = [await assetNamed(ctx, "Oak"), await assetNamed(ctx, "Pine")];
    const [shownOak, shownPine] = [await getAsset(ctx, oak), await getAsset(ctx, pine)];
    const elm = await addPack(ctx, "City", [{ name: "Elm" }]);
    const shownElm = await getPack(ctx, elm);
    const order: string[] = [];
    const note = (step: string) => () => order.push(step);
    const tag = await getTagNamed(ctx, "old");
    // Transactions follow each other in the order in which they were asked for.
    const renaming = renameTag(ctx, { ...tag, name: "ancient" }).then(note("renamed"));
    const other = editPack(
      ctx,
      { packId: elm, revision: shownElm.editRevision, fields: { name: "Town" } },
      PAGES_ALLOWED,
    ).then(note("edited"));
    const same = editAsset(
      ctx,
      { assetId: oak, revision: shownOak.editRevision, fields: { tags: ["old", "big"] } },
      PAGES_ALLOWED,
    );
    await assert.rejects(same, EditConflictError);
    await Promise.all([renaming, other]);
    assert.deepEqual(order, ["renamed", "edited"]);
    assert.equal((await getPack(ctx, elm)).name, "Town");
    assert.deepEqual(await ownTags(ctx), { Oak: "ancient:importer", Pine: "ancient:importer" });
    assert.notEqual((await getAsset(ctx, pine)).editRevision, shownPine.editRevision);
  }));

test("tags that differ only in case are renamed and removed as one", () =>
  withContext(async (ctx) => {
    await addPack(ctx, "Forest", [{ name: "Oak", tags: ["tree"] }, { name: "Pine" }]);
    // An earlier version could store both.
    const [row] = await ctx.db.selectFrom("tags").selectAll().execute();
    assert.ok(row);
    const twin = { ...row, id: ctx.newId(), name: "Tree" };
    await ctx.db.insertInto("tags").values(twin).execute();
    const uses = await ctx.db.selectFrom("asset_tags").selectAll().execute();
    const pine = await assetNamed(ctx, "Pine");
    const copies = uses.flatMap((use) =>
      [use.asset_id, pine].map((asset_id) => ({
        ...use,
        id: ctx.newId(),
        asset_id,
        tag_id: twin.id,
      })),
    );
    await ctx.db.insertInto("asset_tags").values(copies).execute();
    const { id, revision, assets } = await getTagNamed(ctx, "tree");
    assert.deepEqual([id, assets], [row.id, 2]);
    await renameTag(ctx, { id, revision, name: "Wood" });
    assert.deepEqual(await ownTags(ctx), { Oak: "Wood:importer", Pine: "Wood:importer" });
    assert.equal((await ctx.db.selectFrom("tags").select("id").execute()).length, 1);
  }));

for (const kind of PACK_GROUP_KINDS) {
  test(`AC-D12 a process that dies while it renames a ${kind} leaves the old state and a whole index`, async (t) => {
    const { file, open } = await openDatabaseFolder(t);
    const ctx = await open();
    for (const name of ["Forest", "City", "Sea"]) {
      await addPack(ctx, name, [{ name }], { [kind]: "Nature" });
    }
    const before = await contentOf(ctx);
    const urlOf = (path: string) =>
      JSON.stringify(new URL(`../../src/${path}`, import.meta.url).href);
    // The first pack is written already when it dies at the second.
    await killWhileOpening(
      file,
      'insert into "assets_fts"',
      2,
      `const { createContext } = await import(${urlOf("db/database.ts")});
      const { getPackGroup, renamePackGroup } = await import(${urlOf("query/pack-groups.ts")});
      const ctx = createContext(db, { source: "human", name: "test" });
      const { id } = await db.selectFrom("${PACK_GROUP_TABLES[kind]}").select("id").executeTakeFirstOrThrow();
      await renamePackGroup(ctx, "${kind}", { ...(await getPackGroup(ctx, "${kind}", id)), name: "Outdoors" });`,
    );
    assert.deepEqual(await contentOf(ctx), before);
    assert.deepEqual(await namesFound(ctx, "outdoors"), []);
    assert.deepEqual(await namesFound(ctx, "nature"), ["City", "Forest", "Sea"]);
  });
}

test("AC-D12 the parts of the index of words are joined while edits go on", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", [{ name: "Oak" }]);
    const id = await assetNamed(ctx, "Oak");
    for (let edit = 0; edit < 100; edit += 1) await refreshAssetSearch(ctx, packId, [id]);
    const { rows } = await sql<{ count: number }>`
      SELECT count(DISTINCT segid) AS count FROM assets_fts_idx
    `.execute(ctx.db);
    assert.ok((rows[0]?.count ?? 100) < 20, `${rows[0]?.count} parts after 100 edits`);
    assert.deepEqual(await namesFound(ctx, "oak"), ["Oak"]);
  }));

test("AC-D18 suggestions begin with the text, the most used first", () =>
  withContext(async (ctx) => {
    const vendors = ["Blue Sky", "blue sky", "Bluebird", "Red", ...Array(25).fill("Z")];
    for (const [index, vendor] of vendors.entries()) {
      const packId = await addPack(ctx, `Pack ${index}`, [{ name: `Asset ${index}` }]);
      const name = vendor === "Z" ? `Z${index}` : vendor;
      await editPackShown(ctx, packId, { vendor: name, collection: index < 3 ? "Sky" : null });
    }
    assert.deepEqual(await suggestValues(ctx, "vendor", "BLUE"), [
      { name: "Blue Sky", count: 2 },
      { name: "Bluebird", count: 1 },
    ]);
    assert.deepEqual(await suggestValues(ctx, "vendor", "sky"), []);
    assert.equal((await suggestValues(ctx, "vendor")).length, 20);
    assert.deepEqual(await suggestValues(ctx, "collection"), [{ name: "Sky", count: 3 }]);
    await editAssetShown(ctx, await assetNamed(ctx, "Asset 1"), { style: "Low Poly" });
    assert.deepEqual(await suggestValues(ctx, "style", "low p"), [{ name: "Low Poly", count: 1 }]);
  }));

test("AC-D18 a pack and a license are suggested by any word of their names, the largest first", () =>
  withContext(async (ctx) => {
    const trees = ["Oak", "Elm", "Ash"].map((name) => ({ name }));
    const forest = await addPack(ctx, "Deep_Forest 2", trees, { license: "proposed" });
    const desert = await addPack(ctx, "Forest Floor", [{ name: "Moss" }]);
    await addPack(ctx, "Reforested", [{ name: "Pine" }]);
    await addPack(ctx, "Forest Notes", [{ name: "Readme", status: "ignored" }]);
    const found = [
      { id: forest, name: "Deep_Forest 2", count: 3 },
      { id: desert, name: "Forest Floor", count: 1 },
    ];
    assert.deepEqual(await suggestNamed(ctx, "pack", "FOR"), found);
    assert.deepEqual(await suggestNamed(ctx, "pack", "forest f"), [found[1]]);
    // However the words are separated, and also as one word.
    for (const typed of ["deep for", "deepfor", "forest2", "deep-forest 2"]) {
      assert.deepEqual(await suggestNamed(ctx, "pack", typed), [found[0]], typed);
    }
    assert.deepEqual(await suggestNamed(ctx, "pack", "orest"), []);
    assert.deepEqual(await suggestNamed(ctx, "pack", "forest deep"), []);
    assert.equal((await suggestNamed(ctx, "pack")).length, 3);

    const mit = (await getPack(ctx, forest)).license?.id ?? "";
    const license = { id: mit, name: "MIT License", count: 3 };
    assert.deepEqual(await suggestNamed(ctx, "license", "lic"), [license]);
    assert.deepEqual(await suggestNamed(ctx, "license"), [license]);

    for (let n = 1; n <= 25; n += 1) await addPack(ctx, `Cave ${n}`, [{ name: "Bat" }]);
    const caves = await suggestNamed(ctx, "pack", "cave");
    assert.equal(caves.length, 20);
    // Equally large ones are in the natural order of their names.
    assert.deepEqual(
      [caves[0]?.name, caves[1]?.name, caves[9]?.name],
      ["Cave 1", "Cave 2", "Cave 10"],
    );
  }));
