import assert from "node:assert/strict";
import { test } from "node:test";
import { foretellRestore } from "../../src/backup/restore.ts";
import { type Context, withActor } from "../../src/context.ts";
import { assignCollection } from "../../src/query/collections.ts";
import { InvalidInputError } from "../../src/query/errors.ts";
import { acceptFields, recordProvenance, writeFields } from "../../src/query/fields.ts";
import { getLicense, savePersonCopy } from "../../src/query/license-admin.ts";
import { setPackEntitlement } from "../../src/query/licenses.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { setAssetStatus, setPrimaryFile } from "../../src/query/regroup.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { writeZip } from "../support/archives.ts";
import { copyDownloads, exportAll, readSidecars, restoreAll } from "../support/backups.ts";
import { editAssetShown, editDetailsShown, editPackShown } from "../support/edits.ts";
import { dumpEverything } from "../support/full-dump.ts";
import {
  generatedPack,
  generatedSidecar,
  pick,
  seededRandom,
  wordFor,
} from "../support/generated-packs.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import {
  type ImportLibrary,
  packRows,
  scanAndImport,
  withImportLibrary,
  writeTree,
} from "../support/importing.ts";
import { confirmShown, editShown, insertCopy, licenseIdOf, propose } from "../support/licenses.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

const AGENT = { source: "agent", name: "indexer" } as const;

/** Acts at a moment of its own, so that times that are mixed up are noticed. */
const at = (ctx: Context, time: string): Context => ({ ...ctx, now: () => new Date(time) });

async function assetAt({ db }: Context, path: string) {
  const row = await db
    .selectFrom("files")
    .innerJoin("assets", "assets.id", "files.asset_id")
    .select(["assets.id", "assets.pack_id as packId", "files.id as fileId"])
    .where("files.rel_path", "=", path)
    .executeTakeFirst();
  return row ?? assert.fail(path);
}

/** A library in which everything happened that a backup has to carry. */
async function fillLibrary(lib: ImportLibrary): Promise<void> {
  const { ctx } = lib;
  const image = await generatedPack("forest");
  await writeZip(await lib.inDownloads("shop/forest.zip"), {
    ...image,
    "forest/LICENSE.txt": "You may use the forest in games.",
    "forest/odd ; name's \u00fc\u00e9 #1.dat": "odd",
    "forest/one.dat": "one",
    "forest/two.dat": "two",
    "forest/three.dat": "three",
  });
  await writeZip(await lib.inDownloads("castle.zip"), { "gate.dat": "gate", "wall.dat": "wall" });
  await writeZip(await lib.inDownloads("plain.zip"), { "plain.dat": "plain" });
  await writeZip(await lib.inDownloads("aside.zip"), { "a1.dat": "a1", "b22.dat": "b22" });
  await writeTree(lib.config.downloadsDir, {
    "Cave 1.2/cave.dat": "cave",
    "Cave 1.2/bat.dat": "bat",
  });
  await writeSidecar(
    lib,
    "shop/forest.zip",
    sidecarJson(
      {
        name: "Forest",
        description: "From an agent.",
        tags: ["forest", "tiles"],
        version: "1.0",
        license: {
          name: "House License",
          url: "https://example.com/house",
          terms: { commercial_use: { value: "yes", note: "A note.", source_quote: "You may." } },
          copies: [{ text: "The house text.", taken_at: "2026-01-02T03:04:05.000Z" }],
        },
        entitlement: { store: "A store", order_ref: "A-1", notes: "Two\nlines." },
      },
      [
        {
          files: ["forest/one.dat"],
          name: "One",
          description: "The first.",
          tags: ["first"],
          license: { name: "Asset License", state: "proposed" },
          provenance: { source: "agent", actor: "other", confidence: 0.25, evidence: "A look." },
        },
      ],
      { provenance: { source: AGENT.source, actor: AGENT.name, confidence: 0.5 } },
    ),
  );
  await writeSidecar(
    lib,
    "castle.zip",
    sidecarJson({ name: "Castle", license: { name: "MIT License" } }),
  );
  await scanAndImport(lib);

  const ids = new Map((await packRows(ctx)).map((pack) => [pack.name, pack.id]));
  const idOf = (name: string): string =>
    ids.get(name) ?? assert.fail(`${name} is not in ${[...ids.keys()]}`);
  const [forest, castle, cave] = [idOf("Forest"), idOf("Castle"), idOf("Cave 1 2")];

  // A person writes, accepts and empties values, each at another time.
  await writeFields(at(ctx, "2026-02-01T00:00:00.000Z"), "pack", forest, {
    name: "The \u00fc Forest",
    vendor: "A vendor",
    source_url: "https://example.com/forest",
  });
  await assignCollection(ctx, forest, "Tile Sets");
  const person = at(ctx, "2026-02-02T00:00:00.000Z");
  await recordProvenance(person, "pack", [forest], ["collection"]);
  await acceptFields(at(ctx, "2026-02-03T00:00:00.000Z"), "pack", forest);
  await ctx.db.updateTable("packs").set({ description: null }).where("id", "=", forest).execute();
  await recordProvenance(person, "pack", [forest], ["description"]);
  await replaceTags(ctx, "pack", [
    { id: forest, tags: ["own tag"], source: "human", confidence: null },
    { id: castle, tags: ["stone"], source: "agent", confidence: 0.75 },
  ]);

  // A list of tags that a person emptied, and one that a person edited.
  const one = await assetAt(ctx, "forest/one.dat");
  await ctx.db.deleteFrom("asset_tags").where("asset_id", "=", one.id).execute();
  await recordProvenance(person, "asset", [one.id], ["tags"]);
  const gate = await assetAt(ctx, "gate.dat");
  await replaceTags(ctx, "asset", [
    { id: gate.id, tags: ["iron", "door"], source: "human", confidence: null },
    { id: gate.id, tags: ["guess"], source: "agent", confidence: 0.1 },
    { id: gate.id, tags: ["imported"], source: "importer", confidence: null },
  ]);
  await recordProvenance(person, "asset", [gate.id], ["tags"]);
  await writeFields(withActor(person, AGENT), "asset", gate.id, { style: "pixel" });
  await acceptFields(at(ctx, "2026-02-05T00:00:00.000Z"), "asset", gate.id);

  // Groups of a person: a merge, a split of an animation, and another main file.
  const two = await assetAt(ctx, "forest/two.dat");
  await mergeShown(ctx, two.id, [(await assetAt(ctx, "forest/three.dat")).id]);
  await setPrimaryFile(ctx, two.id, two.fileId);
  await recordProvenance(person, "asset", [two.id], ["primary_file"]);
  const walk = await assetAt(ctx, "forest/Walk_00.png");
  await splitShown(ctx, walk.id, ["forest/Walk_03.png", "forest/Walk_04.png"], "Last Steps");
  const jump = await assetAt(ctx, "forest/Walk_03.png");
  await splitShown(ctx, jump.id, ["forest/Walk_04.png"], "One Step");

  // Statuses: reviewed by a person, ignored, and analyzed by an agent.
  await setAssetStatus(person, [one.id, gate.id], "reviewed");
  await setAssetStatus(person, [(await assetAt(ctx, "wall.dat")).id], "ignored");
  await setAssetStatus(withActor(person, AGENT), [two.id], "analyzed", { confidence: 0.9 });

  // Licenses: edited and confirmed ones, a local copy of a curated one, and one of an asset.
  const house = await licenseIdOf(ctx, "house-license");
  await editShown(ctx, house, {
    resale_as_asset: { value: "no", note: "Asked the author." },
    ai_training: { value: "no" },
  });
  await insertCopy(ctx, house, {
    text: "From the page.",
    takenAt: "2026-03-01T00:00:00.000Z",
    source: "web_page",
    url: "https://example.com/house",
  });
  await savePersonCopy(at(ctx, "2026-03-02T00:00:00.000Z"), {
    licenseId: house,
    text: "Pasted by a person.",
  });
  await confirmShown(at(ctx, "2026-03-03T00:00:00.000Z"), house, [forest]);
  await insertCopy(ctx, house, { text: "A later text.", takenAt: "2026-04-01T00:00:00.000Z" });
  const mit = await licenseIdOf(ctx, "mit");
  const ownMit = await editShown(ctx, mit, { resale_as_asset: { value: "no" } });
  await confirmShown(ctx, ownMit, [castle]);
  const cc0 = await licenseIdOf(ctx, "cc0-1.0");
  await propose(ctx, cave, cc0);
  await propose(ctx, castle, cc0, ["Gate"]);
  await confirmShown(ctx, cc0, [cave]);

  // What the forms of a person write: a pack without a license on purpose, one that is set aside,
  // an asset that has the license of its pack on purpose, and new names for what others still use.
  const [plain, aside] = [idOf("Plain"), idOf("Aside")];
  await propose(ctx, plain, mit);
  await editPackShown(person, plain, { licenseId: null, description: "Edited.", tags: ["own"] });
  await editPackShown(person, aside, { isIgnored: true, collection: "Old Things" });
  await editAssetShown(person, (await assetAt(ctx, "bat.dat")).id, { name: "Bat", tags: ["wing"] });
  const bat = await assetAt(ctx, "bat.dat");
  await editAssetShown(person, bat.id, { licenseId: house });
  await editAssetShown(person, bat.id, { licenseId: null });
  await editAssetShown(person, two.id, {
    primaryFileId: (await assetAt(ctx, "forest/three.dat")).fileId,
  });
  await editDetailsShown(person, house, { name: "House Rules", publisher: "The house" });

  await ctx.db.transaction().execute(async (db) => {
    const current = await db.selectFrom("packs").select("entitlement_id").where("id", "=", castle);
    const { entitlement_id } = await current.executeTakeFirstOrThrow();
    const bought = { store: "Elsewhere", seats: 3, receipt: "receipt.pdf" };
    await setPackEntitlement({ ...ctx, db }, castle, house, bought as never, entitlement_id);
    await recordProvenance({ ...person, db }, "pack", [castle], ["entitlement"]);
  });
  for (const { id } of await packRows(ctx)) {
    await refreshPackStatus(ctx, id);
    await refreshPackSearch(ctx, id);
  }
}

/** Exports everything, and restores it in an empty library. */
async function compareAfterRestore(lib: ImportLibrary, label = ""): Promise<void> {
  const done = await exportAll(lib);
  assert.deepEqual([done.leftOut, done.written + done.unchanged], [[], done.total], label);
  await withImportLibrary(async (other) => {
    await copyDownloads(lib, other);
    await scanAndImport(other);
    await restoreAll(other);
    assert.deepEqual(await dumpEverything(other.ctx), await dumpEverything(lib.ctx), label);
    const sidecars = await readSidecars(lib);
    const again = await exportAll(other);
    assert.deepEqual([again.written, again.unchanged, again.leftOut], [0, done.total, []], label);
    assert.deepEqual(await readSidecars(other), sidecars, label);
  });
}

/** Counts the rows of a table that have a text in them. */
const countRows = (dump: Record<string, string[]>, table: string, text: string): number =>
  (dump[table] ?? []).filter((row) => row.includes(text)).length;

test("AC-S3 AC-S23 AC-S24 a library that is restored from its sidecars is the same", () =>
  withImportLibrary(async (lib) => {
    await fillLibrary(lib);
    const dump = await dumpEverything(lib.ctx);
    // Without these the comparison would say less than it seems to.
    for (const [table, text, count] of [
      ["assets", '"grouped_by":"human"', 4],
      ["assets", '"status":"reviewed"', 2],
      ["assets", '"license_state":"proposed"', 2],
      ["packs", '"license_state":"confirmed"', 3],
      ["packs", '"confirmed_copy_id":"copy license house-license 2026-03-02', 1],
      ["license_copies", '"license_id":"license house-license"', 4],
      ["licenses", "(local copy)", 1],
      ["entitlements", "receipt.pdf", 1],
      ["provenance", '"field":"tags","source":"human"', 2],
      ["provenance", '"field":"description","source":"human"', 1],
      ["provenance", '"accepted_at":"2026-02-05T00:00:00.000Z"', 1],
      ["files", '"frame_index":1', 1],
    ] as const) {
      assert.ok(countRows(dump, table, text) >= count, `${table} has ${text}`);
    }
    await compareAfterRestore(lib);
  }));

const attempt = async (work: () => Promise<unknown>): Promise<void> => {
  try {
    await work();
  } catch (error) {
    // Such as a merge across licenses.
    if (!(error instanceof InvalidInputError)) throw error;
  }
};

/** Does some of what a person or an agent can do to a pack, the same on every run. */
async function changeAtRandom(ctx: Context, packId: string, random: () => number): Promise<void> {
  const licenses = ["mit", "cc0-1.0", "house-license"];
  const moment = at(ctx, `2026-0${1 + Math.floor(random() * 9)}-11T10:00:00.000Z`);
  for (let step = 0; step < 12; step += 1) {
    const assets = await ctx.db
      .selectFrom("assets")
      .select(["id", "name"])
      .where("pack_id", "=", packId)
      .orderBy("id")
      .execute();
    const asset = pick(random, assets);
    const other = pick(random, assets);
    const actor = random() < 0.5 ? moment : withActor(moment, AGENT);
    const license = await licenseIdOf(ctx, pick(random, licenses));
    const word = `${pick(random, ["Oak", "elm", "\u00dclme"])} ${step}`;
    const choice = Math.floor(random() * 11);
    if (choice === 0) await writeFields(actor, "asset", asset.id, { name: word, style: "pixel" });
    if (choice === 1) await writeFields(actor, "pack", packId, { description: word });
    if (choice === 2) await acceptFields(moment, "asset", asset.id);
    if (choice === 3) {
      const source = actor.actor.source;
      await replaceTags(ctx, "asset", [{ id: asset.id, tags: [word], source, confidence: null }]);
    }
    if (choice === 4 && asset.id !== other.id) {
      await attempt(() => mergeShown(moment, asset.id, [other.id]));
    }
    if (choice === 5) {
      const files = await ctx.db
        .selectFrom("files")
        .select("rel_path as path")
        .where("asset_id", "=", asset.id)
        .orderBy("rel_path")
        .execute();
      const paths = files.map((file) => file.path).filter(() => random() < 0.5);
      if (paths.length > 0 && paths.length < files.length) {
        await attempt(() => splitShown(moment, asset.id, paths, word));
      }
    }
    if (choice === 6) await setAssetStatus(actor, [asset.id], pick(random, STATUSES));
    if (choice === 7) await propose(ctx, packId, license);
    if (choice === 8) await propose(ctx, packId, license, [asset.name]);
    if (choice === 9) {
      const uses = await getLicense(ctx, license);
      if (uses.uses.some((use) => use.packId === packId)) {
        await confirmShown(moment, license, [packId]);
      }
    }
    if (choice === 10) {
      await ctx.db
        .updateTable("assets")
        .set({ description: null })
        .where("id", "=", asset.id)
        .execute();
      await recordProvenance(moment, "asset", [asset.id], ["description"]);
    }
  }
  await refreshPackStatus(ctx, packId);
  await refreshPackSearch(ctx, packId);
}

const STATUSES = ["imported", "analyzed", "reviewed", "ignored"] as const;

/** Packs with random sidecars and random changes after the import. */
async function generateLibrary(lib: ImportLibrary, random: () => number, packs: number) {
  const house = { name: "House License", terms: { modification: { value: "yes" } } };
  for (let index = 0; index < packs; index += 1) {
    const word = wordFor(index);
    const files = await generatedPack(word);
    await writeZip(await lib.inDownloads(`${word}.zip`), files);
    const sidecar = generatedSidecar(random, Object.keys(files), ["MIT License", "House License"]);
    const licenses = index === 0 ? { licenses: [house] } : {};
    const pack = { ...(sidecar.pack as object), name: `Pack ${word}` };
    const first = index === 0 ? { license: { name: "House License" } } : {};
    await writeSidecar(lib, `${word}.zip`, {
      ...sidecar,
      ...licenses,
      pack: { ...pack, ...first },
    });
  }
  await scanAndImport(lib);
  // Some of them say something in vain, which a person has seen here and an export may replace.
  await lib.ctx.db.updateTable("archives").set({ sidecar_trust: "settled" }).execute();
  for (const { id } of await packRows(lib.ctx)) await changeAtRandom(lib.ctx, id, random);
}

test("AC-S3 AC-S23 generated libraries are the same after a restore", async () => {
  await Promise.all(
    [1, 2, 3, 4, 5, 6].map((seed) =>
      withImportLibrary(async (lib) => {
        await generateLibrary(lib, seededRandom(seed), 5);
        await compareAfterRestore(lib, `seed ${seed}`);
      }),
    ),
  );
});

test("AC-S3 AC-S19 a restore takes back whatever happened after the export", () =>
  withImportLibrary(async (lib) => {
    const random = seededRandom(20);
    await generateLibrary(lib, random, 6);
    await exportAll(lib);
    const before = await dumpEverything(lib.ctx);
    const ids = (await packRows(lib.ctx)).map((pack) => pack.id);
    for (const id of ids) {
      const { changes, personal } = await foretellRestore(lib.ctx, lib.config, id);
      assert.deepEqual([changes, personal], [[], 0], "Nothing happened yet.");
    }
    for (const id of ids) await changeAtRandom(lib.ctx, id, random);
    assert.notDeepEqual(await dumpEverything(lib.ctx), before);
    const foretold = await restoreAll(lib);
    assert.ok(foretold.every((pack) => pack.changes.length > 0));
    assert.deepEqual(await dumpEverything(lib.ctx), before);
  }));
