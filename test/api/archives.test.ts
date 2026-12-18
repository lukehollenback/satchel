import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { activitySchema, archivesSchema, settingsSchema } from "../../src/api/contract.ts";
import { recordPreviewFailure } from "../../src/query/previews.ts";
import { assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { runJobs, scan, scanAndImport } from "../support/importing.ts";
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
