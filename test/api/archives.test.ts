import assert from "node:assert/strict";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { activitySchema, archivesSchema, settingsSchema } from "../../src/api/contract.ts";
import { PageFailedError } from "../../src/licenses/read-page.ts";
import { dismissInboxItem, listInbox } from "../../src/query/inbox.ts";
import { requestLicenseCopy, savePersonCopy } from "../../src/query/license-admin.ts";
import { recordPreviewFailure } from "../../src/query/previews.ts";
import { assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { runJobs, scan, scanAndImport } from "../support/importing.ts";
import { fakeReader } from "../support/license-copies.ts";
import { licenseIdOf, propose } from "../support/licenses.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

const inFolder = (api: TestApi) => ({
  inDownloads: async (path: string) => join(api.config.downloadsDir, path),
});

/** A library with an archive that was imported, one that is held and one that failed. */
async function openWithArchives(t: TestContext) {
  const api = await openTestApi(t);
  const { downloadsDir } = api.config;
  for (const folder of ["one", "two"]) await mkdir(join(downloadsDir, folder));
  await writeZip(join(downloadsDir, "one/pack.zip"), { "a.png": "broken" });
  await scanAndImport(api);
  await writeZip(join(downloadsDir, "two/pack.zip"), { "b.dat": "b" });
  await writeFile(join(downloadsDir, "broken.zip"), "not a zip");
  await scanAndImport(api);
  const list = async () => (await api.read("/archives", archivesSchema)).items;
  const idOf = async (path: string) =>
    (await list()).find((row) => row.path === path)?.id ?? assert.fail(path);
  return { api, list, idOf };
}

test("AC-A22 archives are decided about over the API, and the runner hears of it", async (t) => {
  const { api, list, idOf } = await openWithArchives(t);
  const states = async () =>
    Object.fromEntries((await list()).map(({ path, state }) => [path, state]));
  assert.deepEqual(await states(), {
    "one/pack.zip": "imported",
    "two/pack.zip": "held",
    "broken.zip": "failed",
  });
  const held = (await list()).find((row) => row.state === "held");
  assert.equal(held?.possibleUpdateOf?.name, "Pack");
  const failed = (await list()).find((row) => row.state === "failed");
  assert.match(failed?.error ?? "", /./);

  const [imported, two, broken] = [
    await idOf("one/pack.zip"),
    await idOf("two/pack.zip"),
    await idOf("broken.zip"),
  ];
  for (const [id, decisions] of [
    [imported, ["import", "ignore", "retry"]],
    [two, ["retry", "apply-sidecar"]],
    [broken, ["import", "ignore", "apply-sidecar"]],
  ] as const) {
    for (const decision of decisions) {
      const refused = await api.post(`/archives/${id}/${decision}`);
      await assertRefused(refused, 409, "conflict", new RegExp(id));
    }
  }
  assert.equal(api.wakes(), 0);

  assert.equal((await api.post(`/archives/${two}/ignore`)).status, 204);
  assert.equal((await states())["two/pack.zip"], "ignored");
  assert.equal((await api.post(`/archives/${two}/import`)).status, 204);
  assert.equal((await api.post(`/archives/${broken}/retry`)).status, 204);
  assert.equal(api.wakes(), 3);
  assert.equal((await api.read("/activity", activitySchema)).waiting, 2);
  await runJobs(api);
  assert.deepEqual(await states(), {
    "one/pack.zip": "imported",
    "two/pack.zip": "imported",
    "broken.zip": "failed",
  });
});

test("a changed sidecar waits until a person applies it", async (t) => {
  const api = await openTestApi(t);
  await writeZip(join(api.config.downloadsDir, "a.zip"), { "a.dat": "a" });
  await writeSidecar(inFolder(api), "a.zip", sidecarJson({ name: "First" }));
  await scanAndImport(api);
  const row = async () => (await api.read("/archives", archivesSchema)).items[0];
  assert.deepEqual((await row())?.sidecar, {
    path: "a.zip.satchel.json",
    isPending: false,
    error: null,
  });
  await writeSidecar(inFolder(api), "a.zip", sidecarJson({ name: "Second name" }));
  await scan(api);
  assert.equal((await row())?.sidecar?.isPending, true);
  const id = (await row())?.id ?? "";
  assert.equal((await api.post(`/archives/${id}/apply-sidecar`)).status, 204);
  await runJobs(api);
  assert.equal((await row())?.sidecar?.isPending, false);
});

test("the activity tells what runs, what waits and how the last imports ended", async (t) => {
  const { api, idOf } = await openWithArchives(t);
  const { imports, running, waiting } = await api.read("/activity", activitySchema);
  assert.deepEqual([running, waiting], [[], 0]);
  assert.deepEqual(
    new Map(imports.map(({ path, state, files, assets }) => [path, [state, files, assets]])),
    new Map<string, unknown>([
      ["one/pack.zip", ["imported", 1, 1]],
      ["two/pack.zip", ["held", null, null]],
      ["broken.zip", ["failed", null, null]],
    ]),
  );
  const times = imports.map((row) => row.finishedAt);
  assert.deepEqual(times, times.toSorted().reverse(), "The newest comes first.");
  const warned = imports.find((row) => row.path === "one/pack.zip");
  assert.deepEqual(
    [warned?.warnings.length, warned?.warningCount, warned?.packName],
    [1, 1, "Pack"],
  );

  const id = await idOf("broken.zip");
  await api.post(`/archives/${id}/retry`);
  await api.ctx.db
    .updateTable("jobs")
    .set({ state: "running" })
    .where("state", "=", "queued")
    .execute();
  const now = await api.read("/activity", activitySchema);
  assert.deepEqual(
    now.running.map(({ type, archive }) => [type, archive]),
    [["import-archive", { id, path: "broken.zip" }]],
  );
});

test("the activity tells of the last 50 imports, each archive once", async (t) => {
  const api = await openTestApi(t);
  for (let n = 0; n < 55; n += 1) {
    await writeZip(join(api.config.downloadsDir, `${n}.zip`), { [`${n}.dat`]: `${n}` });
  }
  await scanAndImport(api);
  const { imports } = await api.read("/activity", activitySchema);
  assert.equal(imports.length, 50);
  assert.equal(new Set(imports.map((row) => row.archiveId)).size, 50);
});

test("the version of the library changes when a page has something new to show", async (t) => {
  const api = await openTestApi(t);
  const version = async () => (await api.read("/activity", activitySchema)).libraryVersion;
  const empty = await version();
  assert.equal(await version(), empty, "Reading changes nothing.");
  await api.post("/licenses", { name: "House License" });
  const licensed = await version();
  assert.notEqual(licensed, empty);

  await writeZip(join(api.config.downloadsDir, "a.zip"), { "a.dat": "a" });
  await scanAndImport(api);
  const imported = await version();
  assert.notEqual(imported, licensed);

  const { id } = await api.ctx.db.selectFrom("assets").select("id").executeTakeFirstOrThrow();
  await recordPreviewFailure(api.ctx, { key: "key", reason: "Broken.", assetId: id });
  assert.equal(await version(), imported, "A page shows the icon of the kind, as before.");
});

/**
 * An API with one imported archive, and a check of what changes the version. What `act` does is
 * seen by another connection, as a page sees it.
 */
async function openVersioned(t: TestContext) {
  const api = await openTestApi(t);
  await writeZip(join(api.config.downloadsDir, "a.zip"), { "a.dat": "a", "b.dat": "b" });
  await scanAndImport(api);
  const version = async () => (await api.read("/activity", activitySchema)).libraryVersion;
  const check = (isChange: boolean) => async (act: () => Promise<unknown>, what: string) => {
    const before = await version();
    await act();
    assert.equal((await version()) !== before, isChange, what);
  };
  const only = async () =>
    (await api.ctx.db.selectFrom("archives").selectAll().execute())[0] ?? assert.fail("None.");
  return { api, changes: check(true), keeps: check(false), only };
}

test("AC-A24 files that go and come back are another version, a scan without news is none", async (t) => {
  const { api, changes, keeps } = await openVersioned(t);
  await keeps(() => scan(api), "Nothing is new.");
  const { root_path } = await api.ctx.db
    .selectFrom("packs")
    .select("root_path")
    .executeTakeFirstOrThrow();
  const folder = join(api.config.libraryRoot, root_path);
  await rename(join(folder, "a.dat"), join(api.config.dataDir, "a.dat"));
  await changes(() => scan(api), "A file is gone.");
  await keeps(() => scan(api), "It is still gone.");
  await rename(join(api.config.dataDir, "a.dat"), join(folder, "a.dat"));
  await changes(() => scan(api), "It is back.");
  await rename(join(api.config.downloadsDir, "a.zip"), join(api.config.downloadsDir, "c.zip"));
  await changes(() => scan(api), "The archive has another name.");
  await keeps(() => scan(api), "It keeps that one.");
});

test("AC-A24 each turn of a sidecar is another version", async (t) => {
  const { api, changes, keeps, only } = await openVersioned(t);
  const lib = inFolder(api);
  await writeSidecar(lib, "a.zip", "not JSON");
  await changes(() => scanAndImport(api), "It is refused.");
  assert.ok((await only()).sidecar_error);
  await keeps(() => scanAndImport(api), "It is refused still.");
  await writeSidecar(lib, "a.zip", sidecarJson({ name: "First" }));
  await changes(() => scanAndImport(api), "It is applied.");
  await writeSidecar(lib, "a.zip", sidecarJson({ name: "Second" }));
  await changes(() => scan(api), "It waits.");
  assert.equal((await only()).sidecar_pending, 1);
  await keeps(() => scan(api), "It waits still.");
  await writeSidecar(lib, "a.zip", sidecarJson({ name: "First" }));
  await changes(() => scan(api), "It is the applied one again.");
  assert.equal((await only()).sidecar_pending, 0);
});

test("AC-A24 a retry, a released archive and a dismissal are another version", async (t) => {
  const { api, idOf } = await openWithArchives(t);
  const version = async () => (await api.read("/activity", activitySchema)).libraryVersion;
  const [held, failed] = [await idOf("two/pack.zip"), await idOf("broken.zip")];
  const { key, fingerprint } =
    (await listInbox(api.ctx)).find((item) => item.type === "failed-import") ?? assert.fail();
  let before = await version();
  for (const [what, act] of [
    ["dismissal", () => dismissInboxItem(api.ctx, key, fingerprint)],
    ["retry", () => api.post(`/archives/${failed}/retry`)],
    ["ignored", () => api.post(`/archives/${held}/ignore`)],
    ["released", () => api.post(`/archives/${held}/import`)],
  ] as const) {
    await act();
    const after = await version();
    assert.notEqual(after, before, what);
    before = after;
  }
});

test("AC-A24 a license copy, a try for one and its failure are another version", async (t) => {
  const { api, changes } = await openVersioned(t);
  const licenseId = await licenseIdOf(api.ctx, "mit");
  const pack = await api.ctx.db.selectFrom("packs").select("id").executeTakeFirstOrThrow();
  await propose(api.ctx, pack.id, licenseId);
  const ask = () => requestLicenseCopy(api.ctx, licenseId, api.config);
  const refusing = fakeReader(() => new PageFailedError("It is away."));
  await changes(ask, "A person asks.");
  await changes(() => runJobs(api, refusing.readPage), "The page was not read.");
  await changes(ask, "A person asks again.");
  await changes(() => runJobs(api, fakeReader().readPage), "The page was read.");
  await changes(() => savePersonCopy(api.ctx, { licenseId, text: "Terms." }), "A text by hand.");
});

test("AC-A3 the settings list each optional tool and whether it is there", async (t) => {
  const bare = await openTestApi(t);
  const settings = await bare.read("/settings", settingsSchema);
  assert.deepEqual(
    settings.tools.map(({ variable, path, isFound }) => [variable, path, isFound]),
    [
      ["SEVENZIP_PATH", null, false],
      ["FFMPEG_PATH", null, false],
      ["BLENDER_PATH", null, false],
    ],
  );
  assert.deepEqual(
    [settings.libraryRoot, settings.downloadsDir, settings.hasPassword],
    [bare.config.libraryRoot, bare.config.downloadsDir, false],
  );

  const plain = join(bare.config.dataDir, "not-a-program.txt");
  await writeFile(plain, "text");
  await chmod(plain, 0o644);
  const env = {
    SEVENZIP_PATH: process.execPath,
    FFMPEG_PATH: join(bare.config.dataDir, "absent"),
    BLENDER_PATH: bare.config.dataDir,
    UI_PASSWORD: "secret of the tests",
  };
  const api = await openTestApi(t, { env });
  assert.equal((await api.send("/settings")).status, 401);
  const open = await openTestApi(t, { env: { ...env, UI_PASSWORD: "" } });
  const { tools } = await open.read("/settings", settingsSchema);
  assert.deepEqual(
    tools.map(({ isFound }) => isFound),
    [true, false, false],
  );
  assert.doesNotMatch(JSON.stringify(settings), /secret/i);
});
