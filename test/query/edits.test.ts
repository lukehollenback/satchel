import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { editAsset } from "../../src/query/edit-asset.ts";
import { editPack } from "../../src/query/edit-pack.ts";
import { EditConflictError, FieldsRefusedError, NotFoundError } from "../../src/query/errors.ts";
import { recordProvenance, writeFields } from "../../src/query/fields.ts";
import { assignLicense, LicenseConflictError } from "../../src/query/license-admin.ts";
import { editLicense } from "../../src/query/license-edit.ts";
import { getPack } from "../../src/query/pack-details.ts";
import {
  getPackGroup,
  PACK_GROUP_KINDS,
  PACK_GROUP_TABLES,
  renamePackGroup,
} from "../../src/query/pack-groups.ts";
import { createStagedPack, refreshPackStatus } from "../../src/query/packs.ts";
import { setAssetStatus } from "../../src/query/regroup.ts";
import { getTagNamed, removeTag, renameTag } from "../../src/query/tag-edits.ts";
import { replaceTags } from "../../src/query/tags.ts";
import {
  assetNamed,
  contentOf,
  editAssetShown,
  editPackShown,
  namesFound,
  originsOf,
  payloadsOf,
} from "../support/edits.ts";
import { openTestLibrary } from "../support/library.ts";
import { confirmShown, licenseIdOf, PAGES_ALLOWED } from "../support/licenses.ts";
import { addPack as addStagedPack } from "../support/searchable-packs.ts";

/** The file that an asset is shown by. */
async function mainFileOf(ctx: Context, assetId: string): Promise<string> {
  const { files } = await getAsset(ctx, assetId);
  return files.find((file) => file.isPrimary)?.id ?? "";
}

/** A pack whose import is over. */
async function addPack(...given: Parameters<typeof addStagedPack>): Promise<string> {
  const packId = await addStagedPack(...given);
  await refreshPackStatus(given[0], packId);
  return packId;
}

async function withContext(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

const TREES = [
  { name: "Oak", paths: ["oak.png", "oak_dark.png"], tags: ["leaf", "old"] },
  { name: "Pine", paths: ["pine.png"] },
];

test("AC-D6 AC-D8 AC-D11 an edit of an asset writes all of its fields at once", () =>
  withContext(async (ctx) => {
    await addPack(ctx, "Forest", TREES);
    const id = await assetNamed(ctx, "Oak");
    const before = await getAsset(ctx, id);
    const dark = before.files.find((file) => file.path === "oak_dark.png");
    const mit = await licenseIdOf(ctx, "mit");
    await editAssetShown(ctx, id, {
      name: "Great Oak",
      kind: "icon",
      description: "A wide crown.",
      style: "painted",
      tags: ["leaf", "Giant"],
      licenseId: mit,
      primaryFileId: dark?.id ?? "",
    });
    const after = await getAsset(ctx, id);
    assert.deepEqual(
      [after.name, after.kind, after.description, after.style, await mainFileOf(ctx, id)],
      ["Great Oak", "icon", "A wide crown.", "painted", dark?.id],
    );
    assert.deepEqual(
      after.tags.map((tag) => [tag.name, tag.source]),
      [
        ["Giant", "human"],
        ["leaf", "importer"],
      ],
    );
    assert.deepEqual([after.license?.id, after.license?.state], [mit, "proposed"]);
    assert.notEqual(after.editRevision, before.editRevision);

    for (const word of ["great", "crown", "giant"]) {
      assert.deepEqual(await namesFound(ctx, word), ["Great Oak"], word);
    }
    assert.deepEqual(await namesFound(ctx, "old"), []);

    const events = await payloadsOf(ctx, "asset.edited");
    assert.deepEqual(
      events.map((event) => event.fields),
      [["name", "kind", "description", "style", "tags", "licenseId", "primaryFileId"]],
    );
    assert.deepEqual(events[0]?.changes.name, { from: "Oak", to: "Great Oak" });
    assert.deepEqual(await payloadsOf(ctx, "metadata.changed", "license.assigned"), [
      { fields: ["name"], protected: [] },
    ]);
  }));

test("AC-D6 AC-D8 AC-D11 an edit of a pack writes all of its fields at once", () =>
  withContext(async (ctx) => {
    const id = await addPack(ctx, "Forest", TREES, { collection: "Nature", tags: ["green"] });
    const mit = await licenseIdOf(ctx, "mit");
    await editPackShown(ctx, id, {
      name: "Deep Wood",
      vendor: "Example Studio",
      collection: "Outdoors",
      description: "Trees.",
      sourceUrl: "https://example.com/pack",
      version: "2.1",
      tags: ["moss"],
      licenseId: mit,
    });
    const pack = await getPack(ctx, id);
    assert.deepEqual(
      [pack.name, pack.vendor?.name, pack.collection?.name, pack.description, pack.sourceUrl],
      ["Deep Wood", "Example Studio", "Outdoors", "Trees.", "https://example.com/pack"],
    );
    assert.deepEqual([pack.version, pack.tags.map((tag) => tag.name)], ["2.1", ["moss"]]);
    assert.deepEqual([pack.license?.id, pack.license?.state], [mit, "proposed"]);
    for (const word of ["deep", "outdoors", "example studio", "moss"]) {
      assert.deepEqual(await namesFound(ctx, word), ["Oak", "Pine"], word);
    }
    for (const word of ["forest", "nature", "green"]) {
      assert.deepEqual(await namesFound(ctx, word), [], word);
    }
    const [event, ...others] = await payloadsOf(ctx, "pack.edited");
    assert.deepEqual(others, []);
    assert.equal(event?.fields.length, 8);
    assert.deepEqual(event?.changes.collection, { from: "Nature", to: "Outdoors" });
  }));

test("AC-D9 what a person gave or accepted writes nothing when it is saved once more", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", TREES, { collection: "Nature", tags: ["green"] });
    const id = await assetNamed(ctx, "Oak");
    const agent = withActor(ctx, { source: "agent", name: "indexer" });
    await writeFields(agent, "asset", id, { style: "painted", description: "A tree." });
    const untouched = await contentOf(ctx);
    await editAssetShown(ctx, id, {});
    assert.deepEqual(await contentOf(ctx), untouched);

    await editAssetShown(ctx, id, { description: "An oak." });
    const origins = await originsOf(ctx, id);
    assert.deepEqual(
      [origins.description, origins.style, origins.name, origins.tags],
      ["human", "agent", "importer", undefined],
    );

    const { name, kind, description, style } = await getAsset(ctx, id);
    const primaryFileId = await mainFileOf(ctx, id);
    const same = { name, kind, description, style, tags: ["OLD", "Leaf"], licenseId: null };
    const saveAgain = async () => {
      await editAssetShown(ctx, id, { ...same, primaryFileId, isIgnored: false });
      await editPackShown(ctx, packId, { name: "Forest", collection: "nature", tags: ["green"] });
    };
    await saveAgain();
    const accepted = await contentOf(ctx);
    await saveAgain();
    assert.deepEqual(await contentOf(ctx), accepted);
  }));

test("AC-D7 an edit is refused after a change of a shown field, and only then", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", TREES);
    const id = await assetNamed(ctx, "Oak");
    const { editRevision: revision } = await getAsset(ctx, id);
    const shown = await getPack(ctx, packId);

    // None of these is in the form.
    await ctx.db.updateTable("files").set({ missing: 1 }).execute();
    await setAssetStatus(ctx, [id], "reviewed");
    assert.equal((await getAsset(ctx, id)).editRevision, revision);
    assert.equal((await getPack(ctx, packId)).editRevision, shown.editRevision);
    await editAsset(ctx, { assetId: id, revision, fields: { style: "painted" } }, PAGES_ALLOWED);

    const before = await contentOf(ctx);
    const late = { assetId: id, revision, fields: { name: "Lost" } };
    await assert.rejects(editAsset(ctx, late, PAGES_ALLOWED), EditConflictError);
    assert.deepEqual(await contentOf(ctx), before);
    await editPackShown(ctx, packId, { version: "2" });
    const latePack = { packId, revision: shown.editRevision, fields: { name: "Lost" } };
    await assert.rejects(editPack(ctx, latePack, PAGES_ALLOWED), EditConflictError);
    assert.equal((await getPack(ctx, packId)).name, "Forest");
  }));

test("AC-D7 AC-D17 an edit with fields that are not valid names them all and writes none", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", TREES);
    const id = await assetNamed(ctx, "Oak");
    const primaryFileId = await mainFileOf(ctx, await assetNamed(ctx, "Pine"));
    const before = await contentOf(ctx);
    const refused = (fields: readonly string[]) => (error: unknown) => {
      assert.ok(error instanceof FieldsRefusedError);
      assert.deepEqual(Object.keys(error.fields).sort(), fields);
      for (const message of Object.values(error.fields)) assert.match(message, /^[A-Z].*\.$/);
      return true;
    };
    await assert.rejects(
      editAssetShown(ctx, id, {
        name: "Elm",
        licenseId: "gone",
        primaryFileId,
      }),
      refused(["licenseId", "primaryFileId"]),
    );
    await assert.rejects(
      editPackShown(ctx, packId, { name: "Elms", licenseId: "gone", sourceUrl: "ftp://a.example" }),
      refused(["licenseId", "sourceUrl"]),
    );
    const stagedId = await createStagedPack(withActor(ctx, IMPORTER), "Waiting", "waiting");
    const staged = await contentOf(ctx);
    await assert.rejects(editPackShown(ctx, stagedId, { isIgnored: true }), refused(["isIgnored"]));
    const mit = await licenseIdOf(ctx, "mit");
    await assert.rejects(editPackShown(ctx, stagedId, { licenseId: mit }), LicenseConflictError);
    assert.deepEqual(await contentOf(ctx), staged);
    await ctx.db.deleteFrom("provenance").where("entity_id", "=", stagedId).execute();
    await ctx.db.deleteFrom("events").where("entity_id", "=", stagedId).execute();
    await ctx.db.deleteFrom("packs").where("id", "=", stagedId).execute();
    assert.deepEqual(await contentOf(ctx), before);
  }));

test("AC-D11 nobody but a person can edit", () =>
  withContext(async (ctx) => {
    const from = { collection: "Nature", vendor: "Blue Sky" };
    const packId = await addPack(ctx, "Forest", TREES, from);
    const assetId = await assetNamed(ctx, "Oak");
    const tag = await getTagNamed(ctx, "leaf");
    const pack = await getPack(ctx, packId);
    const [collectionId = "", vendorId = ""] = [pack.collection?.id, pack.vendor?.id];
    const licenseId = await licenseIdOf(ctx, "mit");
    const before = await contentOf(ctx);
    for (const actor of [{ source: "agent", name: "indexer" } as const, IMPORTER]) {
      const other = withActor(ctx, actor);
      const revision = "x";
      const name = "Other";
      const edits = [
        editAsset(other, { assetId, revision, fields: { name } }, PAGES_ALLOWED),
        editPack(other, { packId, revision, fields: { name } }, PAGES_ALLOWED),
        editLicense(other, { licenseId, revision, details: { name } }, PAGES_ALLOWED),
        renamePackGroup(other, "collection", { id: collectionId, revision, name }),
        renamePackGroup(other, "vendor", { id: vendorId, revision, name }),
        renameTag(other, { id: tag.id, revision, name }),
        removeTag(other, { id: tag.id, revision, count: 1 }),
      ];
      for (const edit of edits) await assert.rejects(edit, /^Error: Only a human can /);
    }
    assert.deepEqual(await contentOf(ctx), before);
  }));

test("AC-D15 a license of its own is proposed, and back at the pack it has the state there", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", TREES);
    const id = await assetNamed(ctx, "Oak");
    const mit = await licenseIdOf(ctx, "mit");
    const states = async () => {
      const rows = await ctx.db.selectFrom("asset_search").select("license_state").execute();
      const { license } = await getAsset(ctx, id);
      return [license?.state, rows.map((row) => row.license_state).sort()];
    };
    await assignLicense(ctx, [packId], mit, PAGES_ALLOWED);
    await confirmShown(ctx, mit, [packId]);
    assert.deepEqual(await states(), ["confirmed", ["confirmed", "confirmed"]]);
    await editAssetShown(ctx, id, { licenseId: mit });
    assert.deepEqual(await states(), ["proposed", ["confirmed", "proposed"]]);
    await editAssetShown(ctx, id, { licenseId: null });
    assert.deepEqual(await states(), ["confirmed", ["confirmed", "confirmed"]]);

    // Another license on the pack takes its confirmation away, and none leaves nothing known.
    const other = await licenseIdOf(ctx, "cc0-1.0");
    await editPackShown(ctx, packId, { licenseId: other });
    assert.deepEqual(await states(), ["proposed", ["proposed", "proposed"]]);
    await editPackShown(ctx, packId, { licenseId: null });
    assert.deepEqual(await states(), [undefined, ["unknown", "unknown"]]);
  }));

test("AC-D16 a pack comes back with what was set aside with it", () =>
  withContext(async (ctx) => {
    const importer = withActor(ctx, IMPORTER);
    const names = ["Oak", "Pine", "Elm", "Note"];
    const packId = await addPack(
      ctx,
      "Forest",
      names.map((name) => ({ name, status: name === "Note" ? "ignored" : "imported" })),
    );
    await editAssetShown(ctx, await assetNamed(ctx, "Elm"), { isIgnored: true });
    const before = await namesFound(ctx, "forest");
    assert.deepEqual(before, ["Oak", "Pine"]);
    await editPackShown(ctx, packId, { isIgnored: true });
    assert.deepEqual(await namesFound(ctx, "forest"), []);
    assert.equal((await getPack(ctx, packId)).status, "ignored");
    await editPackShown(ctx, packId, { isIgnored: false });
    assert.deepEqual(await namesFound(ctx, "forest"), before);
    assert.equal((await getPack(ctx, packId)).status, "imported");

    // One by one gives the same status, and then those that the import left out stay out.
    for (const name of before) {
      await editAssetShown(ctx, await assetNamed(ctx, name), { isIgnored: true });
    }
    assert.equal((await getPack(ctx, packId)).status, "ignored");
    await editPackShown(ctx, packId, { isIgnored: false });
    assert.deepEqual(await namesFound(ctx, "forest"), ["Elm", "Oak", "Pine"]);

    // Accepting what the import did is not setting it aside.
    const papers = await addPack(importer, "Drafts", [
      { name: "Sketch", status: "ignored" },
      { name: "List" },
      { name: "Plan", status: "ignored" },
    ]);
    await editAssetShown(ctx, await assetNamed(ctx, "Sketch"), { isIgnored: true });
    const list = await assetNamed(ctx, "List");
    await editAssetShown(ctx, list, { isIgnored: true });
    await editPackShown(ctx, papers, { isIgnored: false });
    assert.deepEqual(await namesFound(ctx, "drafts"), ["List"]);
    // With nothing but the work of the import, all of them come back.
    await setAssetStatus(importer, [list], "ignored");
    await refreshPackStatus(ctx, papers);
    await editPackShown(ctx, papers, { isIgnored: false });
    assert.deepEqual(await namesFound(ctx, "drafts"), ["List", "Plan", "Sketch"]);

    const notes = await addPack(importer, "Papers", [{ name: "Read Me", status: "ignored" }]);
    await editPackShown(ctx, notes, { isIgnored: false });
    assert.deepEqual(await namesFound(ctx, "papers"), ["Read Me"]);
  }));

for (const kind of PACK_GROUP_KINDS) {
  test(`AC-D13 a ${kind} is gone with its last pack`, () =>
    withContext(async (ctx) => {
      const one = await addPack(ctx, "Forest", TREES, { [kind]: "Nature" });
      const two = await addPack(ctx, "Desert", [{ name: "Cactus" }], { [kind]: "Nature" });
      const { id = "" } = (await getPack(ctx, one))[kind] ?? {};
      const folders = () => ctx.db.selectFrom("packs").select("root_path").orderBy("id").execute();
      const before = await folders();
      await editPackShown(ctx, one, { [kind]: null });
      assert.equal((await getPackGroup(ctx, kind, id)).packs, 1);
      await editPackShown(ctx, two, { [kind]: "Dry Lands" });
      await assert.rejects(getPackGroup(ctx, kind, id), NotFoundError);
      const names = await ctx.db.selectFrom(PACK_GROUP_TABLES[kind]).select("name").execute();
      assert.deepEqual(names, [{ name: "Dry Lands" }]);
      assert.deepEqual(await folders(), before);
    }));
}

test("AC-D19 a field with its present value is accepted, and nothing else changes", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", TREES, { tags: ["green"] });
    const id = await assetNamed(ctx, "Oak");
    const agent = withActor(ctx, { source: "agent", name: "indexer" });
    await writeFields(agent, "asset", id, { name: "Oak", style: "painted" }, { confidence: 0.7 });
    const { editRevision } = await getAsset(ctx, id);
    const before = await contentOf(ctx);

    await editAssetShown(ctx, id, { name: "Oak", description: null, isIgnored: false });
    const { provenance, ...asset } = await getAsset(ctx, id);
    assert.equal(asset.editRevision, editRevision);
    const records = new Map(provenance.map((record) => [record.field, record]));
    const name = records.get("name");
    assert.deepEqual([name?.source, name?.actor, name?.confidence], ["agent", "indexer", 0.7]);
    assert.notEqual(name?.acceptedAt, null);
    assert.equal(records.get("style")?.acceptedAt, null);
    assert.equal(records.has("description"), false);
    // Only the record and the event are new.
    const others = ({ provenance: _, events: __, packs, ...rest }: typeof before) => ({
      ...rest,
      // A review shows who accepted what, so this counts for it (AC-R8).
      packs: packs.map(({ revision: ___, ...pack }) => pack),
    });
    assert.deepEqual(others(await contentOf(ctx)), others(before));
    assert.deepEqual(await payloadsOf(ctx, "asset.edited"), [
      { fields: [], changes: {}, accepted: ["name", "isIgnored"] },
    ]);

    // Accepting goes together with a change, also for a list of tags and for a pack.
    await editAssetShown(ctx, id, { style: "flat", tags: ["leaf", "old"] });
    await editPackShown(ctx, packId, { name: "Forest", tags: ["green"] });
    const events = await payloadsOf(ctx, "asset.edited", "pack.edited");
    assert.deepEqual(
      events.slice(1).map(({ fields, accepted }) => [fields, accepted]),
      [
        [["style"], ["tags"]],
        [[], ["name", "tags"]],
      ],
    );
    const given = { source: "agent", confidence: null } as const;
    await replaceTags(agent, "asset", [{ id, tags: ["other"], ...given }]);
    await replaceTags(agent, "pack", [{ id: packId, tags: ["other"], ...given }]);
    const written = await writeFields(agent, "asset", id, { name: "Elm" });
    assert.deepEqual(written, { written: [], protected: ["name"] });
    const later = await getAsset(ctx, id);
    assert.deepEqual(
      later.tags.map((tag) => [tag.name, tag.source]),
      [
        ["leaf", "importer"],
        ["old", "importer"],
        ["green", "importer"],
      ],
    );
  }));

test("AC-D20 more than 100 tags can be saved only when none is new", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", TREES);
    const id = await assetNamed(ctx, "Oak");
    // A merge can give an asset more than a person could type.
    const tags = Array.from({ length: 150 }, (_, index) => `tag ${index}`);
    const given = { source: "human", confidence: null } as const;
    await replaceTags(ctx, "asset", [{ id, tags, ...given }]);
    await replaceTags(ctx, "pack", [{ id: packId, tags, ...given }]);
    const fewer = tags.slice(0, 120);
    const refused = { tags: "Can have at most 100 tags." };
    for (const edit of [
      (list: readonly string[]) => editAssetShown(ctx, id, { tags: list }),
      (list: readonly string[]) => editPackShown(ctx, packId, { tags: list }),
    ]) {
      const isRefused = (error: unknown) => {
        assert.ok(error instanceof FieldsRefusedError);
        assert.deepEqual(error.fields, refused);
        return true;
      };
      await assert.rejects(edit([...fewer, "new"]), isRefused);
      await edit(fewer);
      await edit([...tags.slice(0, 99), "new"]);
    }
    assert.equal((await getPack(ctx, packId)).tags.length, 100);
  }));

test("a value that a person accepted keeps its record when another field is edited", () =>
  withContext(async (ctx) => {
    await addPack(ctx, "Forest", TREES);
    const id = await assetNamed(ctx, "Oak");
    const agent = withActor(ctx, { source: "agent", name: "indexer" });
    await writeFields(agent, "asset", id, { style: "painted" });
    await recordProvenance(agent, "asset", [id], ["style"], { confidence: 0.7 });
    await editAssetShown(ctx, id, { name: "Elm" });
    const { provenance } = await getAsset(ctx, id);
    const style = provenance.find((record) => record.field === "style");
    assert.deepEqual([style?.source, style?.confidence], ["agent", 0.7]);
  }));
