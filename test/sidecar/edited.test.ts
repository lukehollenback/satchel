import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { writeFields } from "../../src/query/fields.ts";
import { getLicense } from "../../src/query/license-admin.ts";
import { ensureLicense } from "../../src/query/licenses.ts";
import { getPack } from "../../src/query/pack-details.ts";
import {
  getPackGroup,
  PACK_GROUP_KINDS,
  PACK_GROUP_TABLES,
  renamePackGroup,
} from "../../src/query/pack-groups.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { writeZip } from "../support/archives.ts";
import {
  applyLate,
  assetNamed,
  editAssetShown,
  editDetailsShown,
  editPackShown,
  originsOf,
} from "../support/edits.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import {
  archiveRows,
  assetRows,
  filesUnder,
  type ImportLibrary,
  packRows,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { confirmShown, licenseIdOf } from "../support/licenses.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

// What a person edited stays as they left it, whatever comes later (AC-D6).

type Json = Record<string, unknown>;

const LICENSE = { name: "Example License" };

/** Imports a pack with one file for each of these names. */
async function importPack(
  lib: ImportLibrary,
  names: readonly string[],
  sidecar: Json | null = null,
): Promise<{ readonly packId: string; readonly late: (sidecar: Json) => Promise<unknown> }> {
  const files = Object.fromEntries(names.map((name) => [`${name}.dat`, name]));
  await writeZip(await lib.inDownloads("pack.zip"), files);
  if (sidecar) await writeSidecar(lib, "pack.zip", sidecar);
  await scanAndImport(lib);
  const [archive] = await archiveRows(lib.ctx);
  assert.equal(archive?.state, "imported", archive?.error ?? "");
  const archiveId = archive?.id ?? "";
  return {
    packId: archive?.pack_id ?? "",
    late: (later) => applyLate(lib.ctx, archiveId, later),
  };
}

const PACK = {
  vendor: "Example Studio",
  collection: "Nature",
  description: "Trees.",
  source_url: "https://example.com/pack",
  version: "1",
  tags: ["green"],
  license: LICENSE,
};
const OAK = {
  files: ["oak.dat"],
  name: "Their Oak",
  kind: "sprite",
  description: "Theirs.",
  style: "painted",
  tags: ["leaf"],
  license: { name: "MIT" },
};

const packForm = async (ctx: Context, id: string) => {
  const { name, vendor, collection, description, sourceUrl, version, ...pack } = await getPack(
    ctx,
    id,
  );
  const tags = pack.tags.map((tag) => tag.name);
  const license = pack.license && [pack.license.name, pack.license.state];
  return {
    name,
    vendor: vendor?.name ?? null,
    collection: collection?.name,
    description,
    sourceUrl,
    version,
    tags,
    license,
  };
};
const assetForm = async (ctx: Context, id: string) => {
  const { name, kind, description, style, ...asset } = await getAsset(ctx, id);
  const tags = asset.tags.filter((tag) => !tag.isFromPack).map((tag) => tag.name);
  const license = asset.license && [asset.license.name, asset.license.state, asset.hasOwnLicense];
  const main = asset.files.find((file) => file.isPrimary)?.path;
  return { name, kind, description, style, tags, license, main };
};

test("AC-D6 AC-D4 emptied fields stay empty after a late sidecar and a rescan", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const sidecar = sidecarJson(PACK, [OAK]);
    const { packId, late } = await importPack(lib, ["oak", "elm"], sidecar);
    const id = await assetNamed(ctx, "Their Oak");
    assert.deepEqual((await assetForm(ctx, id)).license, ["MIT License", "proposed", true]);
    await editPackShown(ctx, packId, {
      vendor: null,
      collection: null,
      description: null,
      sourceUrl: null,
      version: null,
      tags: [],
      licenseId: null,
    });
    await editAssetShown(ctx, id, {
      name: "Oak",
      kind: "icon",
      description: null,
      style: null,
      tags: [],
      licenseId: null,
    });
    const emptied = {
      pack: {
        name: "Forest Tiles",
        vendor: null,
        collection: undefined,
        description: null,
        sourceUrl: null,
        version: null,
        tags: [],
        license: null,
      },
      asset: {
        name: "Oak",
        kind: "icon",
        description: null,
        style: null,
        tags: [],
        license: null,
        main: "oak.dat",
      },
    };
    const check = async (when: string): Promise<void> => {
      const now = { pack: await packForm(ctx, packId), asset: await assetForm(ctx, id) };
      assert.deepEqual(now, emptied, when);
    };
    await check("after the edit");
    await late(sidecar);
    await check("after a late sidecar");
    const elm = { files: ["elm.dat"], name: "Elm", license: LICENSE };
    await late(sidecarJson({ ...PACK, status: "analyzed" }, [OAK, elm]));
    await check("after another one");
    await scanAndImport(lib);
    await check("after a rescan");
    // What the person did not decide about is written as ever.
    assert.equal((await getAsset(ctx, id)).status, "analyzed");
  }));

test("AC-D19 no later sidecar replaces what a person accepted as it was", () =>
  withImportLibrary(async (lib) => {
    const { packId, late } = await importPack(lib, ["oak"], sidecarJson(PACK, [OAK]));
    const id = await assetNamed(lib.ctx, "Their Oak");
    const asset = await assetForm(lib.ctx, id);
    const pack = await packForm(lib.ctx, packId);
    const { name, kind, description, style, tags } = asset;
    const own = await getAsset(lib.ctx, id);
    const licenseId = own.license?.id ?? "";
    await editAssetShown(lib.ctx, id, { name, kind, description, style, tags, licenseId });
    const { vendor, sourceUrl, version, collection = null } = pack;
    const packLicense = (await getPack(lib.ctx, packId)).license?.id ?? "";
    await editPackShown(lib.ctx, packId, {
      ...{ vendor, sourceUrl, version, collection, tags: pack.tags },
      ...{ description: pack.description, licenseId: packLicense },
    });
    const otherPack = { vendor: "Other Studio", collection: "City", description: "Houses." };
    const otherOak = { files: ["oak.dat"], name: "Elm", kind: "icon", description: "Another." };
    await late(
      sidecarJson(
        {
          ...{ ...otherPack, source_url: "https://example.com/other", version: "2" },
          ...{ tags: ["red"], license: { name: "MIT" } },
        },
        [{ ...otherOak, style: "flat", tags: ["bark"], license: LICENSE }],
      ),
    );
    assert.deepEqual(await assetForm(lib.ctx, id), asset);
    assert.deepEqual(await packForm(lib.ctx, packId), pack);
    const origins = await originsOf(lib.ctx, id);
    assert.deepEqual([origins.name, origins.style], ["importer", "importer"]);
  }));

test("AC-D19 a main file that a sidecar chose can be accepted", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const set = { name: "Set", files: ["a.dat", "b.dat", "c.dat"] };
    const sidecarWith = (file: string) => sidecarJson({}, [{ ...set, primary_file: file }]);
    const { late } = await importPack(lib, ["a", "b", "c"], sidecarWith("b.dat"));
    const id = await assetNamed(ctx, "Set");
    const main = async () => (await getAsset(ctx, id)).files.find((file) => file.isPrimary);
    assert.equal((await main())?.path, "b.dat");
    assert.equal((await originsOf(ctx, id)).primary_file, "importer");
    await late(sidecarWith("c.dat"));
    assert.equal((await main())?.path, "c.dat");
    await editAssetShown(ctx, id, { primaryFileId: (await main())?.id ?? "" });
    await late(sidecarWith("a.dat"));
    assert.equal((await main())?.path, "c.dat");

    // It is said about this file only, so it goes when the file does.
    await splitShown(ctx, id, ["c.dat"], "Alone");
    assert.equal((await originsOf(ctx, id)).primary_file, undefined);
    assert.equal((await originsOf(ctx, await assetNamed(ctx, "Alone"))).primary_file, "importer");
  }));

test("a value that nobody can see in a sidecar is none", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const invisible = "\u200b\u2800";
    const pack = { vendor: invisible, collection: invisible, version: invisible };
    const entry = { files: ["a.dat"], name: invisible, style: invisible };
    const { packId } = await importPack(lib, ["a"], sidecarJson(pack, [entry]));
    const { vendor, collection, version } = await getPack(ctx, packId);
    assert.deepEqual([vendor, collection, version], [null, null, null]);
    const { name, style } = await getAsset(ctx, await assetNamed(ctx, "A"));
    assert.deepEqual([name, style], ["A", null]);
  }));

test("AC-D19 what a person accepted as set aside or not stays so", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { late } = await importPack(
      lib,
      ["a", "b", "c"],
      sidecarJson({}, [{ files: ["a.dat"], status: "ignored" }]),
    );
    const ids = await Promise.all(["A", "B", "C"].map((name) => assetNamed(ctx, name)));
    const statuses = () => Promise.all(ids.map(async (id) => (await getAsset(ctx, id)).status));
    const [a = "", b = "", c = ""] = ids;
    await editAssetShown(ctx, a, { isIgnored: true });
    await editAssetShown(ctx, b, { isIgnored: false });
    await editAssetShown(ctx, c, { isIgnored: false });
    await late(
      sidecarJson({}, [
        { files: ["a.dat"], status: "analyzed" },
        { files: ["b.dat"], status: "ignored" },
        { files: ["c.dat"], status: "analyzed" },
      ]),
    );
    assert.deepEqual(await statuses(), ["ignored", "imported", "analyzed"]);
  }));

test("AC-D21 a late sidecar with a curated license leaves its local copy where it is", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const sidecar = sidecarJson({ license: { name: "MIT" }, entitlement: { store: "Example" } }, [
      { files: ["a.dat"], license: { name: "CC0-1.0" } },
      { files: ["b.dat"], license: { name: "MIT" } },
    ]);
    const { packId, late } = await importPack(lib, ["a", "b"], sidecar);
    const [a, b] = [await assetNamed(ctx, "A"), await assetNamed(ctx, "B")];
    for (const slug of ["mit", "cc0-1.0"]) {
      await editDetailsShown(ctx, await licenseIdOf(ctx, slug), { creditText: "Example Studio" });
    }
    const namesNow = async () => [
      (await getPack(ctx, packId)).license?.name,
      (await getAsset(ctx, a)).license?.name,
      (await getAsset(ctx, b)).license?.name,
    ];
    const copies = ["MIT License (local copy)", "CC0 1.0 (local copy)", "MIT License (local copy)"];
    assert.deepEqual(await namesNow(), copies);
    const report = (await late(sidecar)) as { readonly warnings: readonly string[] };
    assert.deepEqual(await namesNow(), copies);
    assert.deepEqual(report.warnings, []);
    // Another curated license is still a change.
    await late(sidecarJson({ license: { name: "CC0-1.0" } }));
    assert.equal((await getPack(ctx, packId)).license?.name, "CC0 1.0");
  }));

test("AC-D16 a pack whose assets were taken back one by one gets a status again", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { packId, late } = await importPack(lib, ["a", "b"]);
    await editPackShown(ctx, packId, { isIgnored: true });
    await editAssetShown(ctx, await assetNamed(ctx, "A"), { isIgnored: false });
    assert.equal((await originsOf(ctx, packId)).status, undefined);
    await editAssetShown(ctx, await assetNamed(ctx, "B"), { isIgnored: false });
    await late(sidecarJson({ status: "analyzed" }));
    assert.equal((await getPack(ctx, packId)).status, "analyzed");
  }));

test("AC-D6 a sidecar that groups two edited lists of tags adds nothing and says so", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { late } = await importPack(lib, ["a", "b"]);
    const a = await assetNamed(ctx, "A");
    await editAssetShown(ctx, a, { tags: ["mine"] });
    await editAssetShown(ctx, await assetNamed(ctx, "B"), { tags: ["other"] });
    const group = { name: "Both", files: ["a.dat", "b.dat"] };
    const report = (await late(sidecarJson({}, [group]))) as {
      readonly warnings: readonly string[];
    };
    assert.deepEqual((await assetForm(ctx, a)).tags, ["mine"]);
    assert.deepEqual(report.warnings, [
      'The tags of "b.dat" may not fit all of its files, because the sidecar regrouped them.',
    ]);
  }));

test("AC-D6 AC-D15 a chosen license and a return to that of the pack outlive a sidecar", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { packId, late } = await importPack(
      lib,
      ["oak", "elm"],
      sidecarJson({ license: LICENSE }, [OAK]),
    );
    const licenseId = (await getPack(ctx, packId)).license?.id ?? "";
    await confirmShown(ctx, licenseId, [packId]);
    const oak = await assetNamed(ctx, "Their Oak");
    const elm = await assetNamed(ctx, "Elm");
    await editAssetShown(ctx, oak, { licenseId: null });
    await editAssetShown(ctx, elm, { licenseId });
    const licenses = async () => [
      (await assetForm(ctx, oak)).license,
      (await assetForm(ctx, elm)).license,
    ];
    const expected = [
      ["Example License", "confirmed", false],
      ["Example License", "proposed", true],
    ];
    assert.deepEqual(await licenses(), expected);
    const other = { files: ["elm.dat"], license: { name: "MIT" } };
    await late(sidecarJson({ license: LICENSE }, [OAK, other]));
    assert.deepEqual(await licenses(), expected);
  }));

test("AC-D6 what a person emptied moves with its files into a group of a sidecar", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { late } = await importPack(lib, ["a", "b", "c"], sidecarJson({ license: LICENSE }));
    const agent = withActor(ctx, { source: "agent", name: "indexer" });
    const b = await assetNamed(ctx, "B");
    const a = await assetNamed(ctx, "A");
    const given = { source: "agent", confidence: null } as const;
    await replaceTags(agent, "asset", [
      { id: a, tags: ["wrong"], ...given },
      { id: b, tags: ["kept", "gone"], ...given },
    ]);
    await writeFields(agent, "asset", b, { description: "Wrong." });
    await editAssetShown(ctx, b, { description: null, tags: ["kept"], style: "flat" });
    await editAssetShown(ctx, b, { licenseId: await licenseIdOf(ctx, "mit") });
    await editAssetShown(ctx, b, { licenseId: null });

    const files = ["a.dat", "b.dat"];
    const group = { files, description: "Theirs.", style: "painted", tags: ["new"] };
    await late(sidecarJson({ license: LICENSE }, [{ ...group, license: { name: "MIT" } }]));
    const form = await assetForm(ctx, a);
    assert.deepEqual(
      [form.description, form.tags, form.style, form.license],
      [null, ["kept"], "flat", ["Example License", "proposed", false]],
    );
    assert.equal((await assetRows(ctx)).length, 2);
  }));

test("AC-D6 a chosen main file stays as long as the asset has it", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const all = { name: "Set", files: ["a.dat", "b.dat", "c.dat"] };
    const { late } = await importPack(lib, ["a", "b", "c", "d"], sidecarJson({}, [all]));
    const id = await assetNamed(ctx, "Set");
    const main = async () => (await assetForm(ctx, id)).main;
    assert.equal(await main(), "a.dat");
    const { files } = await getAsset(ctx, id);
    const chosen = files.find((file) => file.path === "b.dat")?.id ?? "";
    await editAssetShown(ctx, id, { primaryFileId: chosen });
    await late(sidecarJson({}, [{ ...all, primary_file: "c.dat" }]));
    assert.equal(await main(), "b.dat", "The same group with another main file.");
    await late(sidecarJson({}, [{ ...all, files: [...all.files, "d.dat"] }]));
    assert.equal(await main(), "b.dat", "A larger group.");
    await late(sidecarJson({}, [{ name: "Set", files: ["a.dat", "c.dat"] }]));
    assert.equal(await main(), "a.dat", "Without the file.");
    assert.equal((await originsOf(ctx, id)).primary_file, undefined);
  }));

test("AC-D6 AC-I34 a split and a merge keep what a person emptied or chose", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const all = { name: "Set", files: ["a.dat", "b.dat", "c.dat"], description: "Theirs." };
    const { late } = await importPack(lib, ["a", "b", "c", "d"], sidecarJson({}, [all]));
    const id = await assetNamed(ctx, "Set");
    const { files } = await getAsset(ctx, id);
    const chosen = files.find((file) => file.path === "c.dat")?.id ?? "";
    await editAssetShown(ctx, id, { description: null, tags: ["mine"], primaryFileId: chosen });
    const part = await splitShown(ctx, id, ["b.dat", "c.dat"], "Part");
    const partForm = await assetForm(ctx, part);
    assert.deepEqual(
      [partForm.description, partForm.tags, partForm.main],
      [null, ["mine"], "c.dat"],
    );
    const whole = await originsOf(ctx, id);
    assert.deepEqual(
      [whole.primary_file, whole.tags, whole.description],
      [undefined, "human", "human"],
    );
    const origins = await originsOf(ctx, part);
    assert.deepEqual(
      [origins.primary_file, origins.tags, origins.description],
      ["human", "human", "human"],
    );

    // An agent's text does not fill what the person emptied on either side.
    const d = await assetNamed(ctx, "D");
    const agent = withActor(ctx, { source: "agent", name: "indexer" });
    await writeFields(agent, "asset", d, { description: "Wrong." });
    const given = { source: "agent", confidence: null } as const;
    await replaceTags(agent, "asset", [{ id: d, tags: ["extra"], ...given }]);
    await mergeShown(ctx, part, [d]);
    const merged = await assetForm(ctx, part);
    assert.deepEqual([merged.description, merged.tags, merged.main], [null, ["mine"], "c.dat"]);
    await late(sidecarJson({}, [{ files: ["b.dat"], tags: ["extra"], description: "Wrong." }]));
    assert.deepEqual((await assetForm(ctx, part)).tags, ["mine"]);
  }));

test("AC-I35 a merge into an asset that nobody edited takes all tags and the emptied text", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await importPack(lib, ["a", "b"]);
    const [a, b] = [await assetNamed(ctx, "A"), await assetNamed(ctx, "B")];
    const agent = withActor(ctx, { source: "agent", name: "indexer" });
    const given = { source: "agent", confidence: null } as const;
    for (const id of [a, b]) await writeFields(agent, "asset", id, { description: "Wrong." });
    await replaceTags(agent, "asset", [{ id: a, tags: ["one"], ...given }]);
    await editAssetShown(ctx, b, { tags: ["two"], description: null });
    const { dropped } = await mergeShown(ctx, a, [b]);
    assert.deepEqual(dropped, []);
    const form = await assetForm(ctx, a);
    assert.deepEqual([form.description, form.tags], [null, ["one", "two"]]);
    await replaceTags(agent, "asset", [{ id: a, tags: ["three"], ...given }]);
    assert.deepEqual((await assetForm(ctx, a)).tags, ["one", "two"]);
  }));

test("AC-D16 a late sidecar does not bring back a pack that was set aside", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const entry = { files: ["b.dat"], status: "ignored" };
    const { packId, late } = await importPack(lib, ["a", "b"], sidecarJson({}, [entry]));
    const status = async () => (await getPack(ctx, packId)).status;
    const analyzed = sidecarJson({ status: "analyzed" }, [
      { files: ["b.dat"], status: "analyzed" },
    ]);
    await editPackShown(ctx, packId, { isIgnored: true });
    await late(analyzed);
    assert.equal(await status(), "ignored");
    await editPackShown(ctx, packId, { isIgnored: false });
    assert.equal(await status(), "imported");
    // Others can go on with it, but not set it aside.
    await late(sidecarJson({}, [{ files: ["a.dat"], status: "ignored" }]));
    assert.equal(await status(), "imported");
    await late(analyzed);
    assert.equal(await status(), "analyzed");
  }));

for (const kind of PACK_GROUP_KINDS) {
  test(`AC-D13 AC-D14 sidecars follow a renamed ${kind}, and no folder moves`, () =>
    withImportLibrary(async (lib) => {
      const { ctx } = lib;
      const { packId, late } = await importPack(lib, ["a"], sidecarJson(PACK));
      const before = await filesUnder(lib.config.libraryRoot);
      const shown = { id: (await getPack(ctx, packId))[kind]?.id ?? "" };
      const { revision } = await getPackGroup(ctx, kind, shown.id);
      await renamePackGroup(ctx, kind, { ...shown, revision, name: "Outdoors" });
      await late(sidecarJson(PACK));
      assert.equal((await getPack(ctx, packId))[kind]?.name, "Outdoors");
      assert.deepEqual(await filesUnder(lib.config.libraryRoot), before);

      await writeZip(await lib.inDownloads("second.zip"), { "z.dat": "z" });
      const second = sidecarJson({ ...PACK, name: "Second" }, [], {
        archive: { name: "second.zip" },
      });
      await writeSidecar(lib, "second.zip", second);
      await scanAndImport(lib);
      const packs = await packRows(ctx);
      assert.equal(packs.length, 2);
      assert.equal(new Set(packs.map((pack) => pack[`${kind}_id`])).size, 1);

      // A sidecar that names another one takes the last pack of it away.
      for (const { id } of packs) await editPackShown(ctx, id, { tags: [] });
      await late(sidecarJson({ ...PACK, [kind]: "Other" }));
      const names = await ctx.db
        .selectFrom(PACK_GROUP_TABLES[kind])
        .select("name")
        .orderBy("name")
        .execute();
      assert.deepEqual(names, [{ name: "Other" }, { name: "Outdoors" }]);
      await ctx.db.deleteFrom("provenance").where("field", "=", kind).execute();
      await late(sidecarJson({ ...PACK, [kind]: "Outdoors" }));
      assert.deepEqual(await ctx.db.selectFrom(PACK_GROUP_TABLES[kind]).select("name").execute(), [
        { name: "Outdoors" },
      ]);
    }));
}

test("AC-D14 a sidecar with the former name of a license means the renamed one", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const terms = { modification: { value: "yes" } };
    const { packId, late } = await importPack(
      lib,
      ["a"],
      sidecarJson({ license: { ...LICENSE, terms } }),
    );
    const id = (await getPack(ctx, packId)).license?.id ?? "";
    await editDetailsShown(ctx, id, { name: "House License" });
    await editDetailsShown(ctx, id, { name: "Studio License" });
    const importer = withActor(ctx, IMPORTER);
    for (const name of ["Example License", "house license", "Studio License"]) {
      const found = await ensureLicense(importer, {
        name,
        terms: { modification: { value: "no" } },
      });
      assert.equal(found.licenseId, id, name);
      assert.equal(found.warnings.length, 0);
      assert.match(found.conflicts.join(), /keeps "modification" as "yes"/);
    }
    const bySlug = await ensureLicense(importer, {
      name: "Example License",
      slug: "example-license",
    });
    assert.deepEqual([bySlug.licenseId, bySlug.warnings], [id, []]);
    await late(sidecarJson({ license: { ...LICENSE, terms, state: "confirmed" } }));
    const { license } = await getPack(ctx, packId);
    assert.deepEqual([license?.id, license?.state], [id, "proposed"]);
    assert.equal((await getLicense(ctx, id)).name, "Studio License");

    await editDetailsShown(ctx, id, { name: "Example License" });
    const back = await ensureLicense(importer, { name: "Studio License" });
    assert.equal(back.licenseId, id);
  }));
