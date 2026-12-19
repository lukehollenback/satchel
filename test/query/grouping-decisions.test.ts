import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { insertPackContents, type NewAsset } from "../../src/query/assets.ts";
import { acceptFields, recordProvenance, writeFields } from "../../src/query/fields.ts";
import { foretellSplit, mergeAssets, splitAsset } from "../../src/query/grouping-decisions.ts";
import { setAssetLicense, setPackLicense } from "../../src/query/licenses.ts";
import { createStagedPack } from "../../src/query/packs.ts";
import { setAssetStatus } from "../../src/query/regroup.ts";
import { countFacets } from "../../src/query/search.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { writeZip, type ZipEntries } from "../support/archives.ts";
import { dumpLibrary } from "../support/dump.ts";
import { editAssetShown, originsOf } from "../support/edits.ts";
import { mergeShown, shownAsset, splitShown } from "../support/grouping.ts";
import {
  assetRows,
  type ImportLibrary,
  packRows,
  scan,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { openTestLibrary } from "../support/library.ts";
import { confirmShown, insertCopy, licenseIdOf, propose } from "../support/licenses.ts";
import { makePng } from "../support/media.ts";

const AGENT = { source: "agent", name: "indexer" } as const;

async function images(...paths: readonly string[]): Promise<ZipEntries> {
  const image = await makePng(8, 8);
  return Object.fromEntries(paths.map((path) => [path, image]));
}

const walk = (...numbers: readonly number[]): readonly string[] =>
  numbers.map((number) => `Walk_${`${number}`.padStart(2, "0")}.png`);

/** Runs with one imported archive that has these files. */
function withPack(entries: ZipEntries, run: (lib: ImportLibrary) => Promise<void>): Promise<void> {
  return withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), entries);
    await scanAndImport(lib);
    await run(lib);
  });
}

async function idsByName(ctx: Context): Promise<Record<string, string>> {
  return Object.fromEntries((await assetRows(ctx)).map(({ id, name }) => [name, id]));
}

/** What an asset is made of, as its page shows it. */
async function partsOf(ctx: Context, id: string) {
  const { name, kind, files } = await getAsset(ctx, id);
  const frames = files
    .filter((file) => file.frameIndex !== null)
    .sort((a, b) => (a.frameIndex ?? 0) - (b.frameIndex ?? 0));
  assert.deepEqual(
    frames.map((file) => file.frameIndex),
    frames.map((_, index) => index),
    "Frames are numbered without a gap.",
  );
  return {
    name,
    kind,
    main: files.find((file) => file.isPrimary)?.path,
    frames: frames.map((file) => file.path),
    others: files.filter((file) => file.frameIndex === null).map((file) => file.path),
  };
}

async function eventsOf({ db }: Context) {
  const rows = await db
    .selectFrom("events")
    .select(["type", "entity_id as id", "actor_source as by", "payload"])
    .orderBy("events.id")
    .execute();
  return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload ?? "null") }));
}

const recordsOf = async (ctx: Context, id: string) =>
  new Map((await getAsset(ctx, id)).provenance.map((row) => [row.field, row]));

test("AC-I10 a person splits a grouped asset into its files and merges them, and both survive a rescan", async () =>
  withPack(await images(...walk(0, 1, 2, 3), "oak.png"), async (lib) => {
    const { ctx } = lib;
    const id = (await idsByName(ctx))["Pack Walk"] ?? "";
    assert.deepEqual((await partsOf(ctx, id)).frames, walk(0, 1, 2, 3));
    const singles: string[] = [];
    for (const [path = ""] of [walk(0), walk(2), walk(3)]) {
      singles.push(await splitShown(ctx, id, [path], `My ${path}`));
    }
    const apart = await dumpLibrary(ctx);
    const summary = [];
    for (const row of await assetRows(ctx)) {
      const { name, kind, frames, others } = await partsOf(ctx, row.id);
      assert.deepEqual(frames, [], "One image is no frame.");
      summary.push([name, kind, others]);
    }
    assert.deepEqual(summary, [
      ["My Walk_00.png", "sprite", walk(0)],
      ["My Walk_02.png", "sprite", walk(2)],
      ["My Walk_03.png", "sprite", walk(3)],
      ["Oak", "sprite", ["oak.png"]],
      ["Pack Walk", "sprite", walk(1)],
    ]);
    await scanAndImport(lib);
    assert.deepEqual(await dumpLibrary(ctx), apart);

    const [first = "", ...others] = singles;
    await mergeShown(ctx, first, [...others.reverse(), id]);
    assert.deepEqual(await partsOf(ctx, first), {
      name: "My Walk_00.png",
      kind: "animation",
      main: "Walk_00.png",
      frames: walk(0, 1, 2, 3),
      others: [],
    });
    const together = await dumpLibrary(ctx);
    assert.equal(together.packs[0]?.assets.length, 2);
    await scanAndImport(lib);
    assert.deepEqual(await dumpLibrary(ctx), together);
    const marks = await ctx.db.selectFrom("assets").select(["name", "grouped_by"]).execute();
    assert.deepEqual(
      marks.sort((a, b) => a.name.localeCompare(b.name)).map((row) => row.grouped_by),
      ["human", null],
    );
  }));

test("AC-I32 a split of all files or none, and a merge of what cannot be one asset, are refused", async () =>
  withPack(await images(...walk(0, 1, 2), "oak.png"), async (lib) => {
    const { ctx } = lib;
    await writeZip(await lib.inDownloads("other.zip"), await images("fir.png"));
    await scanAndImport(lib);
    const ids = await idsByName(ctx);
    const [id = "", oak = "", fir = ""] = [ids["Pack Walk"], ids.Oak, ids.Fir];
    const before = [await dumpLibrary(ctx), await eventsOf(ctx)];
    const shown = await shownAsset(ctx, id);
    const all = (await getAsset(ctx, id)).files.map((file) => file.id);
    const [strange = ""] = (await getAsset(ctx, oak)).files.map((file) => file.id);
    const split = (fileIds: readonly string[]) =>
      splitAsset(ctx, { ...shown, fileIds, name: "Part" });
    await assert.rejects(split([]), /at least one/);
    await assert.rejects(split(all), /Leave at least one file/);
    await assert.rejects(split([...all, ...all]), /Leave at least one file/);
    await assert.rejects(split([strange]), /not in the asset/);
    await assert.rejects(split([all[0] ?? "", strange]), /not in the asset/);
    await assert.rejects(mergeAssets(ctx, { ...shown, others: [] }), /at least one/);
    await assert.rejects(mergeAssets(ctx, { ...shown, others: [shown] }), /with itself/);
    await assert.rejects(mergeShown(ctx, id, [oak, fir]), /same pack/);
    assert.deepEqual([await dumpLibrary(ctx), await eventsOf(ctx)], before);
  }));

test("AC-D19 a main file that a merge chose cannot be accepted", async () =>
  withPack(await images(...walk(0, 1, 2)), async ({ ctx }) => {
    const { "Pack Walk": id = "" } = await idsByName(ctx);
    const first = await splitShown(ctx, id, walk(0));
    // As a sidecar that names the main file leaves it.
    await recordProvenance(withActor(ctx, IMPORTER), "asset", [id], ["primary_file"]);
    await mergeShown(ctx, id, [first]);
    const main = (await getAsset(ctx, id)).files.find((file) => file.isPrimary);
    assert.equal(main?.path, "Walk_00.png");
    assert.equal((await originsOf(ctx, id)).primary_file, undefined);
    await editAssetShown(ctx, id, { primaryFileId: main?.id ?? "" });
    assert.equal((await originsOf(ctx, id)).primary_file, undefined);
  }));

test("AC-I33 only a person splits and merges, and only what the page showed", async () =>
  withPack(await images(...walk(0, 1, 2), "oak.png", "fir.png"), async (lib) => {
    const { ctx } = lib;
    const ids = await idsByName(ctx);
    const [id = "", oak = "", fir = ""] = [ids["Pack Walk"], ids.Oak, ids.Fir];
    const agent = withActor(ctx, AGENT);
    const importer = withActor(ctx, IMPORTER);
    for (const other of [agent, importer]) {
      await assert.rejects(splitShown(other, id, walk(1)), /Only a human can split/);
      await assert.rejects(mergeShown(other, oak, [fir]), /Only a human can merge/);
    }
    const mit = await licenseIdOf(ctx, "mit");
    const packId = (await getAsset(ctx, id)).packId;
    const tag = { tags: ["new"], source: "human", confidence: null } as const;
    const changes: readonly ((id: string) => Promise<unknown>)[] = [
      (asset) => writeFields(agent, "asset", asset, { description: "Other." }),
      (asset) => acceptFields(ctx, "asset", asset),
      (asset) => replaceTags(ctx, "asset", [{ id: asset, ...tag }]),
      (asset) => setAssetStatus(agent, [asset], "analyzed"),
      () => setPackLicense(ctx, packId, mit, "proposed"),
      (asset) => setAssetLicense(ctx, asset, mit, "proposed"),
    ];
    for (const [index, change] of changes.entries()) {
      const [first, second] = [await shownAsset(ctx, oak), await shownAsset(ctx, fir)];
      const fileIds = (await getAsset(ctx, id)).files.slice(0, 1).map((file) => file.id);
      const split = { ...(await shownAsset(ctx, id)), fileIds, name: "Part" };
      for (const changed of [id, fir]) await change(changed);
      const before = [await dumpLibrary(ctx), await eventsOf(ctx)];
      const context = `change ${index}`;
      await assert.rejects(splitAsset(ctx, split), /changed since/, context);
      await assert.rejects(mergeAssets(ctx, { ...first, others: [second] }), /changed since/);
      await assert.rejects(mergeAssets(ctx, { ...second, others: [first] }), /changed since/);
      assert.deepEqual([await dumpLibrary(ctx), await eventsOf(ctx)], before, context);
    }
    // The files are a part of it as well.
    const shown = await shownAsset(ctx, id);
    await splitShown(ctx, id, walk(0));
    const others = [await shownAsset(ctx, oak)];
    await assert.rejects(mergeAssets(ctx, { ...shown, others }), /changed since/);
  }));

test("AC-I34 both parts of a split have what was said about the whole", async () =>
  withPack(await images("a/oak.png", "b/fir.png"), async (lib) => {
    const { ctx } = lib;
    const agent = withActor(ctx, AGENT);
    const ids = await idsByName(ctx);
    const id = ids.Oak ?? "";
    await mergeShown(ctx, id, [ids.Fir ?? ""]);
    const origin = { confidence: 0.8, evidence: "Seen." };
    const said = { description: "Two trees.", style: "flat", kind: "icon" };
    await writeFields(agent, "asset", id, said, origin);
    await acceptFields(ctx, "asset", id);
    await replaceTags(ctx, "asset", [
      { id, tags: ["tree"], source: "human", confidence: null },
      { id, tags: ["green"], source: "agent", confidence: 0.5 },
    ]);
    await setAssetStatus(ctx, [id], "reviewed");
    const mit = await licenseIdOf(ctx, "mit");
    const { packId } = await getAsset(ctx, id);
    const copy = await insertCopy(ctx, mit, { text: "MIT", takenAt: "2026-01-01T00:00:00.000Z" });
    await propose(ctx, packId, mit, ["Oak"]);
    await confirmShown(ctx, mit, [packId]);
    const before = await getAsset(ctx, id);

    const part = await splitShown(ctx, id, ["b/fir.png"], "My Fir");
    const eventsAfter = (await eventsOf(ctx)).slice(-1);
    for (const [asset, name] of [
      [await getAsset(ctx, id), "Oak"],
      [await getAsset(ctx, part), "My Fir"],
    ] as const) {
      const { description, style, kind, status, tags, license, hasOwnLicense } = asset;
      assert.deepEqual({ description, style, kind }, said, name);
      assert.deepEqual([asset.name, status, hasOwnLicense], [name, "reviewed", true]);
      assert.deepEqual([tags, license], [before.tags, before.license]);
      const records = asset.provenance.filter((row) => row.field !== "name");
      const expected = before.provenance.filter((row) => row.field !== "name");
      assert.deepEqual(records, expected, name);
    }
    assert.deepEqual((await recordsOf(ctx, part)).get("name")?.source, "human");
    const copies = await ctx.db.selectFrom("assets").select("confirmed_copy_id").execute();
    assert.deepEqual(
      copies.map((row) => row.confirmed_copy_id),
      [copy, copy],
    );
    assert.deepEqual(eventsAfter, [
      {
        type: "asset.split",
        id,
        by: "human",
        payload: { newAssetId: part, name: "My Fir", files: 1 },
      },
    ]);
  }));

test("AC-I35 a merge loses neither tags nor what a person decided, and tells what is left over", async () =>
  withPack(await images("a.png", "b.png", "c.png", "d.png"), async (lib) => {
    const { ctx } = lib;
    const agent = withActor(ctx, AGENT);
    const ids = await idsByName(ctx);
    const [a = "", b = "", c = "", d = ""] = [ids.A, ids.B, ids.C, ids.D];
    const tag = (id: string, source: "human" | "agent" | "importer", ...tags: string[]) =>
      replaceTags(ctx, "asset", [
        { id, tags, source, confidence: source === "human" ? null : 0.5 },
      ]);
    await tag(a, "importer", "shared", "first");
    await tag(b, "agent", "shared", "second");
    await tag(c, "human", "shared", "third");
    await writeFields(agent, "asset", a, { description: "An agent's." });
    await writeFields(ctx, "asset", b, { name: "My B", description: "Mine." });
    await writeFields(ctx, "asset", c, { description: "Mine too.", kind: "icon" });
    await writeFields(agent, "asset", c, { style: "flat" });
    await writeFields(agent, "asset", d, { name: "Agent D", style: "pixel art" });
    const count = (await eventsOf(ctx)).length;

    const { dropped } = await mergeShown(ctx, a, [b, c, d]);
    const merged = await getAsset(ctx, a);
    assert.deepEqual(
      merged.tags.map(({ name, source }) => [name, source]),
      [
        ["first", "importer"],
        ["second", "agent"],
        ["shared", "human"],
        ["third", "human"],
      ],
    );
    assert.deepEqual([merged.name, merged.description, merged.style], ["A", "Mine.", "flat"]);
    const records = await recordsOf(ctx, a);
    assert.deepEqual(
      ["name", "description", "style"].map((field) => records.get(field)?.source),
      ["importer", "human", "agent"],
    );
    const expected = [
      { assetName: "My B", field: "name", value: "My B" },
      { assetName: "C", field: "kind", value: "icon" },
      { assetName: "C", field: "description", value: "Mine too." },
    ];
    assert.deepEqual(dropped, expected);
    const events = (await eventsOf(ctx)).slice(count);
    const absorbed = [
      { id: b, name: "My B" },
      { id: c, name: "C" },
      { id: d, name: "Agent D" },
    ];
    assert.deepEqual(events, [
      {
        type: "asset.merged",
        id: a,
        by: "human",
        payload: { absorbed, dropped: expected, needsReview: false, needsConfirmation: false },
      },
    ]);
    // Nothing of the assets that are gone is left behind.
    for (const id of [b, c, d]) {
      const rows = [
        ...(await ctx.db
          .selectFrom("provenance")
          .where("entity_id", "=", id)
          .select("id")
          .execute()),
        ...(await ctx.db
          .selectFrom("asset_tags")
          .where("asset_id", "=", id)
          .select("id")
          .execute()),
      ];
      assert.deepEqual(rows, []);
    }
    assert.equal((await countFacets(ctx, {})).total, 1);
  }));

test("AC-I35 a merge says when it takes back a review, a confirmation or an ignored status", async () => {
  for (const isTargetDecided of [true, false]) {
    await withPack(await images("a.png", "b.png", "c.png"), async ({ ctx }) => {
      const ids = await idsByName(ctx);
      const [a = "", b = "", c = ""] = [ids.A, ids.B, ids.C];
      const decided = isTargetDecided ? a : b;
      const { packId } = await getAsset(ctx, a);
      const mit = await licenseIdOf(ctx, "mit");
      await propose(ctx, packId, mit);
      await setAssetLicense(ctx, decided, mit, "confirmed");
      await setAssetStatus(ctx, [decided], "reviewed");
      const both = { needsReview: true, needsConfirmation: true };
      assert.deepEqual(await mergeShown(ctx, a, [b]), { dropped: [], ...both });
      const [event] = (await eventsOf(ctx)).slice(-1);
      assert.deepEqual(event?.payload, { absorbed: [{ id: b, name: "B" }], dropped: [], ...both });
      const { status, license } = await getAsset(ctx, a);
      assert.deepEqual([status, license?.state], ["imported", "proposed"]);

      await setAssetStatus(ctx, [c], "ignored");
      assert.deepEqual(await mergeShown(ctx, a, [c]), {
        dropped: [{ assetName: "C", field: "status", value: "ignored" }],
        needsReview: false,
        needsConfirmation: false,
      });
    });
  }
});

test("a value that a person decided about stays on the asset that keeps its id", async () =>
  withPack(await images("a.png", "b.png"), async ({ ctx }) => {
    const ids = await idsByName(ctx);
    const [a = "", b = ""] = [ids.A, ids.B];
    await writeFields(ctx, "asset", a, { description: "Same.", style: "flat" });
    await writeFields(ctx, "asset", b, { description: "Same.", style: "pixel art" });
    const { dropped } = await mergeShown(ctx, a, [b]);
    const { description, style } = await getAsset(ctx, a);
    assert.deepEqual([description, style], ["Same.", "flat"]);
    assert.deepEqual(dropped, [{ assetName: "B", field: "style", value: "pixel art" }]);
  }));

test("AC-I36 a numbered run becomes an animation, and a frame goes back to its place", async () => {
  const crystals = Array.from({ length: 12 }, (_, n) => `Crystal${n + 1}.png`);
  await withPack(await images(...crystals, "x/5.png", "x/7.png", "x/9.png"), async ({ ctx }) => {
    const ids = await idsByName(ctx);
    const idOf = (name: string) => ids[name] ?? assert.fail(name);
    const id = idOf("Crystal 7");
    const others = [12, 1, 2, 3, 11, 10, 4, 5, 6, 9, 8].map((n) => idOf(`Crystal ${n}`));
    await mergeShown(ctx, id, others);
    const merged = {
      name: "Crystal 7",
      kind: "animation",
      main: "Crystal1.png",
      frames: crystals,
      others: [],
    };
    assert.deepEqual(await partsOf(ctx, id), merged);

    const part = await splitShown(ctx, id, ["Crystal5.png", "Crystal1.png"], "Two");
    assert.deepEqual((await partsOf(ctx, part)).frames, ["Crystal1.png", "Crystal5.png"]);
    // The import had named it for the file that is its main one no more.
    const left = await partsOf(ctx, id);
    assert.deepEqual([left.name, left.main], ["Crystal", "Crystal2.png"]);
    await mergeShown(ctx, id, [part]);
    assert.deepEqual(await partsOf(ctx, id), { ...merged, name: "Crystal" });

    // With numbers missing, nothing says that single images are frames.
    const [five = "", ...rest] = (await assetRows(ctx))
      .filter((asset) => asset.id !== id)
      .map((asset) => asset.id);
    await mergeShown(ctx, five, rest);
    assert.deepEqual((await partsOf(ctx, five)).frames, []);
  });
});

test("animations that are no one series follow each other, and other files become no frames", async () => {
  const runs = ["Run_1.png", "Run_2.png", "Run_3.png"];
  const entries = { ...(await images(...runs, ...walk(1, 2, 3))), "Walk.psd": "psd" };
  await withPack(entries, async ({ ctx }) => {
    const rows = await assetRows(ctx);
    const idOf = async (path: string) => {
      for (const { id } of rows) {
        if ((await getAsset(ctx, id)).files.some((file) => file.path === path)) return id;
      }
      return assert.fail(path);
    };
    const [id, run, psd] = [
      await idOf("Walk_01.png"),
      await idOf("Run_1.png"),
      await idOf("Walk.psd"),
    ];
    await mergeShown(ctx, id, [psd, run]);
    const { kind, main, frames, others } = await partsOf(ctx, id);
    assert.deepEqual(
      { kind, main, frames, others },
      {
        kind: "animation",
        main: "Walk_01.png",
        frames: [...walk(1, 2, 3), ...runs],
        others: ["Walk.psd"],
      },
    );
  });
});

test("a split derives the kind, the name and the main file of what is left", async () => {
  const entries = {
    ...(await images("hero.png", "elm.png")),
    "hero.json": "{}",
    "hero.xml": "<a/>",
    "boom.wav": "no sound",
  };
  await withPack(entries, async ({ ctx }) => {
    const ids = await idsByName(ctx);
    const hero = ids.Hero ?? "";
    assert.equal((await partsOf(ctx, hero)).kind, "spritesheet");
    const data = await splitShown(ctx, hero, ["hero.xml"], "Data");
    assert.deepEqual(
      [(await partsOf(ctx, data)).kind, (await partsOf(ctx, hero)).kind],
      ["other", "spritesheet"],
    );
    await mergeShown(ctx, hero, [ids.Elm ?? "", data]);
    // The name came from the main file, which is the one that leaves now.
    await splitShown(ctx, hero, ["hero.png"], "Alone");
    const left = { name: "Elm", kind: "sprite", main: "elm.png", frames: [] };
    assert.deepEqual(await partsOf(ctx, hero), {
      ...left,
      others: ["elm.png", "hero.json", "hero.xml"],
    });
    assert.equal((await recordsOf(ctx, hero)).get("kind")?.source, "importer");
  });
  await withPack(await images(...walk(0, 1, 2, 3)), async ({ ctx }) => {
    const [{ id } = { id: "" }] = await assetRows(ctx);
    await writeFields(ctx, "asset", id, { name: "My Walk", kind: "animation" });
    const part = await splitShown(ctx, id, walk(0, 1), "Start");
    assert.equal((await recordsOf(ctx, part)).get("kind")?.source, "human");
    const pose = await splitShown(ctx, id, walk(2), "Pose");
    const [kept, still] = [await partsOf(ctx, id), await partsOf(ctx, pose)];
    assert.deepEqual([kept.name, kept.kind, still.kind], ["My Walk", "animation", "sprite"]);
    assert.deepEqual([kept.frames, still.frames], [[], []], "One image is no frame.");
  });
});

test("a merge takes the lowest status, and the pack follows", async () =>
  withPack(await images("a.png", "b.png", "c.png"), async ({ ctx }) => {
    const ids = await idsByName(ctx);
    const [a = "", b = "", c = ""] = [ids.A, ids.B, ids.C];
    const statuses = async () =>
      [(await getAsset(ctx, a)).status, (await packRows(ctx))[0]?.status] as const;
    await setAssetStatus(ctx, [a, c], "reviewed");
    await setAssetStatus(withActor(ctx, AGENT), [b], "analyzed");
    await mergeShown(ctx, a, [c]);
    assert.deepEqual(await statuses(), ["reviewed", "analyzed"]);
    await mergeShown(ctx, a, [b]);
    assert.deepEqual(await statuses(), ["analyzed", "analyzed"]);
    const record = (await recordsOf(ctx, a)).get("status");
    assert.deepEqual([record?.source, record?.actor], ["agent", "indexer"]);
    const { analyzed } = Object.fromEntries(
      (await ctx.db.selectFrom("asset_search").select("status").execute()).map((r) => [
        r.status,
        1,
      ]),
    );
    assert.equal(analyzed, 1);
  }));

test("AC-L31 a merge has the lowest license state and the weakest confirmation", async () => {
  const entries = await images("a.png", "b.png", "c.png");
  const licenseOf = async (ctx: Context, id: string) => {
    const row = await ctx.db
      .selectFrom("assets")
      .select(["license_id", "license_state", "confirmed_copy_id"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const applied = (await getAsset(ctx, id)).license?.state ?? null;
    return { own: row.license_id, state: applied, copy: row.confirmed_copy_id };
  };
  await withPack(entries, async ({ ctx }) => {
    const ids = await idsByName(ctx);
    const [a = "", b = "", c = ""] = [ids.A, ids.B, ids.C];
    const { packId } = await getAsset(ctx, a);
    const [mit, cc0] = [await licenseIdOf(ctx, "mit"), await licenseIdOf(ctx, "cc0-1.0")];
    await propose(ctx, packId, mit);
    await propose(ctx, packId, cc0, ["B"]);
    const before = await dumpLibrary(ctx);
    await assert.rejects(mergeShown(ctx, a, [b]), /"MIT License" and "CC0 1.0"/);
    assert.deepEqual(await dumpLibrary(ctx), before);

    const old = await insertCopy(ctx, mit, { text: "Old", takenAt: "2026-01-01T00:00:00.000Z" });
    await propose(ctx, packId, mit, ["B", "C"]);
    await confirmShown(ctx, mit, [packId]);
    await insertCopy(ctx, mit, { text: "New", takenAt: "2026-02-01T00:00:00.000Z" });
    const stale = await confirmationOf(ctx, b);
    await confirmShown(ctx, mit, [packId]);
    await restoreConfirmation(ctx, b, stale);
    await mergeShown(ctx, a, [b]);
    assert.deepEqual(await licenseOf(ctx, a), { own: mit, state: "confirmed", copy: old });
    assert.equal((await recordsOf(ctx, a)).get("license")?.source, "human");

    await setAssetLicense(ctx, c, mit, "confirmed", null);
    await mergeShown(ctx, a, [c]);
    assert.deepEqual(await licenseOf(ctx, a), { own: mit, state: "confirmed", copy: null });
  });
  for (const isTargetConfirmed of [true, false]) {
    await withPack(entries, async ({ ctx }) => {
      const ids = await idsByName(ctx);
      const [a = "", b = ""] = [ids.A, ids.B];
      const { packId } = await getAsset(ctx, a);
      const mit = await licenseIdOf(ctx, "mit");
      const copy = await insertCopy(ctx, mit, { text: "MIT", takenAt: "2026-01-01T00:00:00.000Z" });
      await propose(ctx, packId, mit);
      await setAssetLicense(ctx, isTargetConfirmed ? a : b, mit, "confirmed", copy);
      await mergeShown(ctx, a, [b]);
      assert.deepEqual(await licenseOf(ctx, a), { own: mit, state: "proposed", copy: null });
      const states = await countFacets(ctx, {});
      assert.deepEqual(states.licenseStates, [{ value: "proposed", count: 2 }]);
    });
  }
  // No license is different from any.
  await withPack(entries, async ({ ctx }) => {
    const ids = await idsByName(ctx);
    const [a = "", b = "", c = ""] = [ids.A, ids.B, ids.C];
    await setAssetLicense(ctx, b, await licenseIdOf(ctx, "mit"), "proposed");
    await assert.rejects(mergeShown(ctx, a, [b]), /no license and "MIT License"/);
    await mergeShown(ctx, a, [c]);
    assert.deepEqual(await licenseOf(ctx, a), { own: null, state: null, copy: null });
  });
});

const confirmationOf = (ctx: Context, id: string) =>
  ctx.db
    .selectFrom("assets")
    .select(["license_state", "confirmed_copy_id"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

async function restoreConfirmation(
  ctx: Context,
  id: string,
  state: Awaited<ReturnType<typeof confirmationOf>>,
): Promise<void> {
  await ctx.db.updateTable("assets").set(state).where("id", "=", id).execute();
}

const MANY = 5000;
const LIMIT_MS = 5000;

/** Adds a pack of 5,000 frames, as one animation or as one asset for each. */
async function addFrames(person: Context, name: string, isOneAsset: boolean): Promise<string> {
  const ctx = withActor(person, IMPORTER);
  const packId = await createStagedPack(ctx, name, name);
  const paths = Array.from({ length: MANY }, (_, n) => `frame_${`${n}`.padStart(4, "0")}.png`);
  const asset = { name, status: "imported" };
  const assets: readonly NewAsset[] = isOneAsset
    ? [
        {
          ...asset,
          kind: "animation",
          primary: paths[0] ?? "",
          members: paths.map((path, frameIndex) => ({ path, frameIndex, form: null })),
        },
      ]
    : paths.map((path) => ({
        ...asset,
        kind: "sprite",
        primary: path,
        members: [{ path, frameIndex: null, form: null }],
      }));
  const file = { size: 1, mime: "image/png", width: 8, height: 8, durationMs: null };
  const files = paths.map((path) => ({
    ...file,
    path,
    sha256: path,
    frameCount: null,
    references: [],
  }));
  await insertPackContents(ctx, packId, assets, files);
  await refreshPackSearch(ctx, packId);
  return packId;
}

test("AC-I38 splitting and merging thousands of files stays quick", {
  timeout: 120_000,
}, async (t) => {
  const lib = await openTestLibrary();
  t.after(lib.close);
  const { ctx } = lib;
  const measure = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    const result = await run();
    const elapsedMs = performance.now() - start;
    t.diagnostic(`${what}: ${Math.round(elapsedMs)} ms`);
    assert.ok(elapsedMs < LIMIT_MS, `${what} took ${elapsedMs} ms.`);
    return result;
  };
  const idsIn = async (packId: string) =>
    (
      await ctx.db
        .selectFrom("assets")
        .select("id")
        .where("pack_id", "=", packId)
        .orderBy("id")
        .execute()
    ).map((row) => row.id);

  const [id = ""] = await idsIn(await addFrames(ctx, "One", true));
  const whole = await getAsset(ctx, id);
  const fileIds = whole.files.filter((_, index) => index % 2 === 0).map((file) => file.id);
  const { revision } = whole;
  const { id: part } = await measure("A split", () =>
    splitAsset(ctx, { assetId: id, revision, fileIds, name: "Half" }),
  );
  assert.equal((await partsOf(ctx, part)).frames.length, MANY / 2);
  const others = [await shownAsset(ctx, part)];
  const target = await shownAsset(ctx, id);
  await measure("A merge", () => mergeAssets(ctx, { ...target, others }));
  assert.deepEqual(
    (await partsOf(ctx, id)).frames,
    whole.files.map((file) => file.path),
  );

  const [first = "", ...rest] = await idsIn(await addFrames(ctx, "Many", false));
  const shown: Awaited<ReturnType<typeof shownAsset>>[] = [];
  for (const other of rest) shown.push(await shownAsset(ctx, other));
  const keeper = await shownAsset(ctx, first);
  await measure("A merge of single files", () => mergeAssets(ctx, { ...keeper, others: shown }));
  assert.equal((await partsOf(ctx, first)).frames.length, MANY);
});

test("a scan after a split finds nothing to do", async () =>
  withPack(await images(...walk(0, 1, 2)), async (lib) => {
    const [{ id } = { id: "" }] = await assetRows(lib.ctx);
    await splitShown(lib.ctx, id, walk(1));
    const count = (await eventsOf(lib.ctx)).length;
    assert.equal((await scan(lib)).queued, 0);
    assert.equal((await eventsOf(lib.ctx)).length, count);
  }));

test("AC-U142 a split foretells the name and the kind of what stays, and changes nothing", async () =>
  withPack(await images(...walk(0, 1, 2), "gate.png", "wall.png"), async (lib) => {
    const { ctx } = lib;
    const ids = await idsByName(ctx);
    const [gate = "", wall = "", id = ""] = [ids.Gate, ids.Wall, ids["Pack Walk"]];
    await mergeShown(ctx, gate, [wall]);
    for (const [assetId, paths, expected] of [
      [id, walk(1, 2), { name: "Pack Walk", kind: "sprite" }],
      [gate, ["gate.png"], { name: "Wall", kind: "sprite" }],
    ] as const) {
      const leaving = new Set<string>(paths);
      const before = [await dumpLibrary(ctx), await eventsOf(ctx)];
      const { revision, files } = await getAsset(ctx, assetId);
      const fileIds = files.filter((file) => leaving.has(file.path)).map((file) => file.id);
      assert.equal(fileIds.length, paths.length);
      const shown = { assetId, revision, fileIds };
      assert.deepEqual(await foretellSplit(ctx, shown), expected);
      assert.deepEqual([await dumpLibrary(ctx), await eventsOf(ctx)], before);
      const { remaining } = await splitAsset(ctx, { ...shown, name: "Part" });
      assert.deepEqual(remaining, expected);
      const { name, kind } = await getAsset(ctx, assetId);
      assert.deepEqual({ name, kind }, expected);
      await assert.rejects(foretellSplit(ctx, shown), /changed since/);
    }
  }));

test("AC-U143 the same merge asked again is answered with what the first one did", async () =>
  withPack(await images("gate.png", "wall.png", "oak.png"), async (lib) => {
    const { ctx } = lib;
    const ids = await idsByName(ctx);
    const [gate = "", wall = "", oak = ""] = [ids.Gate, ids.Wall, ids.Oak];
    await writeFields(ctx, "asset", wall, { name: "My Wall" });
    const others = [await shownAsset(ctx, wall), await shownAsset(ctx, oak)];
    const merge = { ...(await shownAsset(ctx, gate)), others };
    const first = await mergeAssets(ctx, merge);
    assert.deepEqual(first.dropped, [{ assetName: "My Wall", field: "name", value: "My Wall" }]);
    const after = [await dumpLibrary(ctx), await eventsOf(ctx)];
    assert.deepEqual(await mergeAssets(ctx, merge), first);
    // A page that showed the changes names the revision of now, and perhaps another order.
    const now = { ...(await shownAsset(ctx, gate)), others: others.toReversed() };
    assert.deepEqual(await mergeAssets(ctx, now), first);
    assert.deepEqual([await dumpLibrary(ctx), await eventsOf(ctx)], after);

    // Another merge is not the same one, and neither is one that was undone since.
    await assert.rejects(mergeAssets(ctx, { ...now, others: others.slice(1) }), /does not exist/);
    const main = { ...(await shownAsset(ctx, gate)), others: [{ assetId: "x", revision: "x" }] };
    await assert.rejects(mergeAssets(ctx, main), /does not exist/);
    await splitShown(ctx, gate, ["oak.png"], "Oak");
    const later = { ...(await shownAsset(ctx, gate)), others };
    await assert.rejects(mergeAssets(ctx, later), /does not exist/);
  }));
