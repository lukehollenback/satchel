import assert from "node:assert/strict";
import { test } from "node:test";

import { withActor } from "../../src/context.ts";
import type { ImportReport } from "../../src/import/import-archive.ts";
import { acceptFields, recordProvenance, writeFields } from "../../src/query/fields.ts";
import { setAssetLicense } from "../../src/query/licenses.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { setAssetStatus } from "../../src/query/regroup.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { applySidecar } from "../../src/sidecar/apply.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { writeZip, type ZipEntries } from "../support/archives.ts";
import { dumpLibrary } from "../support/dump.ts";
import { namesFound } from "../support/edits.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import {
  archiveRows,
  assetRows,
  fileRows,
  filesUnder,
  type ImportLibrary,
  packRows,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { licenseIdOf, PAGES_ALLOWED } from "../support/licenses.ts";
import { makeGlb, makePng } from "../support/media.ts";
import { withQueryHook, writtenTable } from "../support/query-hook.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

type Json = Record<string, unknown>;

const AGENT = { source: "agent", actor: "my-indexer", confidence: 0.8 };

/** Imports one archive, with a sidecar beside it or without. */
async function importPack(
  lib: ImportLibrary,
  entries: ZipEntries,
  sidecar: Json | string | null = null,
  name = "pack.zip",
): Promise<void> {
  await writeZip(await lib.inDownloads(name), entries);
  if (sidecar !== null) await writeSidecar(lib, name, sidecar);
  await scanAndImport(lib);
}

async function reportOf(lib: ImportLibrary, path = "pack.zip"): Promise<ImportReport> {
  const row = (await archiveRows(lib.ctx)).find((archive) => archive.path === path);
  assert.equal(row?.state, "imported", row?.error ?? "");
  return JSON.parse(row.report ?? "");
}

async function sidecarReportOf(lib: ImportLibrary, path = "pack.zip") {
  const { sidecar } = await reportOf(lib, path);
  assert.ok(sidecar, "The sidecar was not applied.");
  return sidecar;
}

async function applyTo(lib: ImportLibrary, sidecar: Json, path = "pack.zip") {
  const row = (await archiveRows(lib.ctx)).find((archive) => archive.path === path);
  return applySidecar(lib.ctx, row?.id ?? "", parseSidecar(JSON.stringify(sidecar)), PAGES_ALLOWED);
}

/** The files of each asset in frame and path order, by the asset's name. */
async function groupsOf({ ctx }: ImportLibrary): Promise<Record<string, string[]>> {
  const files = (await fileRows(ctx)).sort((a, b) => (a.frame_index ?? 0) - (b.frame_index ?? 0));
  return Object.fromEntries(
    (await assetRows(ctx)).map((asset) => [
      asset.name,
      files.filter((file) => file.asset_id === asset.id).map((file) => file.rel_path),
    ]),
  );
}

const dats = (...names: string[]): ZipEntries =>
  Object.fromEntries(names.map((name) => [`${name}.dat`, name]));

async function frames(count: number, prefix = "Walk_"): Promise<ZipEntries> {
  const names = Array.from({ length: count }, (_, n) => `${prefix}${`${n}`.padStart(2, "0")}.png`);
  const images = names.map(async (name, n) => [name, await makePng(8, 8, `rgb(${n}, 0, 9)`)]);
  return Object.fromEntries(await Promise.all(images));
}

const LICENSE = {
  name: "Example License",
  url: "https://example.com/license",
  state: "proposed",
  terms: { commercial_use: { value: "yes", source_quote: "Use it." } },
};

/** A pack in which a sidecar has every kind of effect on the automatic groups. */
async function richPack(): Promise<ZipEntries> {
  return {
    ...(await frames(9, "Hero/Walk/walk_")),
    "Icons/PNG/shadow/1.png": await makePng(8, 8, "red"),
    "Icons/PNG/without_shadow/1.png": await makePng(16, 16, "red"),
    "Icons/PSD/1.psd": "psd",
    "Models/bush.glb": makeGlb({ images: [{ uri: "../Maps/bark.png" }] }),
    "Models/tree.glb": makeGlb({ images: [{ uri: "../Maps/bark.png" }] }),
    "Maps/bark.png": await makePng(8, 8, "brown"),
    "loose/a.png": await makePng(8, 8, "blue"),
    "loose/b.png": await makePng(8, 8, "green"),
    "loose/c.png": await makePng(8, 8, "white"),
    "elm.png": await makePng(8, 8, "olive"),
    "7.png": await makePng(8, 8, "navy"),
    "readme.txt": "See https://example.com/store.",
  };
}

const RICH_SIDECAR = sidecarJson(
  {
    description: "Hand-painted forest tiles.",
    vendor: "Example Studio",
    collection: "Tilesets",
    source_url: "https://example.com/forest-tiles",
    version: null,
    status: "analyzed",
    tags: ["forest", "Tileset"],
    license: LICENSE,
    entitlement: { store: "Example Store", order_ref: "A-1", seats: 1 },
  },
  [
    // Splits the walk into two shorter ones.
    { name: "Mid Step", files: ["Hero/Walk/walk_04.png"], standalone: true, tags: ["hero"] },
    { name: "Walk Start", description: "It begins.", files: ["Hero/Walk/walk_02.png"] },
    { name: "Small Icon", files: ["Icons/PNG/shadow/1.png"] },
    { name: "Big Icon", kind: "icon", files: ["Icons/PNG/without_shadow/1.png"] },
    // Frees the texture that the first model had taken, so the second one gets it.
    { name: "Bush", files: ["Models/bush.glb", "loose/c.png"], status: "imported" },
    {
      kind: "animation",
      style: "pixel art",
      files: ["loose/b.png", "loose/a.png"],
      primary_file: "loose/a.png",
      provenance: { source: "importer", actor: "other-tool" },
      license: { name: "CC0 1.0" },
    },
    { name: "Notes", files: ["readme.txt"] },
  ],
  { provenance: AGENT },
);

test("AC-S1 a pack takes its metadata, groups and status from its sidecar", () =>
  withImportLibrary(async (lib) => {
    await importPack(
      lib,
      dats("oak", "elm"),
      sidecarJson(
        {
          description: "Hand-painted.",
          vendor: "Example Studio",
          source_url: "https://example.com/a",
          version: "2",
          collection: "Tilesets",
          status: "analyzed",
          tags: ["forest"],
          license: LICENSE,
        },
        [
          {
            name: "Oak Tree",
            kind: "sprite",
            description: "Large.",
            style: "pixel art",
            tags: ["tree", "Forest"],
            files: ["oak.dat"],
            provenance: { ...AGENT, confidence: 0.5 },
          },
        ],
        { provenance: AGENT },
      ),
    );
    const { packs, tags } = await dumpLibrary(lib.ctx);
    const [pack] = packs as (Json & { assets: Json[] })[];
    assert.deepEqual(
      [pack?.name, pack?.slug, pack?.description, pack?.vendor, pack?.source_url, pack?.version],
      [
        "Forest Tiles",
        "forest-tiles",
        "Hand-painted.",
        "Example Studio",
        "https://example.com/a",
        "2",
      ],
    );
    assert.deepEqual(
      [pack?.collection, pack?.status, pack?.license, pack?.license_state],
      ["Tilesets", "analyzed", "example-license", "proposed"],
    );
    assert.deepEqual(pack?.tags, [{ confidence: 0.8, source: "agent", tag: "forest" }]);
    const [elm, oak] = pack?.assets ?? [];
    assert.deepEqual([elm?.name, elm?.kind, elm?.status], ["Elm", "other", "analyzed"]);
    assert.deepEqual(
      [oak?.name, oak?.kind, oak?.description, oak?.style, oak?.status],
      ["Oak Tree", "sprite", "Large.", "pixel art", "analyzed"],
    );
    assert.deepEqual(oak?.tags, [
      { confidence: 0.5, source: "agent", tag: "forest" },
      { confidence: 0.5, source: "agent", tag: "tree" },
    ]);
    assert.equal(tags.length, 2, "A tag that differs only by case is one tag.");
    const provenance = (oak?.provenance ?? []) as Json[];
    const name = provenance.find((row) => row.field === "name");
    assert.deepEqual([name?.source, name?.actor, name?.confidence], ["agent", "my-indexer", 0.5]);
    assert.deepEqual(await filesUnder(lib.inLibrary("tilesets/forest-tiles")), [
      "elm.dat",
      "oak.dat",
    ]);
  }));

test("AC-S2 a sidecar that arrives late gives the same library as one from the start", async () => {
  const entries = await richPack();
  let fromStart: unknown;
  await withImportLibrary(async (lib) => {
    await importPack(lib, entries, RICH_SIDECAR);
    fromStart = await dumpLibrary(lib.ctx);
    assert.deepEqual((await groupsOf(lib)).Tree, ["Maps/bark.png", "Models/tree.glb"]);
    assert.deepEqual((await groupsOf(lib))["Walk Start"]?.length, 4);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), []);
  });
  await withImportLibrary(async (lib) => {
    await importPack(lib, entries);
    assert.notDeepEqual(await dumpLibrary(lib.ctx), fromStart);
    await writeSidecar(lib, "pack.zip", RICH_SIDECAR);
    await scanAndImport(lib);
    assert.deepEqual(await dumpLibrary(lib.ctx), fromStart);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "unsorted/pack", "It does not move.");

    // As a job that runs again would do.
    await applyTo(lib, RICH_SIDECAR);
    assert.deepEqual(await dumpLibrary(lib.ctx), fromStart);
  });
});

test("AC-S2 AC-A4 an application that fails at any write changes nothing and can run again", async () => {
  const entries = await richPack();
  await withImportLibrary(async (lib) => {
    await importPack(lib, entries);
    const before = await dumpLibrary(lib.ctx);
    const [archive] = await archiveRows(lib.ctx);
    const sidecar = parseSidecar(JSON.stringify(RICH_SIDECAR));
    let writes = 0;
    for (let failAt = 1; ; failAt += 7) {
      writes = 0;
      const failing = withQueryHook(lib.ctx, {
        before: (node) => {
          if (writtenTable(node) === null) return;
          writes += 1;
          if (writes === failAt) throw new Error("Injected failure.");
        },
      });
      try {
        await applySidecar(failing, archive?.id ?? "", sidecar, PAGES_ALLOWED);
        break;
      } catch (error) {
        assert.match(String(error), /Injected/);
      }
      assert.deepEqual(await dumpLibrary(lib.ctx), before);
    }
    assert.ok(writes > 30, `Only ${writes} writes were tried.`);
  });
});

test("AC-S4 an import never yields a confirmed license, a reviewed status or a person's value", () =>
  withImportLibrary(async (lib) => {
    const human = { source: "human", actor: "owner", accepted: true };
    const license = { ...LICENSE, state: "confirmed" };
    const sidecar = sidecarJson(
      { status: "reviewed", license, tags: ["forest"], collection: "Tiles" },
      [
        {
          name: "Oak",
          files: ["oak.dat"],
          status: "reviewed",
          license,
          tags: ["tree"],
          provenance: human,
        },
      ],
      { provenance: human },
    );
    const assertCapped = async (): Promise<void> => {
      const [pack] = await packRows(lib.ctx);
      const [asset] = await assetRows(lib.ctx);
      assert.deepEqual(
        [pack?.status, pack?.license_state, asset?.status, asset?.license_state],
        ["analyzed", "proposed", "analyzed", "proposed"],
      );
      for (const table of ["provenance", "pack_tags", "asset_tags"] as const) {
        const rows = await lib.ctx.db.selectFrom(table).select("source").execute();
        assert.ok(rows.length > 0 && rows.every((row) => row.source === "importer"), table);
      }
      const accepted = await lib.ctx.db
        .selectFrom("provenance")
        .select("id")
        .where("accepted_at", "is not", null)
        .execute();
      assert.equal(accepted.length, 0);
    };
    await importPack(lib, dats("oak"), sidecar);
    await assertCapped();
    await applyTo(lib, sidecar);
    await assertCapped();
  }));

test("AC-S5 AC-S6 the report counts the entries that matched and lists the paths that did not", () =>
  withImportLibrary(async (lib) => {
    await importPack(
      lib,
      { "Pack/a/1.dat": "a1", "Pack/b/1.dat": "b1", "Pack/b/2.dat": "b2", "Pack/c.dat": "c" },
      sidecarJson({}, [
        { name: "Two", files: ["Pack/b/2.dat"] },
        { name: "Which", files: ["1.dat"] },
        { name: "Gone", files: ["gone.dat"] },
        { name: "Again", files: ["Pack/b/2.dat"] },
      ]),
    );
    assert.deepEqual(await sidecarReportOf(lib), {
      matchedEntries: 1,
      unmatchedPaths: ["gone.dat"],
      ambiguousPaths: ["1.dat"],
      ignoredEntries: ["Pack/b/2.dat"],
      licenseConflicts: [],
      warnings: [],
    });
    assert.deepEqual(Object.keys(await groupsOf(lib)), ["A 1", "B 1", "C", "Two"]);
  }));

test("AC-S7 an invalid sidecar warns with the field and reason, and the pack still imports", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("oak"), sidecarJson({ status: "great" }));
    const report = await reportOf(lib);
    assert.equal(report.sidecar, null);
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0] ?? "", /sidecar.*pack\.status → .*\. It was not applied\.$/);
    assert.doesNotMatch((await archiveRows(lib.ctx))[0]?.sidecar_error ?? "", /not applied/);
    const [pack] = await packRows(lib.ctx);
    assert.deepEqual([pack?.name, pack?.status], ["Pack", "imported"]);
  }));

test("AC-S8 one entry for the first frame describes the whole animation", () =>
  withImportLibrary(async (lib) => {
    const entry = { name: "Hero Walk", tags: ["hero"], files: ["Walk_00.png"] };
    await importPack(lib, await frames(24), sidecarJson({}, [entry]));
    const assets = await assetRows(lib.ctx);
    assert.deepEqual(
      assets.map((asset) => [asset.name, asset.kind]),
      [["Hero Walk", "animation"]],
    );
    const files = await fileRows(lib.ctx);
    assert.deepEqual(
      files.map((file) => file.frame_index),
      Array.from({ length: 24 }, (_, n) => n),
    );
    assert.equal((await sidecarReportOf(lib)).matchedEntries, 1);
  }));

test("entries for both versions of an icon leave the group whole, and the main file's applies", () =>
  withImportLibrary(async (lib) => {
    // Extraction drops the folder around everything, and the sidecar still names it.
    const entries = {
      "Icons/PNG/shadow/1.png": await makePng(8, 8),
      "Icons/PNG/without_shadow/1.png": await makePng(16, 16),
    };
    const sidecar = sidecarJson({}, [
      { name: "With Shadow", files: ["Icons/PNG/shadow/1.png"] },
      { name: "Potion", files: ["Icons/PNG/without_shadow/1.png"] },
    ]);
    await importPack(lib, entries, sidecar);
    assert.deepEqual(await groupsOf(lib), {
      Potion: ["PNG/shadow/1.png", "PNG/without_shadow/1.png"],
    });
    const report = await sidecarReportOf(lib);
    assert.deepEqual(
      [report.matchedEntries, report.ignoredEntries],
      [1, ["Icons/PNG/shadow/1.png"]],
    );
  }));

test("an entry with several files becomes that asset, even without an animation word", () =>
  withImportLibrary(async (lib) => {
    const entry = {
      name: "Coin",
      kind: "animation",
      files: ["b_2.png", "b_1.png", "b_3.png"],
      primary_file: "b_1.png",
    };
    const files = { ...(await frames(5, "b_")), "x.dat": "x" };
    const renamed = Object.fromEntries(
      Object.entries(files).map(([name, data]) => [name.replace("_0", "_"), data]),
    );
    await importPack(lib, renamed, sidecarJson({}, [entry]));
    assert.deepEqual((await groupsOf(lib)).Coin, ["b_2.png", "b_1.png", "b_3.png"]);
    const coin = (await assetRows(lib.ctx)).find((asset) => asset.name === "Coin");
    const primary = (await fileRows(lib.ctx)).find((file) => file.id === coin?.primary_file_id);
    assert.equal(primary?.rel_path, "b_1.png");
    assert.equal((await assetRows(lib.ctx)).length, 4);
  }));

test("a standalone entry keeps its frame out of the animation", () =>
  withImportLibrary(async (lib) => {
    const entry = { name: "Pose", files: ["Walk_00.png"], standalone: true };
    await importPack(lib, await frames(6), sidecarJson({}, [entry]));
    const groups = await groupsOf(lib);
    assert.deepEqual(groups.Pose, ["Walk_00.png"]);
    assert.equal(Object.keys(groups).length, 2);
    assert.deepEqual(
      (await fileRows(lib.ctx)).map((file) => file.frame_index),
      [null, 0, 1, 2, 3, 4],
    );
  }));

test("the asset of a new group's first file keeps its id, and one without files is removed", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b", "c"));
    const before = await assetRows(lib.ctx);
    const idOf = (name: string) => before.find((asset) => asset.name === name)?.id;
    await applyTo(lib, sidecarJson({}, [{ name: "Both", files: ["b.dat", "a.dat"] }]));
    const after = await assetRows(lib.ctx);
    assert.deepEqual(
      after.map((asset) => [asset.name, asset.id]),
      [
        ["Both", idOf("B")],
        ["C", idOf("C")],
      ],
    );
    const orphans = await lib.ctx.db
      .selectFrom("provenance")
      .select("id")
      .where("entity_id", "=", idOf("A") ?? "")
      .execute();
    assert.equal(orphans.length, 0);
  }));

test("a split leaves the id and a person's name with the part that has most of the files", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, await frames(6));
    const [walk] = await assetRows(lib.ctx);
    await writeFields(lib.ctx, "asset", walk?.id ?? "", { name: "My Walk" });
    const entry = { name: "Pose", files: ["Walk_00.png"], standalone: true };
    await applyTo(lib, sidecarJson({}, [entry]));
    const assets = await assetRows(lib.ctx);
    assert.deepEqual(
      assets.map((asset) => asset.name),
      ["My Walk", "Pose"],
    );
    assert.equal(assets[0]?.id, walk?.id);
  }));

test("AC-D4 applying never changes a protected field, lowers a status or replaces a confirmed license", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("oak", "elm"), sidecarJson({ license: LICENSE }));
    const [pack] = await packRows(lib.ctx);
    const [elm, oak] = await assetRows(lib.ctx);
    const agent = withActor(lib.ctx, { source: "agent", name: "indexer" });
    await writeFields(lib.ctx, "pack", pack?.id ?? "", { name: "Mine" });
    await writeFields(lib.ctx, "asset", oak?.id ?? "", { name: "My Oak" });
    await writeFields(agent, "asset", elm?.id ?? "", { description: "Accepted." });
    await acceptFields(lib.ctx, "asset", elm?.id ?? "");
    await lib.ctx.db.updateTable("packs").set({ license_state: "confirmed" }).execute();
    await lib.ctx.db.updateTable("assets").set({ status: "reviewed" }).execute();

    const report = await applyTo(
      lib,
      sidecarJson(
        { name: "Theirs", vendor: "Example Studio", status: "imported", license: { name: "MIT" } },
        [
          { files: ["oak.dat"], name: "Their Oak", description: "New.", status: "ignored" },
          { files: ["elm.dat"], name: "Their Elm", description: "Replaced." },
        ],
      ),
    );
    const [after] = await packRows(lib.ctx);
    const { vendor } = await getPack(lib.ctx, after?.id ?? "");
    assert.deepEqual(
      [after?.name, after?.slug, vendor?.name, after?.status, after?.license_state],
      ["Mine", "mine", "Example Studio", "reviewed", "confirmed"],
    );
    assert.equal(after?.license_id, pack?.license_id);
    assert.match(report.warnings.join(), /confirmed/);
    assert.deepEqual(
      (await assetRows(lib.ctx)).map((row) => [row.name, row.description, row.status]),
      [
        ["Elm", "Accepted.", "reviewed"],
        ["My Oak", "New.", "reviewed"],
      ],
    );
  }));

test("what a person decided about an absorbed asset moves to the group, or is reported", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b", "c"));
    const [a, b, c] = await assetRows(lib.ctx);
    await writeFields(lib.ctx, "asset", b?.id ?? "", { name: "My B", description: "Mine." });
    await writeFields(lib.ctx, "asset", c?.id ?? "", { name: "My C" });
    const entry = { name: "Theirs", description: "Theirs.", files: ["a.dat", "b.dat", "c.dat"] };
    const report = await applyTo(lib, sidecarJson({}, [entry]));
    const assets = await assetRows(lib.ctx);
    assert.deepEqual(
      assets.map((asset) => [asset.id, asset.name, asset.description]),
      [[a?.id, "My B", "Mine."]],
    );
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0] ?? "", /name.*"c\.dat"/);
  }));

test("a later sidecar that takes one file of a group leaves the others as if never grouped", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b", "c"));
    const first = { name: "First", description: "One.", files: ["a.dat", "b.dat"] };
    await applyTo(lib, sidecarJson({}, [first]));
    const id = (await assetRows(lib.ctx)).find((asset) => asset.name === "First")?.id;
    await applyTo(lib, sidecarJson({}, [{ name: "Second", files: ["a.dat", "c.dat"] }]));
    assert.deepEqual(await groupsOf(lib), { B: ["b.dat"], Second: ["a.dat", "c.dat"] });
    const [b, second] = await assetRows(lib.ctx);
    assert.deepEqual([second?.id, b?.description], [id, null]);
  }));

/** Gives the assets with these names, or the pack, a license. Confirming one is a person's act. */
async function setLicense(
  { ctx }: ImportLibrary,
  names: readonly string[] | "pack",
  slug: string,
  state: "unknown" | "proposed" | "confirmed",
): Promise<string> {
  const { id } = await ctx.db
    .selectFrom("licenses")
    .select("id")
    .where("slug", "=", slug)
    .executeTakeFirstOrThrow();
  const values = { license_id: id, license_state: state };
  if (names === "pack") await ctx.db.updateTable("packs").set(values).execute();
  else await ctx.db.updateTable("assets").set(values).where("name", "in", names).execute();
  const rows = names === "pack" ? await packRows(ctx) : await assetRows(ctx);
  const ids = rows.filter((row) => names === "pack" || names.includes(row.name));
  if (state === "confirmed") {
    const entity = names === "pack" ? "pack" : "asset";
    await recordProvenance(
      ctx,
      entity,
      ids.map((row) => row.id),
      ["license"],
    );
  }
  return id;
}

async function licensesOf({ ctx }: ImportLibrary) {
  const slugs = new Map(
    (await ctx.db.selectFrom("licenses").select(["id", "slug"]).execute()).map((row) => [
      row.id,
      row.slug,
    ]),
  );
  return Object.fromEntries(
    (await assetRows(ctx)).map((row) => [
      row.name,
      row.license_id && [slugs.get(row.license_id), row.license_state],
    ]),
  );
}

test("AC-S10 a file never moves from its own license to the pack's, whatever their states", async () => {
  for (const state of ["unknown", "proposed", "confirmed"] as const) {
    await withImportLibrary(async (lib) => {
      await importPack(lib, dats("a", "b", "c"));
      await setLicense(lib, "pack", "cc0-1.0", "confirmed");
      await setLicense(lib, ["B"], "cc-by-4.0", state);
      const entry = { name: "Both", files: ["a.dat", "b.dat"] };
      const after = { files: ["a.dat"], name: "Still A" };
      const report = await applyTo(lib, sidecarJson({}, [entry, after]));
      assert.deepEqual(await groupsOf(lib), { B: ["b.dat"], C: ["c.dat"], "Still A": ["a.dat"] });
      assert.deepEqual(await licensesOf(lib), {
        B: ["cc-by-4.0", state],
        C: null,
        "Still A": null,
      });
      assert.deepEqual(report.ignoredEntries, ["a.dat"]);
      assert.equal(report.warnings.length, 1);
      assert.match(report.warnings[0] ?? "", /different licenses.*"CC0 1\.0".*"CC BY 4\.0"/);
    });
  }
});

test("AC-S10 no license is different from any license", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b"));
    await setLicense(lib, ["B"], "mit", "proposed");
    const report = await applyTo(lib, sidecarJson({}, [{ files: ["b.dat", "a.dat"] }]));
    assert.deepEqual(report.ignoredEntries, ["b.dat"]);
    assert.match(report.warnings.join(), /"MIT License" and no license/);
    assert.equal((await assetRows(lib.ctx)).length, 2);
  }));

test("AC-S10 the rules do not group across licenses either, after a sidecar frees a file", () =>
  withImportLibrary(async (lib) => {
    const uses = (uri: string) => makeGlb({ images: [{ uri }] });
    await importPack(lib, {
      "Models/bush.glb": uses("../Maps/bark.png"),
      "Models/tree.glb": uses("../Maps/bark.png"),
      "Maps/bark.png": await makePng(8, 8),
      "x.dat": "x",
    });
    assert.deepEqual((await groupsOf(lib)).Bush, ["Maps/bark.png", "Models/bush.glb"]);
    await setLicense(lib, ["Tree"], "cc-by-4.0", "proposed");
    await applyTo(lib, sidecarJson({}, [{ name: "Mine", files: ["Models/bush.glb", "x.dat"] }]));
    assert.deepEqual((await groupsOf(lib)).Tree, ["Models/tree.glb"]);
  }));

test("AC-S11 a group under one license takes the lowest state of its files", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b", "c", "d"));
    await setLicense(lib, "pack", "mit", "confirmed");
    await setLicense(lib, ["B"], "mit", "proposed");
    const entries = [
      { name: "Lower", files: ["a.dat", "b.dat"], license: { name: "CC0 1.0" } },
      { name: "Same", files: ["c.dat", "d.dat"] },
    ];
    const report = await applyTo(lib, sidecarJson({}, entries));
    assert.deepEqual(await licensesOf(lib), { Lower: ["mit", "proposed"], Same: null });
    const [lowered, kept, ...rest] = report.warnings;
    assert.match(lowered ?? "", /"a\.dat".*confirmed again/);
    assert.match(kept ?? "", /"a\.dat" keeps its license/);
    assert.deepEqual(rest, []);
    // What a person confirmed must not become replaceable through the lower state.
    await applyTo(lib, sidecarJson({}, entries));
    assert.deepEqual((await licensesOf(lib)).Lower, ["mit", "proposed"]);
  }));

test("AC-S11 a lowered license stays held, also when no person was recorded for it", async () => {
  // The confirmed one is the pack's, or the first or the second asset's own.
  for (const confirmed of ["pack", ["A"], ["B"]] as const) {
    await withImportLibrary(async (lib) => {
      await importPack(lib, dats("a", "b"));
      await setLicense(lib, ["A", "B"], "mit", "proposed");
      if (confirmed === "pack") {
        await lib.ctx.db
          .updateTable("assets")
          .set({ license_id: null })
          .where("name", "=", "A")
          .execute();
      }
      await setLicense(lib, confirmed, "mit", "confirmed");
      await lib.ctx.db.deleteFrom("provenance").where("field", "=", "license").execute();
      const entry = { name: "Both", files: ["a.dat", "b.dat"], license: { name: "CC0 1.0" } };
      // The second time, nothing but the record says that it was ever confirmed.
      for (const round of [1, 2]) {
        await applyTo(lib, sidecarJson({}, [entry]));
        const context = `${confirmed}, round ${round}`;
        assert.deepEqual(await licensesOf(lib), { Both: ["mit", "proposed"] }, context);
      }
    });
  }
});

test("a license follows its files into a new asset", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, await frames(6));
    const [walk] = await assetRows(lib.ctx);
    await setLicense(lib, [walk?.name ?? ""], "cc-by-4.0", "confirmed");
    const entry = { name: "Pose", files: ["Walk_00.png"], standalone: true };
    const report = await applyTo(lib, sidecarJson({}, [entry]));
    assert.deepEqual(await licensesOf(lib), {
      [walk?.name ?? ""]: ["cc-by-4.0", "confirmed"],
      Pose: ["cc-by-4.0", "confirmed"],
    });
    assert.deepEqual(report.warnings, []);
  }));

test("AC-S16 a late sidecar leaves the files of what a person split or merged", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await importPack(lib, { ...(await frames(6)), ...dats("a", "b", "c", "d", "e", "f") });
    const ids = Object.fromEntries((await assetRows(ctx)).map((row) => [row.name, row.id]));
    const walk = (await assetRows(ctx)).find((row) => row.kind === "animation")?.id ?? "";
    const pose = await splitShown(ctx, walk, ["Walk_03.png"], "Pose");
    const { A = "", B = "" } = ids;
    await mergeShown(ctx, A, [B]);
    const places = async () =>
      (await fileRows(ctx)).map((row) => [row.rel_path, row.asset_id, row.frame_index]);
    const mainFiles = async () =>
      (await ctx.db.selectFrom("assets").select(["id", "primary_file_id"]).execute())
        .filter(({ id }) => [walk, pose, A].includes(id))
        .sort((x, y) => (x.id < y.id ? -1 : 1));
    const isFree = ([path]: readonly unknown[]) => /^[c-f]\.dat$/.test(String(path));
    const [before, mains] = [await places(), await mainFiles()];

    const all = Object.keys(await frames(6));
    const report = await applyTo(
      lib,
      sidecarJson({}, [
        { files: all, name: "Whole Walk" },
        { files: ["a.dat", "c.dat"], name: "Taken" },
        { files: ["b.dat"], standalone: true, name: "Alone" },
        { files: ["b.dat", "a.dat"], primary_file: "b.dat", description: "A pair." },
        { files: ["Walk_03.png"], standalone: true, description: "A pose." },
        { files: ["Walk_00.png"], description: "It walks." },
        { files: ["c.dat", "d.dat"], name: "Free" },
      ]),
    );
    const after = await places();
    const held = (rows: typeof before) => rows.filter((row) => !isFree(row));
    assert.deepEqual(held(after), held(before));
    assert.deepEqual(await mainFiles(), mains);
    assert.deepEqual((await groupsOf(lib)).Free, ["c.dat", "d.dat"]);
    assert.deepEqual(report.ignoredEntries, ["Walk_00.png", "a.dat", "b.dat"]);
    assert.equal(report.matchedEntries, 4);
    assert.equal(report.warnings.length, 3);
    for (const [index, label] of ["Walk_00.png", "a.dat", "b.dat"].entries()) {
      const warning = report.warnings[index] ?? "";
      assert.ok(warning.startsWith(`The entry "${label}" was not applied`), warning);
      assert.match(warning, /a person split or merged/);
    }
    const said = new Map(
      (await assetRows(ctx)).map((row) => [row.id, [row.name, row.description]]),
    );
    assert.deepEqual(said.get(A), ["A", "A pair."]);
    assert.deepEqual(said.get(pose), ["Pose", "A pose."]);
    assert.equal(said.get(walk)?.[1], "It walks.");
  }));

/** The license that applies to each file, by its name, and its state. */
async function fileLicenses({ ctx }: ImportLibrary): Promise<Record<string, string>> {
  const rows = await ctx.db
    .selectFrom("files")
    .innerJoin("assets", "assets.id", "files.asset_id")
    .innerJoin("packs", "packs.id", "files.pack_id")
    .leftJoin("licenses as own", "own.id", "assets.license_id")
    .leftJoin("licenses as shared", "shared.id", "packs.license_id")
    .select(["rel_path", "own.name as own", "shared.name as shared", "assets.license_state"])
    .orderBy("rel_path")
    .execute();
  return Object.fromEntries(
    rows.map((row) => [
      row.rel_path,
      row.own === null ? (row.shared ?? "none") : `${row.own}, ${row.license_state}`,
    ]),
  );
}

const HOUSE = { license: { name: "House Terms" } };
const FRAMES = ["Walk_00.png", "Walk_01.png", "Walk_02.png"];

/** Imports three frames, takes the last one off, and gives the ids of the two parts. */
async function splitWalk(lib: ImportLibrary): Promise<{ rest: string; last: string }> {
  await importPack(lib, { ...(await frames(3)), ...dats("a", "b") });
  const rest = (await assetRows(lib.ctx)).find((row) => row.kind === "animation")?.id ?? "";
  return { rest, last: await splitShown(lib.ctx, rest, ["Walk_02.png"], "Last") };
}

test("AC-S16 the license of an entry reaches its files also after a person split their asset", () =>
  withImportLibrary(async (lib) => {
    await splitWalk(lib);
    const pack = { license: { name: "CC0 1.0" } };
    const sidecar = sidecarJson(pack, [{ files: FRAMES, name: "Walk", ...HOUSE }]);
    const given = {
      "Walk_00.png": "House Terms, proposed",
      "Walk_01.png": "House Terms, proposed",
      "Walk_02.png": "House Terms, proposed",
      "a.dat": "CC0 1.0",
      "b.dat": "CC0 1.0",
    };
    // The same sidecar changes nothing the second time.
    for (let round = 0; round < 2; round += 1) {
      const { warnings } = await applyTo(lib, sidecar);
      assert.deepEqual(await fileLicenses(lib), given);
      assert.deepEqual(warnings, [
        'The entry "Walk_00.png" was not applied, because a person split or merged one of its assets. Its license "House Terms" applies to all of its files.',
      ]);
    }
  }));

test("AC-S16 a license that a person chose stays, and the entry's still reaches the other files", () =>
  withImportLibrary(async (lib) => {
    const { last } = await splitWalk(lib);
    await setAssetLicense(lib.ctx, last, await licenseIdOf(lib.ctx, "mit"), "confirmed");
    const pack = { license: { name: "CC0 1.0" } };
    const { warnings } = await applyTo(lib, sidecarJson(pack, [{ files: FRAMES, ...HOUSE }]));
    const licenses = await fileLicenses(lib);
    assert.deepEqual(
      FRAMES.map((path) => licenses[path]),
      ["House Terms, proposed", "House Terms, proposed", "MIT License, confirmed"],
    );
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0] ?? "",
      /Its license "House Terms" was not given to "Walk_02.png", because a person chose or confirmed another one\.$/,
    );
  }));

test("AC-S16 an asset with other files keeps its license, and the warning names the entry's", () =>
  withImportLibrary(async (lib) => {
    await splitWalk(lib);
    const pack = { license: { name: "CC0 1.0" } };
    const files = ["Walk_00.png", "Walk_02.png", "a.dat"];
    const { warnings } = await applyTo(lib, sidecarJson(pack, [{ files, ...HOUSE }]));
    assert.deepEqual(await fileLicenses(lib), {
      "Walk_00.png": "CC0 1.0",
      "Walk_01.png": "CC0 1.0",
      "Walk_02.png": "House Terms, proposed",
      "a.dat": "House Terms, proposed",
      "b.dat": "CC0 1.0",
    });
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0] ?? "",
      /Its license "House Terms" was not given to "Walk_00.png", because its asset has files that are not in the entry\.$/,
    );
    // Nothing is missing when the asset is under the same license anyway.
    const same = sidecarJson(pack, [{ files: ["Walk_00.png", "b.dat"], ...pack }]);
    assert.match((await applyTo(lib, same)).warnings[0] ?? "", /"CC0 1.0" applies to all/);
  }));

test("AC-S10 the license of an entry across licenses still reaches its files", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b", "c", "d"));
    const pack = { license: { name: "CC0 1.0" } };
    await applyTo(lib, sidecarJson(pack, [{ files: ["a.dat"], license: { name: "Old Terms" } }]));
    const d = (await assetRows(lib.ctx)).find((row) => row.name === "D")?.id ?? "";
    await setAssetLicense(lib.ctx, d, await licenseIdOf(lib.ctx, "mit"), "confirmed");
    const { warnings } = await applyTo(
      lib,
      sidecarJson(pack, [
        { files: ["a.dat", "b.dat", "d.dat"], name: "Set", ...HOUSE },
        { files: ["c.dat"], description: "Alone." },
      ]),
    );
    assert.deepEqual(await fileLicenses(lib), {
      "a.dat": "House Terms, proposed",
      "b.dat": "House Terms, proposed",
      "c.dat": "CC0 1.0",
      "d.dat": "MIT License, confirmed",
    });
    assert.equal((await assetRows(lib.ctx)).length, 4, "Nothing is grouped.");
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0] ?? "",
      /were not grouped.*"Old Terms" and "CC0 1\.0" and 1 more\. Its license "House Terms" was not given to "d\.dat", because a person chose or confirmed another one\.$/,
    );
  }));

test("AC-S10 an entry that loses to an earlier group gives no license on a second application", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b", "c"));
    const sidecar = sidecarJson(HOUSE, [
      { files: ["a.dat", "b.dat"], license: { name: "Other Terms" } },
      { files: ["b.dat", "c.dat"], license: { name: "CC0 1.0" } },
    ]);
    const once = await applyTo(lib, sidecar);
    assert.deepEqual([once.ignoredEntries, once.warnings], [["b.dat"], []]);
    const licenses = await fileLicenses(lib);
    assert.equal(licenses["c.dat"], "House Terms");
    const { warnings } = await applyTo(lib, sidecar);
    assert.deepEqual(await fileLicenses(lib), licenses);
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0] ?? "",
      /Its license "CC0 1\.0" was left out, because an earlier entry has one of its files\.$/,
    );
  }));

test("AC-S16 the first group that gives a file a license wins, and a description comes last", () =>
  withImportLibrary(async (lib) => {
    await splitWalk(lib);
    const other = { license: { name: "Other Terms" } };
    const entries = [
      { files: ["Walk_02.png"], name: "Pose", ...other },
      { files: FRAMES, ...HOUSE },
      { files: ["Walk_01.png", "Walk_00.png"], ...other },
    ];
    const { warnings } = await applyTo(lib, sidecarJson({}, entries));
    const licenses = await fileLicenses(lib);
    assert.deepEqual(
      new Set(FRAMES.map((path) => licenses[path])),
      new Set(["House Terms, proposed"]),
    );
    for (const label of ["Walk_01.png", "Walk_02.png"]) {
      const left = `The license of the entry "${label}" was left out, because the entry "Walk_00.png" gives its files another one.`;
      assert.ok(warnings.includes(left), warnings.join("\n"));
    }
    const { warnings: turned } = await applyTo(lib, sidecarJson({}, [...entries].reverse()));
    assert.equal((await fileLicenses(lib))["Walk_00.png"], "Other Terms, proposed");
    assert.match(
      turned.find((warning) => warning.startsWith('The entry "Walk_00.png"')) ?? "",
      /was not given to "Walk_00.png" and 1 more, because an earlier entry gives them another one\./,
    );
  }));

test("AC-S4 an entry's license does not replace the confirmed license of its pack", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b"));
    await setLicense(lib, "pack", "mit", "confirmed");
    const open = { name: "Open", terms: { ai_training: { value: "yes" } } };
    const report = await applyTo(
      lib,
      sidecarJson({}, [
        { files: ["a.dat"], license: open },
        { files: ["b.dat"], license: { name: "MIT" } },
      ]),
    );
    assert.deepEqual(await licensesOf(lib), { A: null, B: null });
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0] ?? "", /"a\.dat" keeps its license/);

    // A license that nobody decided about can be replaced for one asset.
    await setLicense(lib, "pack", "mit", "proposed");
    await lib.ctx.db.deleteFrom("provenance").where("entity", "=", "pack").execute();
    await applyTo(lib, sidecarJson({}, [{ files: ["a.dat"], license: open }]));
    assert.deepEqual((await licensesOf(lib)).A, ["open", "proposed"]);
  }));

test("a split keeps all values with the largest part, and reports what they no longer cover", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, { ...(await frames(6)), ...dats("x", "y") });
    const agent = withActor(lib.ctx, { source: "agent", name: "indexer" });
    const walk = (await assetRows(lib.ctx)).find((row) => row.kind === "animation");
    const values = { name: "Hero Walk", kind: "sprite", description: "Walks." };
    await writeFields(agent, "asset", walk?.id ?? "", values);
    await setAssetStatus(agent, [walk?.id ?? ""], "analyzed");
    const report = await applyTo(
      lib,
      sidecarJson({}, [
        { files: ["Walk_00.png"], standalone: true },
        { files: ["x.dat", "y.dat"] },
      ]),
    );
    const assets = await assetRows(lib.ctx);
    const kept = assets.find((row) => row.id === walk?.id);
    assert.deepEqual(
      [kept?.name, kept?.kind, kept?.description, kept?.status],
      ["Hero Walk", "sprite", "Walks.", "analyzed"],
    );
    assert.equal((await groupsOf(lib))["Hero Walk"]?.length, 5);
    const pose = assets.find((row) => row.id !== walk?.id && row.name !== "X");
    assert.deepEqual([pose?.description, pose?.status], [null, "analyzed"]);
    assert.notEqual(pose?.name, "Hero Walk");
    assert.equal(report.warnings.length, 1, "Nobody wrote anything about the other files.");
    assert.match(report.warnings[0] ?? "", /name, kind, description.*"Walk_00\.png"/);
  }));

test("a split into equal parts keeps the values with the old main file", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b", "c", "d"));
    const both = { name: "Both", files: ["a.dat", "b.dat"], primary_file: "b.dat" };
    await applyTo(lib, sidecarJson({}, [both], { provenance: AGENT }));
    const id = (await assetRows(lib.ctx))[0]?.id;
    const entries = [{ files: ["a.dat", "c.dat"], name: "Left" }, { files: ["b.dat", "d.dat"] }];
    const report = await applyTo(lib, sidecarJson({}, entries));
    const assets = await assetRows(lib.ctx);
    assert.deepEqual(await groupsOf(lib), { Both: ["b.dat", "d.dat"], Left: ["a.dat", "c.dat"] });
    assert.equal(assets[0]?.id, id);
    assert.match(report.warnings.join(), /name.*"b\.dat"/);
  }));

test("an agent's values for an absorbed asset are reported, since the group does not take them", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b"));
    const agent = withActor(lib.ctx, { source: "agent", name: "indexer" });
    const [, b] = await assetRows(lib.ctx);
    await writeFields(agent, "asset", b?.id ?? "", { description: "An agent's." });
    const report = await applyTo(lib, sidecarJson({}, [{ files: ["a.dat", "b.dat"] }]));
    assert.deepEqual(
      (await assetRows(lib.ctx)).map((row) => [row.name, row.description]),
      [["A", null]],
    );
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0] ?? "", /description.*"b\.dat"/);
  }));

test("AC-S4 a group takes the lowest status of its files, and the sidecar may raise it", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, { ...dats("a", "b", "c", "d", "e", "f"), "readme.txt": "r" });
    const agent = withActor(lib.ctx, { source: "agent", name: "indexer" });
    const idsOf = async (...names: string[]) =>
      (await assetRows(lib.ctx)).filter((row) => names.includes(row.name)).map((row) => row.id);
    await setAssetStatus(lib.ctx, await idsOf("A", "C", "D"), "reviewed");
    await setAssetStatus(agent, await idsOf("B", "E"), "analyzed");
    const report = await applyTo(
      lib,
      sidecarJson({}, [
        { name: "Reviewed and analyzed", files: ["a.dat", "b.dat"] },
        { name: "Reviewed", files: ["c.dat", "d.dat"] },
        { name: "Analyzed and ignored", files: ["e.dat", "readme.txt"] },
      ]),
    );
    const statuses = async () =>
      Object.fromEntries((await assetRows(lib.ctx)).map((row) => [row.name, row.status]));
    assert.deepEqual(await statuses(), {
      "Analyzed and ignored": "imported",
      F: "imported",
      Reviewed: "reviewed",
      "Reviewed and analyzed": "analyzed",
    });
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0] ?? "", /"a\.dat".*reviewed again/);
    await applyTo(lib, sidecarJson({ status: "reviewed" }));
    assert.equal((await statuses()).F, "analyzed");
    assert.equal((await statuses())["Reviewed and analyzed"], "analyzed");
  }));

test("a late sidecar sets only assets aside that nobody has worked on", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b"));
    const agent = withActor(lib.ctx, { source: "agent", name: "indexer" });
    const [a] = await assetRows(lib.ctx);
    await setAssetStatus(agent, [a?.id ?? ""], "analyzed");
    await applyTo(lib, sidecarJson({ status: "ignored" }));
    assert.deepEqual(
      (await assetRows(lib.ctx)).map((row) => row.status),
      ["analyzed", "ignored"],
    );
  }));

test("a slug and a name that disagree are reported once per sidecar", () =>
  withImportLibrary(async (lib) => {
    const license = { name: "CC0 1.0", slug: "mit" };
    const assets = ["a", "b"].map((name) => ({ files: [`${name}.dat`], license }));
    await importPack(lib, dats("a", "b"), sidecarJson({ license }, assets));
    const { warnings } = await sidecarReportOf(lib);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /"CC0 1\.0".*"MIT License"/);
  }));

test("a person's tags stay, and the sidecar replaces the others", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("oak"), sidecarJson({ tags: ["old", "mine"] }, [], {}));
    await lib.ctx.db
      .updateTable("pack_tags")
      .set({ source: "human" })
      .where("tag_id", "in", (eb) => eb.selectFrom("tags").select("id").where("name", "=", "mine"))
      .execute();
    await applyTo(lib, sidecarJson({ tags: ["new", "Mine"] }));
    const { packs } = await dumpLibrary(lib.ctx);
    assert.deepEqual(packs[0]?.tags, [
      { confidence: null, source: "human", tag: "mine" },
      { confidence: null, source: "importer", tag: "new" },
    ]);
    await applyTo(lib, sidecarJson({ tags: [], description: "" }));
    assert.equal((await dumpLibrary(lib.ctx)).packs[0]?.tags.length, 2, "Empty says nothing.");
  }));

test("a person's tag on an absorbed asset stays theirs when the group has it already", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a", "b"));
    const [a, b] = await assetRows(lib.ctx);
    const tag = { tags: ["tree"], confidence: null };
    await replaceTags(lib.ctx, "asset", [
      { id: a?.id ?? "", source: "agent", ...tag },
      { id: b?.id ?? "", source: "human", ...tag },
    ]);
    await applyTo(lib, sidecarJson({}, [{ files: ["a.dat", "b.dat"], tags: ["other"] }]));
    const rows = await lib.ctx.db
      .selectFrom("asset_tags")
      .innerJoin("tags", "tags.id", "asset_tags.tag_id")
      .select(["tags.name", "asset_tags.source"])
      .orderBy("tags.name")
      .execute();
    assert.deepEqual(rows, [
      { name: "other", source: "importer" },
      { name: "tree", source: "human" },
    ]);
  }));

test("sidecars that name one license share it, and each conflict is reported once", () =>
  withImportLibrary(async (lib) => {
    const license = (value: string) => ({ name: "Shared", terms: { ai_training: { value } } });
    await importPack(lib, dats("a"), sidecarJson({ license: license("no") }), "one.zip");
    const assets = ["b", "c", "d"].map((name) => ({
      files: [`${name}.dat`],
      license: license("yes"),
    }));
    await importPack(
      lib,
      dats("b", "c", "d"),
      sidecarJson({ name: "Two", license: license("yes") }, assets),
      "two.zip",
    );
    const [one, two] = await packRows(lib.ctx);
    assert.equal(one?.license_id, two?.license_id);
    assert.ok(
      (await assetRows(lib.ctx)).slice(1).every((row) => row.license_id === one?.license_id),
    );
    const { licenseConflicts } = await sidecarReportOf(lib, "two.zip");
    assert.deepEqual(licenseConflicts, [
      'The license "Shared" keeps "ai_training" as "no", but the sidecar says "yes".',
    ]);
    const term = await lib.ctx.db
      .selectFrom("license_terms")
      .select("value")
      .where("license_id", "=", one?.license_id ?? "")
      .where("term_key", "=", "ai_training")
      .executeTakeFirst();
    assert.equal(term?.value, "no");
  }));

test("a sidecar made for another archive is applied with a warning", () =>
  withImportLibrary(async (lib) => {
    const archive = { name: "pack.zip", sha256: "0".repeat(64) };
    await importPack(lib, dats("oak"), sidecarJson({}, [], { archive }));
    assert.match((await sidecarReportOf(lib)).warnings.join(), /another archive/);
    assert.equal((await packRows(lib.ctx))[0]?.name, "Forest Tiles");

    const { sha256 } = (await archiveRows(lib.ctx))[0] ?? {};
    const same = { name: "pack.zip", sha256: sha256?.toUpperCase() };
    assert.deepEqual((await applyTo(lib, sidecarJson({}, [], { archive: same }))).warnings, []);
  }));

test("a collection that differs only in case or spacing is the same one", () =>
  withImportLibrary(async (lib) => {
    for (const [n, collection] of ["Tile Sets", " tile  SETS", "tilesets", "C++", "C#"].entries()) {
      const sidecar = sidecarJson({ name: `Pack ${n}`, collection });
      await importPack(lib, dats(`file${n}`), sidecar, `p${n}x.zip`);
    }
    const collections = await lib.ctx.db.selectFrom("collections").selectAll().execute();
    assert.deepEqual(
      collections.map(({ name, slug }) => [name, slug]),
      [
        ["Tile Sets", "tile-sets"],
        ["C++", "c"],
        ["C#", "c-2"],
      ],
    );
    assert.deepEqual(
      (await packRows(lib.ctx)).map((pack) => pack.root_path),
      ["tile-sets/pack-0", "tile-sets/pack-1", "tile-sets/pack-2", "c/pack-3", "c-2/pack-4"],
    );
  }));

test("a vendor that differs only in case or spacing is the same one, and holds no folder", () =>
  withImportLibrary(async (lib) => {
    for (const [n, vendor] of ["Blue Sky", " blue  SKY", "bluesky", "Blue-Sky"].entries()) {
      const sidecar = sidecarJson({ name: `Pack ${n}`, vendor });
      await importPack(lib, dats(`file${n}`), sidecar, `p${n}x.zip`);
    }
    const vendors = await lib.ctx.db.selectFrom("vendors").select(["name", "slug"]).execute();
    assert.deepEqual(vendors, [
      { name: "Blue Sky", slug: "blue-sky" },
      { name: "Blue-Sky", slug: "blue-sky-2" },
    ]);
    const packs = await packRows(lib.ctx);
    assert.equal(new Set(packs.map((pack) => pack.vendor_id)).size, 2);
    assert.ok(packs.every((pack) => !pack.root_path.includes("blue")));
    const { vendor, provenance } = await getPack(lib.ctx, packs[2]?.id ?? "");
    assert.equal(vendor?.name, "Blue Sky");
    assert.ok(provenance.some(({ field, source }) => field === "vendor" && source === "importer"));
    assert.equal((await namesFound(lib.ctx, "blue sky")).length, 4);
  }));

test("hostile names stay inside the library and become plain folders", () =>
  withImportLibrary(async (lib) => {
    const names = [
      ["../../evil", "../..", "untitled/evil"],
      ["x".repeat(300), "Downloads", `downloads-2/${"x".repeat(100)}`],
      ["CON", "aux", "aux_/con_"],
      ["\u001b]0;title\u0007", "__proto__", "proto/0-title"],
    ];
    for (const [n, [name, collection]] of names.entries()) {
      const sidecar = sidecarJson({ name, collection });
      await importPack(lib, dats(`file${n}`), sidecar, `p${n}x.zip`);
    }
    const roots = (await packRows(lib.ctx)).map((pack) => pack.root_path).sort();
    const expected = names.map(([, , path]) => path);
    assert.deepEqual(roots, expected.sort());
    for (const root of roots) assert.equal((await filesUnder(lib.inLibrary(root))).length, 1);
  }));

test("AC-I2 a possible update with its own sidecar is imported and still flagged", () =>
  withImportLibrary(async (lib) => {
    await importPack(lib, dats("a"), null, "forest_v1.zip");
    await importPack(lib, dats("b"), sidecarJson(), "forest_v2.zip");
    const [first, second] = await archiveRows(lib.ctx);
    assert.equal(second?.state, "imported");
    assert.equal(second?.possible_update_of, first?.pack_id);
    assert.equal((await sidecarReportOf(lib, "forest_v2.zip")).matchedEntries, 0);
  }));

test("a pack of 8,500 described files is imported and described again in seconds", () =>
  withImportLibrary(async (lib) => {
    const paths = Array.from({ length: 8500 }, (_, n) => `set${n % 50}/item ${n} of.dat`);
    const sidecar = sidecarJson(
      { status: "analyzed", collection: "Big" },
      paths.map((path, n) => ({
        name: `Item ${n}`,
        kind: "icon",
        description: `The item with the number ${n}.`,
        tags: ["item", `set ${n % 50}`],
        files: [path],
        provenance: AGENT,
      })),
    );
    await importPack(lib, Object.fromEntries(paths.map((path, n) => [path, `${n}`])), sidecar);
    assert.equal((await sidecarReportOf(lib)).matchedEntries, paths.length);
    const start = performance.now();
    await applyTo(lib, sidecar);
    const elapsedMs = performance.now() - start;
    // It takes 2 seconds, and up to 12 on a busy machine of GitHub.
    assert.ok(elapsedMs < 30_000, `Applying took ${elapsedMs} ms.`);
    const assets = await assetRows(lib.ctx);
    assert.ok(assets.every((asset) => asset.status === "analyzed" && asset.kind === "icon"));
    assert.equal((await packRows(lib.ctx))[0]?.status, "analyzed");
  }));
