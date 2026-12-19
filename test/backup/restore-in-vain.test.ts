import assert from "node:assert/strict";
import { test } from "node:test";

import { requestRestore } from "../../src/backup/restore.ts";
import type { Context } from "../../src/context.ts";
import { listInbox } from "../../src/query/inbox.ts";
import { getPackGroup, PACK_GROUP_TABLES, renamePackGroup } from "../../src/query/pack-groups.ts";
import { readPackRecord } from "../../src/query/pack-record.ts";
import { getTagNamed, removeTag, renameTag } from "../../src/query/tag-edits.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { exportAll, foretell, restoreShown, shown, withSent } from "../support/backups.ts";
import { assetNamed, editDetailsShown } from "../support/edits.ts";
import { mergeShown } from "../support/grouping.ts";
import { scanAndImport } from "../support/importing.ts";
import { licenseIdOf, propose } from "../support/licenses.ts";
import { makePng } from "../support/media.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

/** Gives the collection, the vendor, the tags and the license of the sidecars other names, or none. */
async function renameEverything(ctx: Context): Promise<void> {
  for (const [kind, name] of [
    ["collection", "Tilesets"],
    ["vendor", "Red Rock"],
  ] as const) {
    const groups = ctx.db.selectFrom(PACK_GROUP_TABLES[kind]).select("id");
    const { id, revision } = await getPackGroup(
      ctx,
      kind,
      (await groups.executeTakeFirstOrThrow()).id,
    );
    await renamePackGroup(ctx, kind, { id, revision, name });
  }
  const forrest = await getTagNamed(ctx, "forrest");
  await renameTag(ctx, { id: forrest.id, revision: forrest.revision, name: "forest" });
  const junk = await getTagNamed(ctx, "junk");
  await removeTag(ctx, { id: junk.id, revision: junk.revision, count: junk.assets });
  await editDetailsShown(ctx, await licenseIdOf(ctx, "house-license"), { name: "House Rules" });
}

const readFormer = ({ db }: Context) =>
  db.selectFrom("former_names").select(["name_key", "target_id"]).orderBy("name_key").execute();

async function readAsset(ctx: Context, path: string) {
  const file = await ctx.db
    .selectFrom("files")
    .select("pack_id")
    .where("rel_path", "=", path)
    .executeTakeFirstOrThrow();
  const { assets } = await readPackRecord(ctx, file.pack_id);
  return assets.find((asset) => asset.primaryPath === path) ?? assert.fail(path);
}

// What a sidecar says and no restore can use. The next export would not have it.

const FILES = { "x/a.dat": "a", "y/a.dat": "b", "b.dat": "c", "c.dat": "d", "d.dat": "e" };

test("AC-S32 what fits no file or more than one is named before a restore, and not after it", () => {
  const sidecar = JSON.stringify(
    sidecarJson(
      { name: "Forest" },
      [
        { files: ["a.dat"], name: "Either" },
        { files: ["gone.dat"], name: "My Work", description: "Hours of it." },
        { files: ["b.dat", "x/a.dat", "lost.dat"], name: "First" },
        { files: ["b.dat", "y/a.dat"], name: "Second" },
        { files: ["b.dat"], name: "Third" },
        { files: ["c.dat"], name: "Fourth" },
        { files: ["c.dat"], name: "Fifth" },
      ],
      { archive: { name: "forest.zip", sha256: "0".repeat(64) } },
    ),
  );
  return withSent({ forest: { files: FILES, sidecar } }, async (lib, [id = ""]) => {
    const foretold = await foretell(lib, id);
    assert.deepEqual(foretold.leftOut, [
      { path: "gone.dat", reason: "no_file" },
      { path: "lost.dat", reason: "no_file" },
      { path: "a.dat", reason: "several_files" },
      { path: "b.dat", reason: "other_entry" },
      { path: "b.dat", reason: "other_entry" },
      { path: "c.dat", reason: "other_entry" },
    ]);
    assert.deepEqual([foretold.moreLeftOut, foretold.isOtherArchive], [0, true]);
    const isListed = async () => (await listInbox(lib.ctx)).some((item) => item.type === "sidecar");
    assert.equal(await isListed(), true);
    await restoreShown(lib, foretold);
    // Now a person has seen what is dropped.
    assert.equal(await isListed(), false);
    const done = await exportAll(lib);
    assert.deepEqual([done.written, done.leftOut], [1, []]);
    const own = await foretell(lib, id);
    assert.deepEqual([own.leftOut, own.isOtherArchive, own.changes], [[], false, []]);
  });
});

test("AC-S32 an entry whose files have different licenses is named, and two for one asset", () =>
  withSent(
    {
      forest: {
        files: FILES,
        sidecar: sidecarJson({}, [{ files: ["b.dat", "c.dat"], name: "Both" }]),
      },
    },
    async (lib, [id = ""]) => {
      const { ctx, config } = lib;
      await writeSidecar(
        lib,
        "forest.zip",
        sidecarJson({}, [
          { files: ["b.dat", "c.dat"], name: "Both" },
          { files: ["c.dat", "d.dat"], name: "Pair" },
        ]),
      );
      const request = shown(await foretell(lib, id));
      await mergeShown(ctx, await assetNamed(ctx, "Both"), [await assetNamed(ctx, "D")]);
      await propose(ctx, id, await licenseIdOf(ctx, "mit"), ["Both"]);
      const { leftOut } = await foretell(lib, id);
      assert.deepEqual(leftOut, [{ path: "c.dat", reason: "other_entry" }]);
      assert.equal((await requestRestore(ctx, config, [request])).queued, 0);

      await writeSidecar(
        lib,
        "forest.zip",
        sidecarJson({}, [{ files: ["c.dat", "x/a.dat"], name: "Pair" }]),
      );
      assert.deepEqual((await foretell(lib, id)).leftOut, [
        { path: "c.dat", reason: "mixed_licenses" },
      ]);
    },
  ));

test("AC-S32 two entries that describe one asset are told, because it takes only one", async () => {
  const image = await makePng(8, 8);
  const files = Object.fromEntries([0, 1, 2].map((frame) => [`walk_0${frame}.png`, image]));
  const entries = [
    { files: ["walk_02.png"], name: "Last" },
    { files: ["walk_01.png"], name: "Middle" },
  ];
  await withSent(
    { forest: { files, sidecar: sidecarJson({}, entries) } },
    async (lib, [id = ""]) => {
      assert.deepEqual((await foretell(lib, id)).leftOut, [
        { path: "walk_02.png", reason: "other_entry" },
      ]);
    },
  );
});

test("AC-S34 a restore takes names that a person changed as an import does, and keeps them", () => {
  const license = {
    name: "House License",
    state: "confirmed",
    terms: { commercial_use: { value: "yes" } },
  };
  const sidecar = sidecarJson(
    { collection: "Tiles", vendor: "Blue Sky", tags: ["forrest", "junk"], license },
    [{ files: ["b.dat"], tags: ["junk"] }],
    { provenance: { source: "human", actor: "owner" } },
  );
  const named = sidecarJson({ license: { ...license, slug: "house-license" } });
  return withSent(
    {
      forest: { files: { "a.dat": "a", "b.dat": "b" }, sidecar },
      castle: { files: { "c.dat": "c" }, sidecar },
      cave: { files: { "d.dat": "d" }, sidecar: named },
    },
    async (lib, [forest = "", , cave = ""]) => {
      const { ctx } = lib;
      await renameEverything(ctx);
      const former = await readFormer(ctx);
      assert.equal(former.length, 5);
      await scanAndImport(lib);
      for (const id of [forest, cave]) {
        const foretold = await foretell(lib, id);
        const names = ["license", "collection", "vendor", "name", "tags"];
        const found = foretold.changes.filter(
          ({ subject, field, isRecord }) =>
            names.includes(field) && subject.about !== "asset" && !isRecord,
        );
        assert.deepEqual(found, []);
        await restoreShown(lib, foretold);
      }
      const { db } = ctx;
      const namesOf = async (table: "collections" | "vendors" | "tags") =>
        (await db.selectFrom(table).select("name").execute()).map((row) => row.name);
      assert.deepEqual(
        [await namesOf("collections"), await namesOf("vendors"), await namesOf("tags")],
        [["Tilesets"], ["Red Rock"], ["forest"]],
      );
      const licenses = await db
        .selectFrom("licenses")
        .select("name")
        .where("is_curated", "=", 0)
        .execute();
      assert.deepEqual(licenses, [{ name: "House Rules" }]);
      assert.deepEqual(await readFormer(ctx), former, "All old names are still known.");
      const packs = await db.selectFrom("packs").select("license_state").execute();
      assert.deepEqual(packs.map((pack) => pack.license_state).sort(), [
        "confirmed",
        "confirmed",
        "proposed",
      ]);
      const { provenance } = await readAsset(ctx, "b.dat");
      assert.equal(provenance.get("tags"), undefined, "Nobody said that it has no tags.");
    },
  );
});

test("AC-S32 everything else that a restore drops is named with the reason", () => {
  const yes = { commercial_use: { value: "yes" } };
  const no = { commercial_use: { value: "no", note: "Ask first." } };
  const house = { name: "House License", state: "confirmed", terms: yes };
  const sidecar = sidecarJson(
    { license: house },
    [
      { files: ["b.dat"], license: { ...house, terms: no } },
      { files: ["d.dat"], license: { ...house, terms: no } },
      { files: ["c.dat"], license: { slug: "mit", name: "Our Own Text" } },
      { files: ["x/a.dat", "y/a.dat"], name: "Pair", frames: [7, 3], forms: ["big", null] },
    ],
    { licenses: [{ name: "Nobody's License", terms: no }] },
  );
  return withSent({ forest: { files: FILES, sidecar } }, async (lib, [id = ""]) => {
    const foretold = await foretell(lib, id);
    assert.deepEqual(foretold.leftOut, [
      { path: "x/a.dat", reason: "same_group" },
      { path: "House License", reason: "license_twice" },
      { path: "Our Own Text", reason: "other_license" },
      { path: "House License", reason: "confirmation" },
      { path: "Nobody's License", reason: "unnamed_license" },
    ]);
    await restoreShown(lib, foretold);
    assert.equal((await exportAll(lib)).originals, 1, "All of it is in the original.");
  });
});

test("AC-S32 what a restore takes over is not named, also for a license with another name now", () => {
  const license = { slug: "house-license", name: "House License", state: "confirmed" };
  const terms = Object.fromEntries(LICENSE_TERMS.map(({ key }) => [key, { value: "yes" }]));
  const entries = [{ files: ["x/a.dat", "y/a.dat"], name: "Pair", frames: [0, 1] }];
  const sidecar = sidecarJson({ license }, entries, {
    licenses: [{ slug: "house-license", name: "House License", terms }],
  });
  return withSent({ forest: { files: FILES, sidecar } }, async (lib, [id = ""]) => {
    const { ctx } = lib;
    await ctx.db
      .updateTable("files")
      .set({ frame_index: 0 })
      .where("rel_path", "=", "x/a.dat")
      .execute();
    await ctx.db
      .updateTable("files")
      .set({ frame_index: 1 })
      .where("rel_path", "=", "y/a.dat")
      .execute();
    await editDetailsShown(ctx, await licenseIdOf(ctx, "house-license"), { name: "House Rules" });
    const { leftOut, confirmed } = await foretell(lib, id);
    assert.deepEqual([leftOut, confirmed.length], [[], 1]);
  });
});

test("AC-S34 of two names of one tag the present one says who gave it, then a person", async (t) => {
  const given = ([first, second]: readonly [string, string]) =>
    sidecarJson({
      tags: ["forrest", "woods"],
      tag_sources: [
        { tag: "forrest", source: first, confidence: 0.5 },
        { tag: "woods", source: second },
      ],
    });
  const cases = [
    { name: "the present one", names: ["woods"], sources: ["human", "agent"], source: "agent" },
    {
      name: "the one of a person",
      names: ["woods", "forest"],
      sources: ["agent", "human"],
      source: "human",
    },
  ] as const;
  for (const { name, names, sources, source } of cases) {
    await t.test(name, () =>
      withSent(
        { forest: { files: { "a.dat": "a" }, sidecar: sidecarJson({ tags: ["forrest"] }) } },
        async (lib, [id = ""]) => {
          const { ctx } = lib;
          let present = "forrest";
          for (const next of names) {
            const { id: tagId, revision } = await getTagNamed(ctx, present);
            await renameTag(ctx, { id: tagId, revision, name: next });
            present = next;
          }
          await writeSidecar(lib, "forest.zip", given(sources));
          await restoreShown(lib, await foretell(lib, id));
          const { tags } = await readPackRecord(ctx, id);
          assert.deepEqual(
            tags.map((tag) => [tag.name, tag.source]),
            [[present, source]],
          );
        },
      ),
    );
  }
});

test("AC-S20 AC-S32 a new license that the sidecar names twice is restored as it was shown", () => {
  const copies = [{ source: "web_page", text: "Do what you like.", url: "https://example.com/l" }];
  const twice = (value: string) => ({
    name: "Brand New License",
    copies,
    terms: { commercial_use: { value } },
  });
  return withSent({ forest: { files: FILES } }, async (lib, [id = ""]) => {
    const entries = [{ files: ["b.dat"], license: twice("no") }];
    await writeSidecar(lib, "forest.zip", sidecarJson({ license: twice("yes") }, entries));
    const foretold = await foretell(lib, id);
    assert.deepEqual(foretold.leftOut, [{ path: "Brand New License", reason: "license_twice" }]);
    await restoreShown(lib, foretold);
  });
});
