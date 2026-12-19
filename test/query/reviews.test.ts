import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { writeFields } from "../../src/query/fields.ts";
import { mergeAssets } from "../../src/query/grouping-decisions.ts";
import { listInbox } from "../../src/query/inbox.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { getPackGroup, renamePackGroup } from "../../src/query/pack-groups.ts";
import {
  createStagedPack,
  type PackStatus,
  refreshPackStatus,
  setPackStatus,
} from "../../src/query/packs.ts";
import { setAssetStatus } from "../../src/query/regroup.ts";
import { reviewPacks, sendPacksBack } from "../../src/query/reviews.ts";
import { countFacets } from "../../src/query/search.ts";
import { refreshStatus } from "../../src/query/search-index.ts";
import { getTagNamed, renameTag } from "../../src/query/tag-edits.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { writeZip } from "../support/archives.ts";
import { deferred } from "../support/deferred.ts";
import {
  applyLate,
  assetNamed,
  contentOf,
  editAssetShown,
  editPackShown,
  originsOf,
} from "../support/edits.ts";
import { archiveRows, packRows, scanAndImport, withImportLibrary } from "../support/importing.ts";
import { openTestLibrary } from "../support/library.ts";
import { addPack, licenseIdOf, propose } from "../support/licenses.ts";
import { withQueryHook, writtenTable } from "../support/query-hook.ts";
import { sidecarJson } from "../support/sidecars.ts";

const AGENT = { source: "agent", name: "indexer" } as const;

async function withLibrary(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

/** What a page sends that shows these packs now. */
const shownPacks = (ctx: Context, ids: readonly string[]) =>
  Promise.all(ids.map(async (id) => ({ id, revision: (await getPack(ctx, id)).reviewRevision })));

/** Marks packs as reviewed right after the page was opened. */
const reviewShown = async (ctx: Context, ids: readonly string[]) =>
  reviewPacks(ctx, await shownPacks(ctx, ids));

/** The status of each asset of a pack and of the pack itself, with the index beside it. */
async function statusesOf({ db }: Context, packId: string) {
  const rows = await db
    .selectFrom("assets")
    .innerJoin("asset_search", "asset_search.asset_id", "assets.id")
    .select(["assets.name", "assets.status", "asset_search.status as indexed"])
    .where("assets.pack_id", "=", packId)
    .orderBy("assets.name")
    .execute();
  for (const row of rows) assert.equal(row.indexed, row.status, row.name);
  const pack = await db
    .selectFrom("packs")
    .select("status")
    .where("id", "=", packId)
    .executeTakeFirstOrThrow();
  return { pack: pack.status, assets: rows.map((row) => row.status) };
}

async function setStatus(ctx: Context, name: string, status: PackStatus): Promise<void> {
  const { db } = ctx;
  const assets = await db.selectFrom("assets").select("id").where("name", "=", name).execute();
  const ids = assets.map(({ id }) => id);
  await setAssetStatus(withActor(ctx, IMPORTER), ids, status);
  await refreshStatus(ctx, ids, status);
}

/** Everything that a review could change, without the pack that was chosen. */
async function everythingBut({ db }: Context, packId: string) {
  const assets = await db.selectFrom("assets").selectAll().orderBy("id").execute();
  const others = assets.filter((asset) => asset.pack_id !== packId);
  const ids = new Set([...others.map((asset) => asset.id)]);
  const packs = await db.selectFrom("packs").selectAll().where("id", "!=", packId).execute();
  for (const pack of packs) ids.add(pack.id);
  const provenance = await db.selectFrom("provenance").selectAll().orderBy("id").execute();
  const search = await db.selectFrom("asset_search").selectAll().orderBy("id").execute();
  return {
    others,
    packs,
    provenance: provenance.filter((row) => ids.has(row.entity_id)),
    search: search.filter((row) => ids.has(row.asset_id)),
  };
}

/** The events of what a person did. The library was filled by others. */
const events = ({ db }: Context) =>
  db.selectFrom("events").selectAll().where("actor_source", "=", "human").orderBy("id").execute();

test("AC-R7 a review accepts what agents said, and confirms no license", () =>
  withLibrary(async (ctx) => {
    const agent = withActor(ctx, AGENT);
    const mit = await licenseIdOf(ctx, "mit");
    const packs = [await addPack(ctx, "Trees", ["Elm", "Oak"]), await addPack(ctx, "Doors")];
    for (const packId of packs) {
      await propose(ctx, packId, mit);
      await writeFields(agent, "pack", packId, { description: "Of an agent." });
    }
    await propose(ctx, packs[0] ?? "", mit, ["Elm"]);
    assert.deepEqual(await reviewShown(ctx, packs), { changed: 2, outdated: [] });
    for (const packId of packs) {
      assert.equal((await getPack(ctx, packId)).license?.state, "proposed");
    }
    const { licenseStates } = await countFacets(ctx, {});
    assert.deepEqual(licenseStates, [{ value: "proposed", count: 3 }]);
    const open = await ctx.db
      .selectFrom("provenance")
      .select(["entity", "field"])
      .distinct()
      .where("source", "!=", "human")
      .where("accepted_at", "is", null)
      .orderBy("entity")
      .execute();
    assert.deepEqual(open, [
      { entity: "asset", field: "license" },
      { entity: "pack", field: "license" },
    ]);
  }));

test("AC-R8 only the chosen packs are reviewed, with one event for each, and once", () =>
  withLibrary(async (ctx) => {
    const trees = await addPack(ctx, "Trees", ["Ash", "Elm", "Fir", "Oak"]);
    await addPack(ctx, "Doors");
    await setStatus(ctx, "Ash", "ignored");
    await setStatus(ctx, "Elm", "analyzed");
    await setStatus(ctx, "Fir", "reviewed");
    const others = await everythingBut(ctx, trees);
    assert.deepEqual(await reviewShown(ctx, [trees, trees]), { changed: 1, outdated: [] });
    assert.deepEqual(await everythingBut(ctx, trees), others);
    assert.deepEqual(await statusesOf(ctx, trees), {
      pack: "reviewed",
      assets: ["ignored", "reviewed", "reviewed", "reviewed"],
    });
    const [event, ...more] = await events(ctx);
    assert.deepEqual(
      [event?.type, event?.entity, event?.entity_id, event?.actor, more.length],
      ["pack.reviewed", "pack", trees, "tester", 0],
    );
    const content = await contentOf(ctx);
    assert.deepEqual(await reviewShown(ctx, [trees]), { changed: 0, outdated: [] });
    assert.deepEqual(await contentOf(ctx), content);
  }));

test("AC-R4 a pack that is sent back is offered again and keeps what a person accepted", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Trees", ["Ash", "Elm", "Oak"]);
    await writeFields(withActor(ctx, AGENT), "pack", packId, { description: "Of an agent." });
    await setStatus(ctx, "Ash", "ignored");
    await setStatus(ctx, "Elm", "analyzed");
    await reviewShown(ctx, [packId]);
    assert.deepEqual(await sendPacksBack(ctx, [packId]), { changed: 1 });
    assert.deepEqual(await statusesOf(ctx, packId), {
      pack: "imported",
      assets: ["ignored", "imported", "imported"],
    });
    const sourceOf = async (name: string) =>
      (await originsOf(ctx, await assetNamed(ctx, name))).status;
    assert.deepEqual(
      [await sourceOf("Ash"), await sourceOf("Elm"), await sourceOf("Oak")],
      ["importer", "human", "human"],
      "The person made those new again that were sent back.",
    );
    const { accepted_at } = await ctx.db
      .selectFrom("provenance")
      .select("accepted_at")
      .where("field", "=", "description")
      .executeTakeFirstOrThrow();
    assert.ok(accepted_at, "It was accepted, and that stays.");
    assert.deepEqual(
      (await events(ctx)).map((event) => event.type),
      ["pack.reviewed", "pack.sent_back"],
    );
    assert.deepEqual(await sendPacksBack(ctx, [packId]), { changed: 0 });
    assert.equal((await events(ctx)).length, 2);
  }));

type Said = Readonly<Record<string, unknown>>;

/** An imported pack of two files. `say` applies a sidecar of an agent about the pack and Oak. */
function withImportedPack(
  run: (
    ctx: Context,
    packId: string,
    say: (pack: Said, oak: Said) => Promise<unknown>,
  ) => Promise<void>,
) {
  return withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await writeZip(await lib.inDownloads("pack.zip"), { "elm.dat": "elm", "oak.dat": "oak" });
    await scanAndImport(lib);
    const [archive = assert.fail()] = await archiveRows(ctx);
    const [pack = assert.fail()] = await packRows(ctx);
    const provenance = { source: "agent", actor: "indexer", confidence: 0.6 };
    await run(ctx, pack.id, (said, oak) =>
      applyLate(
        ctx,
        archive.id,
        sidecarJson(said, [{ files: ["oak.dat"], ...oak }], { provenance }),
      ),
    );
  });
}

test("AC-R4 a later sidecar raises an asset that was sent back, and cannot set it aside", () =>
  withImportedPack(async (ctx, packId, say) => {
    const oak = await assetNamed(ctx, "Oak");
    const statusOf = async () => (await getAsset(ctx, oak)).status;
    await editAssetShown(ctx, oak, { isIgnored: true });
    await editAssetShown(ctx, oak, { isIgnored: false });
    await reviewShown(ctx, [packId]);
    await sendPacksBack(ctx, [packId]);
    await say({}, { status: "ignored" });
    assert.equal(await statusOf(), "imported");
    await say({}, { status: "analyzed" });
    assert.equal(await statusOf(), "analyzed");
  }));

test("AC-R10 a later sidecar replaces neither values nor tags that a review accepted", () =>
  withImportedPack(async (ctx, packId, say) => {
    const oak = await assetNamed(ctx, "Oak");
    const good = { description: "Good.", tags: ["forest"] };
    await say(good, { description: "Good.", tags: ["tree"] });
    const show = async () => {
      const [pack, asset] = [await getPack(ctx, packId), await getAsset(ctx, oak)];
      const own = asset.tags.filter((tag) => !tag.isFromPack);
      return [pack, { ...asset, tags: own }].map(({ description, tags }) => ({
        description,
        tags: tags.map((tag) => [tag.name, tag.source]),
      }));
    };
    const described = [
      { description: "Good.", tags: [["forest", "agent"]] },
      { description: "Good.", tags: [["tree", "agent"]] },
    ];
    assert.deepEqual(await show(), described);
    const { outdated } = await reviewShown(ctx, [packId]);
    assert.deepEqual(outdated, []);
    await say({ description: "Bad.", tags: ["desert"] }, { description: "Bad.", tags: ["cactus"] });
    assert.deepEqual(await show(), described);

    // Elm had no tags to accept, so the list is still open for others.
    const elm = await assetNamed(ctx, "Elm");
    assert.equal((await originsOf(ctx, elm)).tags, undefined);
    const content = await contentOf(ctx);
    assert.deepEqual(await reviewShown(ctx, [packId]), { changed: 0, outdated: [] });
    assert.deepEqual(await contentOf(ctx), content);
  }));

/** The name of the main file of the asset that has oak.dat. */
async function mainFileOf({ db }: Context): Promise<string> {
  const { path } = await db
    .selectFrom("files")
    .innerJoin("assets", "assets.id", "files.asset_id")
    .innerJoin("files as main", "main.id", "assets.primary_file_id")
    .select("main.rel_path as path")
    .where("files.rel_path", "=", "oak.dat")
    .executeTakeFirstOrThrow();
  return path;
}

const BOTH = ["oak.dat", "elm.dat"];

for (const [who, choice] of [
  ["a sidecar", { primary_file: "oak.dat" }],
  ["only the rules", {}],
] as const) {
  test(`AC-R10 a later sidecar does not replace a reviewed main file that ${who} chose`, () =>
    withImportedPack(async (ctx, packId, say) => {
      await say({}, { files: BOTH, name: "Tree", ...choice });
      assert.equal(await mainFileOf(ctx), "oak.dat");
      await reviewShown(ctx, [packId]);
      const content = await contentOf(ctx);
      assert.deepEqual(await reviewShown(ctx, [packId]), { changed: 0, outdated: [] });
      assert.deepEqual(await contentOf(ctx), content);

      const tree = await assetNamed(ctx, "Tree");
      const giver = who === "a sidecar" ? "agent" : "importer";
      assert.equal((await originsOf(ctx, tree)).primary_file, giver, "It still says who gave it.");
      await say({}, { files: BOTH, primary_file: "elm.dat" });
      assert.equal(await mainFileOf(ctx), "oak.dat");
      await say({}, { files: ["elm.dat", "oak.dat"] });
      assert.equal(await mainFileOf(ctx), "oak.dat", "Another order is no other main file.");
    }));
}

test("AC-R10 a reviewed main file that leaves its asset is not accepted any more", () =>
  withImportedPack(async (ctx, packId, say) => {
    await say({}, { files: BOTH, primary_file: "elm.dat", name: "Tree" });
    await reviewShown(ctx, [packId]);
    await say({}, { standalone: true, name: "Oak" });
    assert.equal(await mainFileOf(ctx), "oak.dat");
    const accepted = await ctx.db
      .selectFrom("provenance")
      .innerJoin("assets", "assets.id", "provenance.entity_id")
      .innerJoin("files", "files.id", "assets.primary_file_id")
      .select("files.rel_path as path")
      .where("field", "=", "primary_file")
      .where("accepted_at", "is not", null)
      .execute();
    assert.deepEqual(
      accepted.filter(({ path }) => path === "oak.dat"),
      [],
    );
  }));

test("AC-R8 only a sidecar that says something else gives a pack another revision", () =>
  withImportedPack(async (ctx, packId, say) => {
    const license = { name: "MIT", slug: "mit" };
    const pack = {
      name: "Woods",
      description: "Good.",
      vendor: "Some Vendor",
      collection: "Nature",
      source_url: "https://example.com/woods",
      version: "1",
      tags: ["forest", "green"],
      license,
      entitlement: { store: "Some Store", seats: 1 },
    };
    const oak = {
      files: BOTH,
      primary_file: "oak.dat",
      name: "Tree",
      kind: "sprite",
      description: "Good.",
      style: "pixel art",
      tags: ["tree", "leaf"],
      license,
    };
    const revision = async () => (await getPack(ctx, packId)).reviewRevision;
    const assertChanges = async (what: string, otherPack: Said, otherOak: Said) => {
      const before = await revision();
      await say({ ...pack, ...otherPack }, { ...oak, ...otherOak });
      const after = await revision();
      assert.notEqual(after, before, what);
      await say({ ...pack, ...otherPack }, { ...oak, ...otherOak });
      assert.equal(await revision(), after, `${what}, applied again`);
    };
    await assertChanges("everything", {}, {});
    for (const [field, value] of Object.entries({
      name: "Grove",
      description: "Better.",
      vendor: "Other Vendor",
      collection: "Outdoors",
      source_url: "https://example.com/grove",
      version: "2",
      tags: ["forest"],
      entitlement: { store: "Other Store", seats: 1 },
    })) {
      await assertChanges(`the ${field} of the pack`, { [field]: value }, {});
      await assertChanges(`the old ${field} of the pack`, {}, {});
    }
    for (const [field, value] of Object.entries({
      primary_file: "elm.dat",
      name: "Trunk",
      kind: "model",
      description: "Better.",
      style: "flat",
      tags: ["tree", "bark"],
    })) {
      await assertChanges(`the ${field} of the asset`, {}, { [field]: value });
      await assertChanges(`the old ${field} of the asset`, {}, {});
    }
    await assertChanges("the status of the asset", {}, { status: "analyzed" });
  }));

test("AC-R8 a main file that the rules choose anew gives a pack another revision", () =>
  withImportedPack(async (ctx, packId, say) => {
    // The sidecar writes nothing else the second time, because the name is a person's.
    await editPackShown(ctx, packId, { name: "Mine" });
    await say({}, { files: BOTH });
    const shown = await shownPacks(ctx, [packId]);
    await say({}, { files: BOTH.toReversed() });
    assert.equal(await mainFileOf(ctx), "elm.dat");
    assert.deepEqual(await reviewPacks(ctx, shown), { changed: 0, outdated: [packId] });
  }));

test("AC-R8 a review leaves out a pack that changed since it was shown, and names it", () =>
  withLibrary(async (ctx) => {
    const agent = withActor(ctx, AGENT);
    const trees = await addPack(ctx, "Trees", ["Ash", "Elm", "Fir", "Oak"]);
    const doors = await addPack(ctx, "Doors");
    const [ash, elm, fir] = [
      await assetNamed(ctx, "Ash"),
      await assetNamed(ctx, "Elm"),
      await assetNamed(ctx, "Fir"),
    ];
    const tag = (entity: "pack" | "asset", id: string, tags: readonly string[]) =>
      replaceTags(agent, entity, [{ id, tags, source: "agent", confidence: 0.5 }]);
    const merge = async () => {
      const revisionOf = async (id: string) => (await getAsset(ctx, id)).revision;
      await mergeAssets(ctx, {
        assetId: elm,
        revision: await revisionOf(elm),
        others: [{ assetId: fir, revision: await revisionOf(fir) }],
      });
    };
    const changes: readonly (readonly [string, () => Promise<unknown>])[] = [
      ["a value of the pack", () => writeFields(agent, "pack", trees, { description: "New." })],
      ["a value of an asset", () => writeFields(agent, "asset", ash, { style: "pixel art" })],
      ["an accepted value", () => editAssetShown(ctx, ash, { style: "pixel art" })],
      ["a tag of the pack", () => tag("pack", trees, ["forest"])],
      ["a tag of an asset", () => tag("asset", ash, ["tree"])],
      ["no tag any more", () => tag("asset", ash, [])],
      ["a status", () => setStatus(agent, "Ash", "analyzed")],
      ["an edit of a person", () => editAssetShown(ctx, ash, { name: "Grey Ash" })],
      ["fewer assets", merge],
    ];
    for (const [what, change] of changes) {
      const shown = await shownPacks(ctx, [trees]);
      await change();
      const content = await contentOf(ctx);
      assert.deepEqual(await reviewPacks(ctx, shown), { changed: 0, outdated: [trees] }, what);
      assert.deepEqual(await contentOf(ctx), content, what);
    }

    const shown = await shownPacks(ctx, [trees, doors]);
    await writeFields(agent, "asset", ash, { description: "Unseen." });
    assert.deepEqual(await reviewPacks(ctx, shown), { changed: 1, outdated: [trees] });
    assert.equal((await statusesOf(ctx, trees)).pack, "imported");
    assert.equal((await statusesOf(ctx, doors)).pack, "reviewed");
    assert.deepEqual(await reviewShown(ctx, [trees]), { changed: 1, outdated: [] });
  }));

test("AC-R8 what a review does not accept keeps no pack out of it", () =>
  withLibrary(async (ctx) => {
    const trees = await addPack(ctx, "Trees", ["Ash", "Oak"]);
    const doors = await addPack(ctx, "Doors");
    const agent = withActor(ctx, AGENT);
    await replaceTags(agent, "pack", [
      { id: trees, tags: ["forest"], source: "agent", confidence: null },
    ]);
    await editPackShown(ctx, trees, { collection: "Nature", vendor: "Blue Sky" });
    await editPackShown(ctx, doors, { collection: "Houses", vendor: "Red Rock" });
    const shown = await shownPacks(ctx, [trees]);
    await renameTag(ctx, { ...(await getTagNamed(ctx, "forest")), name: "woods" });
    for (const [kind, name] of [
      ["collection", "Houses"],
      ["vendor", "Red Rock"],
    ] as const) {
      const group = async () =>
        getPackGroup(ctx, kind, (await getPack(ctx, trees))[kind]?.id ?? "");
      await renamePackGroup(ctx, kind, { ...(await group()), name: "Something Else" });
      const mergeInto = (await getPack(ctx, doors))[kind]?.id;
      await renamePackGroup(ctx, kind, { ...(await group()), name, mergeInto });
    }
    await propose(ctx, trees, await licenseIdOf(ctx, "mit"));
    await propose(ctx, trees, await licenseIdOf(ctx, "mit"), ["Oak"]);
    await writeFields(agent, "pack", doors, { description: "Of another pack." });
    assert.deepEqual(await reviewPacks(ctx, shown), { changed: 1, outdated: [] });
  }));

test("a review takes a pack out of what the Inbox says is ready for one", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Trees");
    await setStatus(ctx, "Oak", "analyzed");
    await refreshPackStatus(ctx, packId);
    const ready = async () =>
      (await listInbox(ctx)).filter((item) => item.type === "ready-for-review").length;
    assert.equal(await ready(), 1);
    const shown = (await listInbox(ctx)).flatMap((notice) =>
      notice.type === "ready-for-review" ? notice.packs : [],
    );
    assert.deepEqual(
      shown.map(({ id, revision }) => ({ id, revision })),
      await shownPacks(ctx, [packId]),
    );
    assert.deepEqual(await reviewPacks(ctx, shown), { changed: 1, outdated: [] });
    assert.equal(await ready(), 0);
  }));

/** Both requests, as if the page had just been opened. */
const CHANGES = [
  (ctx: Context, ids: readonly string[]) =>
    reviewPacks(
      ctx,
      ids.map((id) => ({ id, revision: "1" })),
    ),
  sendPacksBack,
] as const;

test("a pack that is set aside as a whole is left as it is", () =>
  withLibrary(async (ctx) => {
    const trees = await addPack(ctx, "Trees");
    await writeFields(withActor(ctx, AGENT), "pack", trees, { description: "Of an agent." });
    await editPackShown(ctx, trees, { isIgnored: true });
    const content = await contentOf(ctx);
    assert.deepEqual(await reviewShown(ctx, [trees]), { changed: 0, outdated: [] });
    assert.deepEqual(await sendPacksBack(ctx, [trees]), { changed: 0 });
    assert.deepEqual(await contentOf(ctx), content);
  }));

test("a pack without assets refuses the whole request", () =>
  withLibrary(async (ctx) => {
    const trees = await addPack(ctx, "Trees");
    const empty = await addPack(ctx, "Empty", []);
    await setPackStatus(ctx, empty, "imported");
    for (const change of CHANGES) {
      await assert.rejects(change(ctx, [trees, empty]), {
        name: "EditConflictError",
        message: 'These packs have no assets, so nothing was changed: "Empty".',
      });
    }
    assert.deepEqual(await events(ctx), []);
  }));

test("a pack that is unknown or not imported yet refuses the whole request", () =>
  withLibrary(async (ctx) => {
    const trees = await addPack(ctx, "Trees");
    const staged = await createStagedPack(withActor(ctx, IMPORTER), "Doors", "Doors");
    for (const change of CHANGES) {
      await assert.rejects(change(ctx, [trees, "gone"]), { name: "NotFoundError" });
      await assert.rejects(change(ctx, [trees, staged]), {
        name: "EditConflictError",
        message: 'These packs are not imported yet, so nothing was changed: "Doors".',
      });
      const agent = withActor(ctx, AGENT);
      await assert.rejects(async () => change(agent, [trees]), /Only a human can/);
    }
    assert.deepEqual(await statusesOf(ctx, trees), { pack: "imported", assets: ["imported"] });
    assert.deepEqual(await events(ctx), []);
  }));

test("AC-R9 other work is done between two packs, and not after all of them", () =>
  withLibrary(async (ctx) => {
    const packs: string[] = [];
    for (let n = 0; n < 6; n += 1) packs.push(await addPack(ctx, `Pack ${n}`));
    const began = deferred();
    let finished = false;
    const slow = withQueryHook(ctx, {
      before: (node) => {
        if (writtenTable(node) === "events") began.resolve();
      },
    });
    const shown = await shownPacks(ctx, packs);
    const review = reviewPacks(slow, shown).then((result) => {
      finished = true;
      return result;
    });
    await began.promise;
    await ctx.db.updateTable("packs").set({ updated_by: "Meanwhile." }).execute();
    assert.equal(finished, false, "A change of something else did not wait for all packs.");
    assert.deepEqual(await review, { changed: 6, outdated: [] });
  }));

test("AC-R9 a review that stops halfway says how far it came, and the next one does the rest", () =>
  withLibrary(async (ctx) => {
    const packs: string[] = [];
    for (const name of ["Ash", "Elm", "Oak"]) packs.push(await addPack(ctx, name, [name, "Leaf"]));
    let written = 0;
    const failing = (at: number) =>
      withQueryHook(ctx, {
        before: (node) => {
          if (writtenTable(node) !== "events") return;
          written += 1;
          if (written === at) throw new Error("The disk is gone.");
        },
      });
    const shown = await shownPacks(ctx, packs);
    await assert.rejects(reviewPacks(failing(1), shown), {
      name: "StoppedHalfwayError",
      message:
        "None of the 3 packs were done, because something went wrong in Satchel. Try again to do them.",
    });
    assert.deepEqual(await events(ctx), []);
    written = 0;
    await assert.rejects(reviewPacks(failing(3), shown), {
      name: "StoppedHalfwayError",
      message:
        "Only 2 of 3 packs were done, because something went wrong in Satchel. Try again to do the rest.",
    });
    const all = await Promise.all(packs.map((packId) => statusesOf(ctx, packId)));
    assert.deepEqual(
      all.map(({ pack, assets }) => [pack, ...assets]),
      [
        ["reviewed", "reviewed", "reviewed"],
        ["reviewed", "reviewed", "reviewed"],
        ["imported", "imported", "imported"],
      ],
    );
    // The same request again. The first two have another revision by now, but nothing is left to do.
    assert.deepEqual(await reviewPacks(ctx, shown), { changed: 1, outdated: [] });
    assert.equal((await events(ctx)).length, 3);
  }));
