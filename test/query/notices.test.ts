import assert from "node:assert/strict";
import { test } from "node:test";

import type { Context } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { recordFilePresence } from "../../src/query/assets.ts";
import { dismissInboxItem, type InboxItem, listInbox, readNotices } from "../../src/query/inbox.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { setPackStatus } from "../../src/query/packs.ts";
import { listPackAssets, searchShelves } from "../../src/query/search.ts";
import { writeZip } from "../support/archives.ts";
import { editAssetShown, editPackShown } from "../support/edits.ts";
import { mergeShown } from "../support/grouping.ts";
import { scanAndImport, withImportLibrary } from "../support/importing.ts";
import { openTestLibrary } from "../support/library.ts";
import { addPack, confirmShown, licenseIdOf, propose } from "../support/licenses.ts";
import { explain, recordStatements } from "../support/query-hook.ts";
import { writeSidecar } from "../support/sidecars.ts";

const ALL = { limit: 50, perShelf: 50 };

/** A library whose clock goes on by a second each time that it is read, so that no two are equal. */
async function withContext(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  let seconds = 0;
  const now = () => {
    seconds += 1;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
  };
  try {
    await run({ ...lib.ctx, now });
  } finally {
    await lib.close();
  }
}

async function only<T extends InboxItem["type"]>(
  ctx: Context,
  type: T,
): Promise<Extract<InboxItem, { type: T }> | null> {
  const found = (await listInbox(ctx)).filter(
    (item): item is Extract<InboxItem, { type: T }> => item.type === type,
  );
  assert.ok(found.length <= 1, `Expected at most one item of the type ${type}.`);
  return found[0] ?? null;
}

async function dismiss(ctx: Context, type: InboxItem["type"]): Promise<void> {
  const { key, fingerprint } = (await only(ctx, type)) ?? assert.fail(type);
  await dismissInboxItem(ctx, key, fingerprint);
  assert.equal(await only(ctx, type), null);
}

/** Says of the files of these assets that a scan did not find them, or found them again. */
async function scanned(
  ctx: Context,
  packId: string,
  names: readonly string[],
  change: "gone" | "returned",
): Promise<void> {
  const files = await ctx.db
    .selectFrom("files")
    .innerJoin("assets", "assets.id", "files.asset_id")
    .select("files.id")
    .where("files.pack_id", "=", packId)
    .where("assets.name", "in", names)
    .execute();
  const ids = files.map((file) => file.id);
  await recordFilePresence(ctx, packId, { gone: [], returned: [], [change]: ids });
}

async function assetIds({ db }: Context, packId: string): Promise<ReadonlyMap<string, string>> {
  const rows = await db
    .selectFrom("assets")
    .select(["id", "name"])
    .where("pack_id", "=", packId)
    .execute();
  return new Map(rows.map((row) => [row.name, row.id]));
}

const typesOf = (items: readonly InboxItem[]) => items.map((item) => item.type);

/** The names of the assets with a corner, on the shelves and on the pages of the packs. */
async function corners(ctx: Context): Promise<readonly string[]> {
  const { items } = await searchShelves(ctx, {}, ALL);
  const marked = items.flatMap(({ assets }) => assets.filter((card) => card.hasNotice));
  for (const { packId, assets } of items) {
    const page = await listPackAssets(ctx, { packId }, ALL);
    assert.deepEqual(page.items, assets);
    for (const card of assets) {
      assert.equal((await getAsset(ctx, card.id)).hasNotice, card.hasNotice, card.name);
    }
  }
  return marked.map((card) => card.name).sort();
}

test("AC-U186 files that are gone are one notice for each pack, about the only asset if there is one", () =>
  withContext(async (ctx) => {
    const forest = await addPack(ctx, "Forest", ["Oak", "Elm", "Readme"]);
    const castle = await addPack(ctx, "Castle", ["Wall"]);
    const readme = ctx.db.updateTable("assets").set({ status: "ignored" });
    await readme.where("name", "=", "Readme").execute();
    assert.equal(await only(ctx, "file-missing"), null);

    await scanned(ctx, forest, ["Readme"], "gone");
    assert.equal(await only(ctx, "file-missing"), null, "Nobody needs an ignored one.");

    await scanned(ctx, forest, ["Oak"], "gone");
    const oak = (await assetIds(ctx, forest)).get("Oak");
    const one = await only(ctx, "file-missing");
    assert.deepEqual(
      [one?.about, one?.subject, one?.files, one?.assets, one?.packId, one?.canDismiss],
      ["asset", { id: oak, name: "Oak", assetKind: "sprite" }, 1, 1, forest, true],
    );
    assert.deepEqual(await corners(ctx), ["Oak"]);

    await scanned(ctx, forest, ["Elm"], "gone");
    const several = await only(ctx, "file-missing");
    assert.deepEqual(
      [several?.about, several?.subject, several?.files, several?.assets],
      ["pack", { id: forest, name: "Forest", assetKind: null }, 2, 2],
    );
    assert.equal(several?.key, one?.key);

    await scanned(ctx, castle, ["Wall"], "gone");
    const all = (await listInbox(ctx)).filter((item) => item.type === "file-missing");
    assert.deepEqual(
      all.map(({ packId }) => packId),
      [castle, forest],
      "They are in the order of the names of the packs.",
    );
    assert.deepEqual(await corners(ctx), ["Elm", "Oak", "Wall"]);
  }));

test("AC-U186 AC-U166 a dismissed file stays dismissed until another one is gone", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm", "Fir", "Readme"]);
    const readme = ctx.db.updateTable("assets").set({ status: "ignored" });
    await readme.where("name", "=", "Readme").execute();
    await scanned(ctx, packId, ["Oak"], "gone");
    const seen = (await only(ctx, "file-missing")) ?? assert.fail();
    await scanned(ctx, packId, ["Elm"], "gone");
    await assert.rejects(dismissInboxItem(ctx, seen.key, seen.fingerprint), /changed/);

    await dismiss(ctx, "file-missing");
    assert.deepEqual(await corners(ctx), [], "A dismissed notice is gone from every page.");
    await scanned(ctx, packId, ["Elm"], "returned");
    assert.equal(await only(ctx, "file-missing"), null, "Less is gone than was dismissed.");
    await scanned(ctx, packId, ["Readme"], "gone");
    assert.equal(await only(ctx, "file-missing"), null, "An ignored asset has no notice.");

    await scanned(ctx, packId, ["Fir"], "gone");
    assert.equal((await only(ctx, "file-missing"))?.files, 2);
    assert.deepEqual(await corners(ctx), ["Fir", "Oak"]);
    await dismiss(ctx, "file-missing");
    await scanned(ctx, packId, ["Oak"], "returned");
    await scanned(ctx, packId, ["Oak"], "gone");
    assert.equal((await only(ctx, "file-missing"))?.files, 2, "It is gone again.");

    await scanned(ctx, packId, ["Oak", "Fir"], "returned");
    assert.equal(await only(ctx, "file-missing"), null);
  }));

test("AC-U187 a dismissed review stays dismissed until another pack is ready", () =>
  withContext(async (ctx) => {
    const [forest, castle, cave] = [
      await addPack(ctx, "Forest"),
      await addPack(ctx, "Castle"),
      await addPack(ctx, "Cave"),
    ];
    await setPackStatus(ctx, forest, "analyzed");
    const one = await only(ctx, "ready-for-review");
    const { reviewRevision } = await getPack(ctx, forest);
    assert.deepEqual(
      [one?.about, one?.subject, one?.packs, one?.canDismiss],
      [
        "pack",
        { id: forest, name: "Forest", assetKind: null },
        [{ id: forest, name: "Forest", revision: reviewRevision }],
        true,
      ],
    );
    await setPackStatus(ctx, castle, "analyzed");
    const two = await only(ctx, "ready-for-review");
    assert.equal(two?.subject, null);
    assert.deepEqual(
      two?.packs.map((pack) => pack.name),
      ["Castle", "Forest"],
    );

    await dismiss(ctx, "ready-for-review");
    await setPackStatus(ctx, castle, "analyzed");
    assert.equal(await only(ctx, "ready-for-review"), null, "It was ready before.");
    await setPackStatus(ctx, castle, "reviewed");
    assert.equal(await only(ctx, "ready-for-review"), null, "Less is left than was dismissed.");
    await setPackStatus(ctx, cave, "analyzed");
    assert.equal((await only(ctx, "ready-for-review"))?.packs.length, 2);
    await dismiss(ctx, "ready-for-review");
    await setPackStatus(ctx, forest, "imported");
    await setPackStatus(ctx, forest, "analyzed");
    assert.equal((await only(ctx, "ready-for-review"))?.packs.length, 2, "It is ready anew.");
  }));

test("AC-U162 AC-U188 a pack has its notices and those of its license, and a license its own", () =>
  withContext(async (ctx) => {
    const [mit, cc0] = [await licenseIdOf(ctx, "mit"), await licenseIdOf(ctx, "cc0-1.0")];
    const forest = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    const castle = await addPack(ctx, "Castle");
    const bare = await addPack(ctx, "Bare");
    for (const packId of [forest, castle]) await propose(ctx, packId, mit);
    await propose(ctx, forest, cc0, ["Elm"], "confirmed");
    await scanned(ctx, forest, ["Elm"], "gone");
    await setPackStatus(ctx, forest, "analyzed");

    const about = async () => {
      const { items } = await searchShelves(ctx, {}, ALL);
      const notices = await readNotices(ctx);
      const packs: Record<string, readonly string[]> = {};
      for (const shelf of items) {
        const own = (await getPack(ctx, shelf.packId)).notices;
        assert.equal(shelf.notices, own.length, shelf.name);
        packs[shelf.name] = typesOf(own);
      }
      return {
        ...packs,
        mit: typesOf(notices.ofLicense(mit)),
        cc0: typesOf(notices.ofLicense(cc0)),
      };
    };
    const ofForest = ["confirm-license", "license-copy", "license-copy"];
    assert.deepEqual(await about(), {
      Bare: ["choose-license"],
      Castle: ["confirm-license", "license-copy"],
      Forest: ["file-missing", "ready-for-review", ...ofForest],
      mit: ["confirm-license", "license-copy"],
      cc0: ["license-copy"],
    });

    // The other pack still has to be confirmed, and that is nothing that this one waits for.
    await confirmShown(ctx, mit, [forest]);
    await dismiss(ctx, "ready-for-review");
    const after = await about();
    assert.deepEqual(after, {
      Bare: ["choose-license"],
      Castle: ["confirm-license", "license-copy"],
      Forest: ["file-missing", "license-copy", "license-copy"],
      mit: ["confirm-license", "license-copy"],
      cc0: ["license-copy"],
    });
    assert.deepEqual(typesOf((await getPack(ctx, bare)).notices), ["choose-license"]);
  }));

test("AC-U189 a notice about many packs lists only its own in the details of a pack or an asset", () =>
  withContext(async (ctx) => {
    const ids: string[] = [];
    for (let n = 0; n < 1400; n += 1) {
      const packId = await addPack(ctx, `A pack with a name of usual length ${n}`);
      await setPackStatus(ctx, packId, "analyzed");
      ids.push(packId);
    }
    const packId = ids[700] ?? "";
    const [assetId] = (await assetIds(ctx, packId)).values();
    const asset = await getAsset(ctx, assetId ?? "");
    assert.ok(JSON.stringify(asset).length < 10_000, `${JSON.stringify(asset).length}`);

    const whole = await listInbox(ctx);
    const { notices } = await getPack(ctx, packId);
    assert.deepEqual(asset.notices, notices);
    assert.deepEqual(typesOf(notices), ["choose-license", "ready-for-review"]);
    for (const [index, item] of whole.entries()) {
      assert.ok(item.type === "choose-license" || item.type === "ready-for-review");
      assert.deepEqual([item.packs.length, item.packCount], [1400, 1400]);
      const packs = item.packs.filter((pack) => pack.id === packId);
      assert.equal(packs.length, 1);
      assert.deepEqual(notices[index], { ...item, packs });
    }

    const review = notices.find((item) => item.type === "ready-for-review") ?? assert.fail();
    await dismissInboxItem(ctx, review.key, review.fingerprint);
    assert.deepEqual(typesOf(await listInbox(ctx)), ["choose-license"]);
  }));

test("AC-U186 files that are gone count anew when their asset stops being ignored", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm", "Ash"]);
    const ids = await assetIds(ctx, packId);
    const idOf = (name: string) => ids.get(name) ?? "";
    const missing = async () => (await only(ctx, "file-missing"))?.files ?? null;
    await editAssetShown(ctx, idOf("Elm"), { isIgnored: true });
    await scanned(ctx, packId, ["Elm"], "gone");
    await scanned(ctx, packId, ["Oak"], "gone");
    await dismiss(ctx, "file-missing");
    await editAssetShown(ctx, idOf("Elm"), { isIgnored: false });
    assert.equal(await missing(), 2, "Taken back alone.");

    await dismiss(ctx, "file-missing");
    await editPackShown(ctx, packId, { isIgnored: true });
    await editPackShown(ctx, packId, { isIgnored: false });
    assert.equal(await missing(), 2, "Taken back with its pack.");

    await editAssetShown(ctx, idOf("Elm"), { isIgnored: true });
    await dismiss(ctx, "file-missing");
    await mergeShown(ctx, idOf("Ash"), [idOf("Elm")]);
    assert.equal(await missing(), 2, "Merged into one that is not ignored.");

    await dismiss(ctx, "file-missing");
    await editAssetShown(ctx, idOf("Oak"), { isIgnored: true });
    assert.equal(await missing(), null, "Less is left than was dismissed.");
  }));

test("AC-U162 an asset has its own notices first, then those of its pack and of its license", () =>
  withContext(async (ctx) => {
    const [mit, cc0] = [await licenseIdOf(ctx, "mit"), await licenseIdOf(ctx, "cc0-1.0")];
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    await propose(ctx, packId, mit);
    await propose(ctx, packId, cc0, ["Elm"]);
    await scanned(ctx, packId, ["Elm"], "gone");
    const ids = await assetIds(ctx, packId);
    const of = async (name: string) =>
      (await getAsset(ctx, ids.get(name) ?? "")).notices.map((item) => [
        item.type,
        item.subject?.name,
      ]);
    assert.deepEqual(await of("Elm"), [
      ["file-missing", "Elm"],
      ["confirm-license", "CC0 1.0"],
      ["license-copy", "CC0 1.0"],
    ]);
    assert.deepEqual(await of("Oak"), [
      ["file-missing", "Elm"],
      ["confirm-license", "MIT License"],
      ["license-copy", "MIT License"],
    ]);
  }));

test("an asset whose own license is confirmed does not say that it is not", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    await propose(ctx, packId, mit, ["Oak"], "confirmed");
    await propose(ctx, packId, mit, ["Elm"]);
    const ids = await assetIds(ctx, packId);
    const of = async (name: string) => typesOf((await getAsset(ctx, ids.get(name) ?? "")).notices);
    assert.deepEqual(await of("Oak"), ["license-copy"]);
    assert.deepEqual(await of("Elm"), ["confirm-license", "license-copy"]);
  }));

test("the page of a pack has the notices of the archives that it came from", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await writeZip(await lib.inDownloads("forest_v1.zip"), { "a.dat": "a" });
    await writeSidecar(lib, "forest_v1.zip", "{ broken");
    await writeZip(await lib.inDownloads("other.zip"), { "c.dat": "c" });
    await scanAndImport(lib);
    await writeZip(await lib.inDownloads("forest_v2.zip"), { "b.dat": "b" });
    await scanAndImport(lib);
    const { items } = await searchShelves(ctx, {}, ALL);
    const typesByPack = new Map<string, readonly string[]>();
    for (const { packId, name } of items) {
      typesByPack.set(name, typesOf((await getPack(ctx, packId)).notices));
    }
    assert.deepEqual(Object.fromEntries(typesByPack), {
      "Forest V 1": ["choose-license", "possible-update", "sidecar"],
      Other: ["choose-license"],
    });
    const update = await only(ctx, "possible-update");
    assert.deepEqual([update?.about, update?.subject?.name], ["pack", "Forest V 1"]);
    const sidecar = await only(ctx, "sidecar");
    assert.deepEqual([sidecar?.about, sidecar?.subject?.name], ["archive", "forest_v1.zip"]);
  }));

test("AC-U188 no notice and no page with notices reads every asset or file", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
    await scanned(ctx, packId, ["Oak", "Elm"], "gone");
    await setPackStatus(ctx, packId, "analyzed");
    const assetId = (await assetIds(ctx, packId)).get("Oak") ?? "";
    const runs = {
      inbox: (hooked: Context) => listInbox(hooked),
      pack: (hooked: Context) => getPack(hooked, packId),
      asset: (hooked: Context) => getAsset(hooked, assetId),
      assets: (hooked: Context) => listPackAssets(hooked, { packId }, ALL),
    };
    for (const [name, run] of Object.entries(runs)) {
      const statements = (await recordStatements(ctx, run)).filter((text) => /select/i.test(text));
      const steps = await explain(ctx, statements);
      assert.ok(
        steps.some((step) => step.includes("files_missing")),
        `${name}: ${steps.join("; ")}`,
      );
      for (const step of steps) {
        // That index holds only the files that are gone.
        if (step.includes("COVERING INDEX files_missing")) continue;
        assert.doesNotMatch(step, /^SCAN (files|gone|assets|asset_search|s)\b/, name);
        // To count the assets of every pack that is ready reads most of a library.
        if (name === "inbox") assert.doesNotMatch(step, /asset_search/, name);
      }
    }
  }));

test("the pages of an unchanged library look at the Inbox only once", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest");
    const assetId = (await assetIds(ctx, packId)).get("Oak") ?? "";
    const statements = await recordStatements(ctx, async (hooked) => {
      await listInbox(hooked);
      await getPack(hooked, packId);
      await getAsset(hooked, assetId);
      await searchShelves(hooked, {}, ALL);
      await listPackAssets(hooked, { packId }, ALL);
    });
    assert.equal(statements.filter((text) => text.includes("inbox_dismissals")).length, 1);
  }));
