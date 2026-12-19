import assert from "node:assert/strict";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { test } from "node:test";

import { auditStamp, type Context, IMPORTER, withActor } from "../../src/context.ts";
import { inTransaction } from "../../src/db/database.ts";
import {
  ignoreHeldArchive,
  importHeldArchive,
  retryFailedArchive,
} from "../../src/query/archives.ts";
import { dismissInboxItem, type InboxItem, listInbox } from "../../src/query/inbox.ts";
import { claimNextJob, enqueueJob, failJob, finishJob } from "../../src/query/jobs.ts";
import { assignLicense, createLicense } from "../../src/query/license-admin.ts";
import { LICENSE_COPY_KEY } from "../../src/query/license-copy-jobs.ts";
import { createStagedPack, setPackStatus } from "../../src/query/packs.ts";
import { revisionOf } from "../../src/query/revision.ts";
import { requestSidecar } from "../../src/query/sidecars.ts";
import { writeZip, type ZipEntries } from "../support/archives.ts";
import { exportAll, foretell, restoreShown } from "../support/backups.ts";
import {
  archiveRows,
  type ImportLibrary,
  packRows,
  runJobs,
  scan,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { openDatabaseFolder, openTestLibrary } from "../support/library.ts";
import {
  addPack,
  confirmShown,
  editShown,
  insertCopy,
  licenseIdOf,
  PAGES_ALLOWED,
  propose,
} from "../support/licenses.ts";
import { recordStatements, withQueryHook } from "../support/query-hook.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

async function withContext(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

type ItemOf<T extends InboxItem["type"]> = Extract<InboxItem, { type: T }>;

async function itemsOf<T extends InboxItem["type"]>(
  ctx: Context,
  type: T,
): Promise<readonly ItemOf<T>[]> {
  return (await listInbox(ctx)).filter((item): item is ItemOf<T> => item.type === type);
}

async function onlyItem<T extends InboxItem["type"]>(ctx: Context, type: T): Promise<ItemOf<T>> {
  const [item, ...others] = await itemsOf(ctx, type);
  assert.ok(item && others.length === 0, `Expected one item of the type ${type}.`);
  return item;
}

async function dismiss(ctx: Context, type: InboxItem["type"]): Promise<void> {
  const { key, fingerprint } = await onlyItem(ctx, type);
  await dismissInboxItem(ctx, key, fingerprint);
}

async function addZip(lib: ImportLibrary, path: string, entries: ZipEntries): Promise<void> {
  await writeZip(await lib.inDownloads(path), entries);
}

async function only(lib: ImportLibrary) {
  const [archive, ...others] = await archiveRows(lib.ctx);
  assert.ok(archive && others.length === 0, "Expected one archive.");
  return archive;
}

async function setVendor({ db }: Context, packId: string, vendor: string): Promise<void> {
  await db.updateTable("packs").set({ vendor }).where("id", "=", packId).execute();
}

/** Stores that a page could not be saved, as the job that reads it does. */
async function failAttempt(
  ctx: Context,
  licenseId: string,
  reason: string,
  state: "failed" | "refused" = "refused",
): Promise<void> {
  await ctx.db.deleteFrom("license_copy_attempts").where("license_id", "=", licenseId).execute();
  await ctx.db
    .insertInto("license_copy_attempts")
    .values({
      id: ctx.newId(),
      license_id: licenseId,
      url: "https://example.com/license",
      state,
      reason,
      tried_at: "2026-01-01T00:00:00.000Z",
      ...auditStamp(ctx),
    })
    .execute();
}

/** A pack with a local license that has an address, proposed for it. */
async function packWithAddress(ctx: Context): Promise<{ licenseId: string; packId: string }> {
  const licenseId = await createLicense(ctx, {
    name: "Example License",
    url: "https://example.com/license",
  });
  const packId = await addPack(ctx, "Forest");
  await propose(ctx, packId, licenseId);
  return { licenseId, packId };
}

test("an empty library has an empty Inbox", () =>
  withContext(async (ctx) => {
    assert.deepEqual(await listInbox(ctx), []);
  }));

test("AC-U6 packs that share an unconfirmed license are one item, until all are confirmed", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packs = [await addPack(ctx, "Forest"), await addPack(ctx, "Castle")];
    const partly = await addPack(ctx, "Mixed", ["Oak", "Elm"]);
    for (const packId of packs) await propose(ctx, packId, mit);
    await propose(ctx, partly, mit, ["Oak"]);

    const item = await onlyItem(ctx, "confirm-license");
    assert.deepEqual([item.packs, item.onlyPack, item.canDismiss], [3, null, false]);
    assert.equal(item.license.name, "MIT License");
    assert.equal(item.license.terms.length, 10);

    await confirmShown(ctx, mit, packs);
    const rest = await onlyItem(ctx, "confirm-license");
    assert.deepEqual([rest.packs, rest.onlyPack], [1, "Mixed"]);
    assert.notEqual(rest.fingerprint, item.fingerprint);

    await confirmShown(ctx, mit, [partly]);
    assert.deepEqual(await itemsOf(ctx, "confirm-license"), []);
  }));

test("a license to confirm leaves when its pack gets another one, which then has to be", () =>
  withContext(async (ctx) => {
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
    await assignLicense(ctx, [packId], await licenseIdOf(ctx, "cc0-1.0"), PAGES_ALLOWED);
    assert.equal((await onlyItem(ctx, "confirm-license")).license.slug, "cc0-1.0");
  }));

test("packs without a license are one item for each vendor, until each has one", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const [two, ten, alone, other] = [
      await addPack(ctx, "Icons 2"),
      await addPack(ctx, "Icons 10"),
      await addPack(ctx, "Alone"),
      await addPack(ctx, "Other"),
    ];
    for (const packId of [two, ten]) await setVendor(ctx, packId, "Example Studio");
    await setVendor(ctx, other, "Another Studio");

    const items = await itemsOf(ctx, "choose-license");
    assert.deepEqual(
      items.map(({ vendor, packs }) => [vendor, packs]),
      [
        ["Another Studio", [{ id: other, name: "Other" }]],
        [
          "Example Studio",
          [
            { id: two, name: "Icons 2" },
            { id: ten, name: "Icons 10" },
          ],
        ],
        [null, [{ id: alone, name: "Alone" }]],
      ],
    );
    assert.equal(new Set(items.map((item) => item.key)).size, 3);
    assert.ok(items.every((item) => !item.canDismiss));

    await assignLicense(ctx, [two, alone, other], mit, PAGES_ALLOWED);
    assert.deepEqual((await onlyItem(ctx, "choose-license")).packs, [
      { id: ten, name: "Icons 10" },
    ]);
    await assignLicense(ctx, [ten], mit, PAGES_ALLOWED);
    assert.deepEqual(await itemsOf(ctx, "choose-license"), []);
  }));

test("a pack asks for a license while one of its assets has none", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Mixed", ["Oak", "Elm", "Readme"]);
    const readme = ctx.db.updateTable("assets").set({ status: "ignored" });
    await readme.where("name", "=", "Readme").execute();
    await propose(ctx, packId, mit, ["Oak"]);
    assert.equal((await onlyItem(ctx, "choose-license")).packs.length, 1);
    await propose(ctx, packId, mit, ["Elm"]);
    assert.deepEqual(await itemsOf(ctx, "choose-license"), []);
  }));

test("AC-U11 a pack that is not imported yet, or that was ignored, asks for no license", () =>
  withContext(async (ctx) => {
    await createStagedPack(withActor(ctx, IMPORTER), "Waiting", "waiting");
    const ignored = await addPack(ctx, "Ignored");
    await setPackStatus(ctx, ignored, "ignored");
    assert.deepEqual(await itemsOf(ctx, "choose-license"), []);
  }));

test("AC-U11 an ignored pack asks for no confirmation and no copy, and is not counted", () =>
  withContext(async (ctx) => {
    const { licenseId, packId } = await packWithAddress(ctx);
    const other = await addPack(ctx, "Castle");
    await propose(ctx, other, licenseId);
    await setPackStatus(ctx, packId, "ignored");
    const item = await onlyItem(ctx, "confirm-license");
    assert.deepEqual([item.packs, item.onlyPack], [1, "Castle"]);
    assert.equal(item.license.packs.proposed, 2, "The license itself counts both.");
    assert.equal((await itemsOf(ctx, "license-copy")).length, 1, "The other pack has it.");

    await setPackStatus(ctx, other, "ignored");
    assert.deepEqual(await listInbox(ctx), []);
  }));

test("a license copy is asked for with its address and reason, until there is one", () =>
  withContext(async (ctx) => {
    const { licenseId } = await packWithAddress(ctx);
    const untried = await onlyItem(ctx, "license-copy");
    assert.deepEqual(
      [untried.licenseId, untried.name, untried.url, untried.reason, untried.canDismiss],
      [licenseId, "Example License", "https://example.com/license", null, true],
    );
    const reason = "The page answered <b>403</b>.";
    await failAttempt(ctx, licenseId, reason);
    assert.equal((await onlyItem(ctx, "license-copy")).reason, reason, "It is not changed.");
    await insertCopy(ctx, licenseId, { text: "You may.", takenAt: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual(await itemsOf(ctx, "license-copy"), []);
  }));

test("a license copy is asked for only when a pack has the license and it has an address", () =>
  withContext(async (ctx) => {
    assert.deepEqual(await itemsOf(ctx, "license-copy"), [], "The seeded ones have addresses.");
    const licenseId = await createLicense(ctx, { name: "No Address" });
    await propose(ctx, await addPack(ctx, "Forest"), licenseId);
    assert.deepEqual(await itemsOf(ctx, "license-copy"), []);

    // One asset is enough, because the text matters for it too.
    const mixed = await addPack(ctx, "Mixed", ["Oak", "Elm"]);
    await propose(ctx, mixed, await licenseIdOf(ctx, "mit"), ["Oak"], "confirmed");
    assert.equal((await onlyItem(ctx, "license-copy")).name, "MIT License");
  }));

test("AC-U10 a license whose page is still to be read is not in the Inbox", () =>
  withContext(async (ctx) => {
    const { licenseId } = await packWithAddress(ctx);
    const enqueue = () =>
      enqueueJob(ctx, "any-type", { licenseId }, `${LICENSE_COPY_KEY}${licenseId}`);
    await enqueue();
    assert.deepEqual(await itemsOf(ctx, "license-copy"), [], "It waits.");
    const job = await claimNextJob(ctx);
    assert.ok(job);
    assert.deepEqual(await itemsOf(ctx, "license-copy"), [], "It runs.");
    await finishJob(ctx, job.id);
    await failAttempt(ctx, licenseId, "The page answered 404.");
    assert.equal((await onlyItem(ctx, "license-copy")).reason, "The page answered 404.");

    await ctx.db.deleteFrom("license_copy_attempts").execute();
    await failJob(ctx, await enqueue(), "It was interrupted.");
    assert.equal((await onlyItem(ctx, "license-copy")).reason, null, "Nothing will read it now.");
  }));

test("AC-U15 a dismissed license copy comes back only for another address or another kind of failure", () =>
  withContext(async (ctx) => {
    const { licenseId } = await packWithAddress(ctx);
    await failAttempt(ctx, licenseId, "The page answered 503.", "failed");
    await dismiss(ctx, "license-copy");
    await failAttempt(ctx, licenseId, "The page took too long.", "failed");
    assert.deepEqual(await itemsOf(ctx, "license-copy"), [], "It failed as before.");

    await failAttempt(ctx, licenseId, "The page answered 403.", "refused");
    await dismiss(ctx, "license-copy");
    await ctx.db
      .updateTable("licenses")
      .set({ url: "https://example.com/other" })
      .where("id", "=", licenseId)
      .execute();
    assert.equal((await onlyItem(ctx, "license-copy")).url, "https://example.com/other");
  }));

test("AC-U15 a dismissed license copy stays dismissed when new terms make a local copy", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, await addPack(ctx, "Forest"), mit);
    await failAttempt(ctx, mit, "The page answered 403.", "refused");
    await dismiss(ctx, "license-copy");
    const count = (await listInbox(ctx)).length;
    const local = await editShown(ctx, mit, { ai_training: { value: "no" } });
    assert.notEqual(local, mit);
    assert.deepEqual(await itemsOf(ctx, "license-copy"), []);
    assert.equal((await listInbox(ctx)).length, count);

    // It is a dismissal of what was seen, so another kind of failure ends it here as well.
    await failAttempt(ctx, local, "The page took too long.", "failed");
    assert.equal((await onlyItem(ctx, "license-copy")).licenseId, local);
  }));

test("AC-U12 a held archive shows how much is the same, until it is imported or ignored", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "forest_v1.zip", { "a.dat": "a", "b.dat": "b" });
    await scanAndImport(lib);
    await addZip(lib, "forest_v2.zip", { "a.dat": "a", "b.dat": "other", "c.dat": "c" });
    await scanAndImport(lib);
    const item = await onlyItem(lib.ctx, "possible-update");
    assert.deepEqual(
      [item.path, item.packName, item.sameFiles, item.files, item.canDismiss],
      ["forest_v2.zip", "Forest V 1", 1, 3, false],
    );
    await lib.ctx.db
      .updateTable("archives")
      .set({ held_files: null, held_same_files: null })
      .execute();
    const older = await onlyItem(lib.ctx, "possible-update");
    assert.deepEqual([older.sameFiles, older.files], [null, null]);

    await ignoreHeldArchive(lib.ctx, item.archiveId);
    assert.deepEqual(await itemsOf(lib.ctx, "possible-update"), []);
  }));

test("a failed import shows its reason and the folders that were left alone, until it succeeds", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    await runJobs({ ...lib, config: { ...lib.config, extractMaxFiles: 0 } });
    const { id, error, pack_id } = await only(lib);
    // The pack's own folder, when it could not be removed, is not one that was given up.
    const kept = ["unsorted/pack", "unsorted/pack-2", "unsorted/pack", "unsorted/own"];
    await lib.ctx.db
      .updateTable("archives")
      .set({ kept_folders: JSON.stringify(kept) })
      .execute();
    await lib.ctx.db
      .updateTable("packs")
      .set({ root_path: "unsorted/own" })
      .where("id", "=", pack_id)
      .execute();
    const item = await onlyItem(lib.ctx, "failed-import");
    assert.deepEqual(
      [item.archiveId, item.path, item.reason, item.canDismiss],
      [id, "pack.zip", error, true],
    );
    assert.match(item.reason, /EXTRACT_MAX_FILES/);
    assert.deepEqual(item.keptFolders, ["unsorted/pack", "unsorted/pack-2"]);

    await retryFailedArchive(lib.ctx, id);
    assert.deepEqual(await itemsOf(lib.ctx, "failed-import"), [], "It is tried again.");
    await runJobs(lib);
    assert.deepEqual(await itemsOf(lib.ctx, "failed-import"), []);
  }));

test("AC-U8 a dismissed failure comes back each time the archive fails again", () =>
  withImportLibrary(async (lib) => {
    const importBadly = async () => {
      await scan(lib);
      await runJobs({ ...lib, config: { ...lib.config, extractMaxFiles: 0 } });
    };
    const first = { "a.dat": "a" };
    await addZip(lib, "pack.zip", first);
    await importBadly();
    const { key } = await onlyItem(lib.ctx, "failed-import");
    const { sha256 } = await only(lib);
    await dismiss(lib.ctx, "failed-import");
    await importBadly();
    assert.deepEqual(await itemsOf(lib.ctx, "failed-import"), [], "The scan found nothing new.");

    await addZip(lib, "pack.zip", { "a.dat": "a", "b.dat": "b" });
    await importBadly();
    assert.equal((await onlyItem(lib.ctx, "failed-import")).key, key);
    await addZip(lib, "pack.zip", first);
    await importBadly();
    assert.equal((await only(lib)).sha256, sha256, "It is what was dismissed.");
    await onlyItem(lib.ctx, "failed-import");

    await dismiss(lib.ctx, "failed-import");
    await retryFailedArchive(lib.ctx, (await only(lib)).id);
    await importBadly();
    assert.equal((await onlyItem(lib.ctx, "failed-import")).key, key, "The person just asked.");
  }));

test("a dismissed failure stays away when its archive only moved", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", {});
    await scanAndImport(lib);
    await dismiss(lib.ctx, "failed-import");
    await mkdir(await lib.inDownloads("more"), { recursive: true });
    await rename(await lib.inDownloads("pack.zip"), await lib.inDownloads("more/pack.zip"));
    await scanAndImport(lib);
    const { path, state } = await only(lib);
    assert.deepEqual([path, state], ["more/pack.zip", "failed"]);
    assert.deepEqual(await itemsOf(lib.ctx, "failed-import"), []);
  }));

/** A library with one imported pack of `oak.dat`, whose sidecar was applied. */
function withSidecar(
  sidecar: Record<string, unknown>,
  run: (lib: ImportLibrary) => Promise<void>,
): Promise<void> {
  return withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "oak.dat": "oak" });
    await writeSidecar(lib, "pack.zip", sidecar);
    await scanAndImport(lib);
    await run(lib);
  });
}

test("AC-U13 a changed sidecar is listed until it is applied, and a dismissed one until it changes", () =>
  withSidecar(sidecarJson({ name: "One" }), async (lib) => {
    const change = async (name: string) => {
      await writeSidecar(lib, "pack.zip", sidecarJson({ name }));
      await scan(lib);
    };
    assert.deepEqual(await itemsOf(lib.ctx, "sidecar"), []);
    await change("Two");
    const item = await onlyItem(lib.ctx, "sidecar");
    assert.deepEqual([item.path, item.problem, item.canDismiss], ["pack.zip", "changed", true]);
    await dismiss(lib.ctx, "sidecar");
    await scan(lib);
    assert.deepEqual(await itemsOf(lib.ctx, "sidecar"), [], "It did not change.");

    await change("Three");
    assert.equal((await onlyItem(lib.ctx, "sidecar")).key, item.key);
    await change("Two");
    assert.equal((await onlyItem(lib.ctx, "sidecar")).key, item.key, "It is what was dismissed.");
    await requestSidecar(lib.ctx, item.archiveId);
    await runJobs(lib);
    assert.deepEqual(await itemsOf(lib.ctx, "sidecar"), []);
  }));

test("AC-U13 a dismissed sidecar that cannot be used comes back with the same content", () =>
  withSidecar({ format: "other" }, async (lib) => {
    const { detail } = await onlyItem(lib.ctx, "sidecar");
    await dismiss(lib.ctx, "sidecar");
    await scanAndImport(lib);
    assert.deepEqual(await itemsOf(lib.ctx, "sidecar"), [], "It did not change.");
    await writeSidecar(lib, "pack.zip", "{ broken");
    await scanAndImport(lib);
    await writeSidecar(lib, "pack.zip", { format: "other" });
    await scanAndImport(lib);
    assert.equal((await onlyItem(lib.ctx, "sidecar")).detail, detail);
  }));

test("AC-U13 AC-S9 an export brings no dismissed mismatch back, and the same sidecar applied again does", () => {
  const sidecar = sidecarJson({}, [{ name: "Gone", files: ["gone.dat"] }]);
  return withSidecar(sidecar, async (lib) => {
    const { archiveId, problem } = await onlyItem(lib.ctx, "sidecar");
    assert.equal(problem, "unmatched");
    await dismiss(lib.ctx, "sidecar");
    assert.equal(
      (await exportAll(lib)).leftOut.length,
      1,
      "Only a restore takes it over (AC-S32).",
    );
    const [pack] = await packRows(lib.ctx);
    await restoreShown(lib, await foretell(lib, pack?.id ?? ""));
    assert.equal((await exportAll(lib)).written, 1);
    // The Inbox is read again only after a change of the library, such as the next import.
    await addZip(lib, "other.zip", { "elm.dat": "elm" });
    await scanAndImport(lib);
    assert.deepEqual(await itemsOf(lib.ctx, "sidecar"), [], "Satchel itself wrote it.");

    await writeSidecar(lib, "pack.zip", sidecar);
    await scan(lib);
    await requestSidecar(lib.ctx, archiveId);
    await runJobs(lib);
    assert.equal((await onlyItem(lib.ctx, "sidecar")).problem, "unmatched");
  });
});

test("AC-U8 AC-U13 other words for the same reason bring nothing back", () =>
  withSidecar({ format: "other" }, async (lib) => {
    await writeFile(await lib.inDownloads("broken.zip"), "no archive");
    await scanAndImport(lib);
    const types = ["sidecar", "failed-import"] as const;
    for (const type of types) await dismiss(lib.ctx, type);
    const { db } = lib.ctx;
    const refused = db.updateTable("archives").set({ sidecar_error: "Said in another way." });
    await refused.where("sidecar_error", "is not", null).execute();
    const failed = db.updateTable("archives").set({ error: "Said in another way." });
    await failed.where("state", "=", "failed").execute();
    for (const type of types) assert.deepEqual(await itemsOf(lib.ctx, type), [], type);
  }));

test("AC-U13 a dismissed sidecar comes back when an import refuses it again", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "forest_v1.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    await addZip(lib, "forest_v2.zip", { "b.dat": "b" });
    await writeSidecar(lib, "forest_v2.zip", "{ broken");
    await scanAndImport(lib);
    const { key, archiveId } = await onlyItem(lib.ctx, "sidecar");
    await dismiss(lib.ctx, "sidecar");
    await importHeldArchive(lib.ctx, archiveId);
    await runJobs(lib);
    assert.equal((await onlyItem(lib.ctx, "sidecar")).key, key);
  }));

test("AC-U11 the sidecar of an ignored pack stays in the Inbox", () =>
  withSidecar({ format: "other" }, async (lib) => {
    const { pack_id } = await only(lib);
    await setPackStatus(lib.ctx, pack_id ?? "", "ignored");
    assert.equal((await onlyItem(lib.ctx, "sidecar")).problem, "invalid");
    assert.deepEqual(await itemsOf(lib.ctx, "choose-license"), []);
  }));

test("a sidecar that cannot be used is listed with its error, until it is corrected", () =>
  withSidecar({ format: "other" }, async (lib) => {
    const item = await onlyItem(lib.ctx, "sidecar");
    assert.equal(item.problem, "invalid");
    assert.equal(item.detail, (await only(lib)).sidecar_error);
    await dismiss(lib.ctx, "sidecar");
    await writeSidecar(lib, "pack.zip", "{ broken");
    await scanAndImport(lib);
    assert.match((await onlyItem(lib.ctx, "sidecar")).detail, /not valid JSON/);
    await writeSidecar(lib, "pack.zip", sidecarJson());
    await scanAndImport(lib);
    assert.deepEqual(await itemsOf(lib.ctx, "sidecar"), []);
  }));

test("paths of a sidecar that match nothing are listed, at most three of them by name", () => {
  const paths = ["1.png", "2.png", "<i>3</i>.png", "4.png", "5.png"];
  const entries = paths.map((path) => ({ name: path, files: [path] }));
  return withSidecar(sidecarJson({}, entries), async (lib) => {
    const item = await onlyItem(lib.ctx, "sidecar");
    assert.equal(item.problem, "unmatched");
    assert.equal(item.paths, 5);
    assert.equal(
      item.detail,
      'No file in the pack has these paths: "1.png", "2.png", "<i>3</i>.png" and 2 more.',
    );
    const { sidecar_noted_at } = await only(lib);
    assert.equal(
      item.fingerprint,
      revisionOf([
        "unmatched",
        null,
        [
          [5, paths.slice(0, 3)],
          [0, []],
        ],
        sidecar_noted_at,
      ]),
      "AC-U13 It is made of what is so, and not of the words for it.",
    );
    await writeSidecar(lib, "pack.zip", sidecarJson());
    await scan(lib);
    assert.equal((await onlyItem(lib.ctx, "sidecar")).problem, "changed", "One item is enough.");
    await requestSidecar(lib.ctx, item.archiveId);
    await runJobs(lib);
    assert.deepEqual(await itemsOf(lib.ctx, "sidecar"), []);
  });
});

test("a path of a sidecar that could mean several files is listed too", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a/oak.dat": "1", "b/oak.dat": "2" });
    const entry = { name: "Oak", files: ["oak.dat"] };
    await writeSidecar(lib, "pack.zip", sidecarJson({}, [entry]));
    await scanAndImport(lib);
    const { problem, detail } = await onlyItem(lib.ctx, "sidecar");
    assert.deepEqual(
      [problem, detail],
      ["unmatched", 'These paths could mean several files: "oak.dat".'],
    );
  }));

test("the sidecar of an ignored archive, or of one that is still to be imported, is not listed", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "forest_v1.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    await addZip(lib, "forest_v2.zip", { "b.dat": "b" });
    await writeSidecar(lib, "forest_v2.zip", "{ broken");
    await scanAndImport(lib);
    const { archiveId } = await onlyItem(lib.ctx, "sidecar");
    for (const state of ["queued", "failed", "ignored"]) {
      await lib.ctx.db
        .updateTable("archives")
        .set({ state, error: state === "failed" ? "Why." : null })
        .where("id", "=", archiveId)
        .execute();
      assert.deepEqual(await itemsOf(lib.ctx, "sidecar"), [], state);
    }
  }));

test("packs ready for review are one item at the end, until they are reviewed", () =>
  withContext(async (ctx) => {
    const packs = [await addPack(ctx, "Forest"), await addPack(ctx, "Castle")];
    for (const packId of packs) await setPackStatus(ctx, packId, "analyzed");
    const item = await onlyItem(ctx, "ready-for-review");
    assert.deepEqual(
      [item.packs.map(({ name }) => name), item.canDismiss],
      [["Castle", "Forest"], true],
    );
    assert.equal((await listInbox(ctx)).at(-1)?.type, "ready-for-review");
    for (const packId of packs) await setPackStatus(ctx, packId, "reviewed");
    assert.deepEqual(await itemsOf(ctx, "ready-for-review"), []);
  }));

test("the Inbox is in the order of the spec, and what was dismissed leaves it", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await addZip(lib, "forest_v1.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    await addZip(lib, "forest_v2.zip", { "b.dat": "b" });
    await writeSidecar(lib, "forest_v2.zip", "{ broken");
    await addZip(lib, "empty.zip", {});
    await scanAndImport(lib);
    const { packId } = await packWithAddress(ctx);
    await setPackStatus(ctx, packId, "analyzed");

    const items = await listInbox(ctx);
    assert.deepEqual(
      items.map((item) => item.type),
      [
        "confirm-license",
        "choose-license",
        "license-copy",
        "possible-update",
        "failed-import",
        "sidecar",
        "ready-for-review",
      ],
      "They are in the order of the spec.",
    );
    for (const type of ["license-copy", "failed-import", "sidecar", "ready-for-review"] as const) {
      await dismiss(ctx, type);
    }
    assert.equal((await listInbox(ctx)).length, 3);
  }));

test("AC-U9 only a person can dismiss an item", () =>
  withContext(async (ctx) => {
    await packWithAddress(ctx);
    const { key, fingerprint } = await onlyItem(ctx, "license-copy");
    for (const source of ["agent", "importer"] as const) {
      const other = withActor(ctx, { source, name: "someone" });
      await assert.rejects(dismissInboxItem(other, key, fingerprint), /Only a human can dismiss/);
    }
    assert.deepEqual(await ctx.db.selectFrom("inbox_dismissals").selectAll().execute(), []);
  }));

test("AC-U9 dismissing what changed, was settled or has to be settled is refused", () =>
  withContext(async (ctx) => {
    const { licenseId } = await packWithAddress(ctx);
    const seen = await onlyItem(ctx, "license-copy");
    const refuse = (item: Pick<InboxItem, "key" | "fingerprint">, message: RegExp) =>
      assert.rejects(dismissInboxItem(ctx, item.key, item.fingerprint), {
        name: "InboxConflictError",
        message,
      });
    await failAttempt(ctx, licenseId, "The page answered 403.");
    await refuse(seen, /changed since the page was opened/);
    await refuse(await onlyItem(ctx, "confirm-license"), /cannot be dismissed/);
    await insertCopy(ctx, licenseId, { text: "You may.", takenAt: "2026-01-01T00:00:00.000Z" });
    await refuse(seen, /no longer in the Inbox/);
    assert.deepEqual(await ctx.db.selectFrom("inbox_dismissals").selectAll().execute(), []);
  }));

test("a dismissal is recorded once, with one event, however often it is sent", () =>
  withContext(async (ctx) => {
    const { licenseId } = await packWithAddress(ctx);
    const { key, fingerprint } = await onlyItem(ctx, "license-copy");
    await dismissInboxItem(ctx, key, fingerprint);
    await dismissInboxItem(ctx, key, fingerprint);
    await failAttempt(ctx, licenseId, "The page answered 403.");
    const changed = await onlyItem(ctx, "license-copy");
    await dismissInboxItem(ctx, changed.key, changed.fingerprint);

    const rows = await ctx.db.selectFrom("inbox_dismissals").selectAll().execute();
    assert.deepEqual(
      rows.map((row) => [row.item_key, row.fingerprint, row.updated_by]),
      [[key, changed.fingerprint, "human:tester"]],
    );
    const events = await ctx.db
      .selectFrom("events")
      .select(["entity_id", "actor"])
      .where("type", "=", "inbox.dismissed")
      .execute();
    assert.deepEqual(
      events,
      [key, key].map((entity_id) => ({ entity_id, actor: "tester" })),
    );
  }));

test("the Inbox reads no license texts, and nothing again while the library stays the same", async (t) => {
  const folder = await openDatabaseFolder(t);
  const [ctx, other] = [await folder.open(), await folder.open()];
  const { licenseId } = await packWithAddress(ctx);
  // The same connection each time, or nothing could be remembered.
  let statements = await recordStatements(ctx, async (hooked) => {
    await listInbox(hooked);
    assert.equal((await listInbox(hooked)).length, 2);
  });
  const reads = (table: string) => statements.filter((text) => text.includes(table)).length;
  assert.equal(reads("inbox_dismissals"), 1);
  assert.ok(!statements.some((text) => /\btext\b/i.test(text)));

  // Another connection changes the library, as a command beside the server would.
  statements = await recordStatements(ctx, async (hooked) => {
    await listInbox(hooked);
    await insertCopy(other, licenseId, { text: "You may.", takenAt: "2026-01-01T00:00:00.000Z" });
    assert.equal((await listInbox(hooked)).length, 1);
  });
  assert.equal(reads("inbox_dismissals"), 2);
});

test("AC-U14 a change that commits between two statements hides no work", async (t) => {
  const folder = await openDatabaseFolder(t);
  const [ctx, other] = [await folder.open(), await folder.open()];
  const licenseId = await createLicense(ctx, { name: "Example License" });
  let step = 0;
  for (let wasChanged = true; wasChanged; ) {
    step += 1;
    wasChanged = false;
    // One commit each, because every commit waits for the disk.
    const packId = await inTransaction(ctx, (tx) => addPack(tx, `Pack ${step}`));
    let statements = 0;
    // The pack needs a license before the change and a confirmation after it: always one thing.
    // The other connection would have to wait if the read held the write lock.
    const hooked = withQueryHook(ctx, {
      after: async () => {
        statements += 1;
        if (statements !== step) return;
        wasChanged = true;
        await inTransaction(other, (tx) => propose(tx, packId, licenseId));
      },
    });
    assert.equal((await listInbox(hooked)).length, 1, `A change after statement ${step}.`);
    await inTransaction(ctx, (tx) => propose(tx, packId, licenseId, "pack", "confirmed"));
  }
  assert.ok(step > 5, "Each statement had its turn.");
});
