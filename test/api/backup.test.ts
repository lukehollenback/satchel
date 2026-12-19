import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";

import {
  activitySchema,
  foretoldRestoresSchema,
  restoresSchema,
  sidecarExportSchema,
} from "../../src/api/contract.ts";
import { openZip } from "../../src/archive/read-zip.ts";
import type { SourceEntry } from "../../src/archive/source.ts";
import { writeFields } from "../../src/query/fields.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { packRows, runJobs, scanAndImport } from "../support/importing.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

async function addZip(api: TestApi, name: string): Promise<void> {
  await writeZip(join(api.config.downloadsDir, `${name}.zip`), { [`${name}.dat`]: name });
}

test("AC-S26 an export is asked for, and tells its progress and what was left out", async (t) => {
  const api = await openTestApi(t);
  const read = () => api.read("/export/sidecars", sidecarExportSchema);
  assert.equal(await read(), null);
  for (const name of ["castle", "forest"]) await addZip(api, name);
  await scanAndImport(api);
  await rm(join(api.config.downloadsDir, "castle.zip"));
  const wakes = api.wakes();
  assert.equal((await api.post("/export/sidecars")).status, 202);
  assert.equal(api.wakes(), wakes + 1);
  const running = (await read()) ?? assert.fail();
  assert.deepEqual([running.finishedAt, running.done, running.total], [null, 0, 2]);
  await runJobs(api);
  const done = (await read()) ?? assert.fail();
  const castle = (await packRows(api.ctx)).find((pack) => pack.name === "Castle");
  assert.deepEqual([done.done, done.written, done.unchanged, done.moreLeftOut], [2, 1, 0, 0]);
  assert.equal(done.originals, 0);
  assert.deepEqual(
    done.leftOut.map(({ packId, packName }) => ({ packId, packName })),
    [{ packId: castle?.id, packName: "Castle" }],
  );

  const missing = { packIds: ["01ARZ3NDEKTSV4RRFFQ69G5FAV"] };
  await assertRefused(await api.post("/export/sidecars", missing), 404, "not_found");
  await assertRefused(await api.post("/export/sidecars", { packIds: [] }), 400, "bad_request");
  assert.deepEqual(await read(), done, "A refused request leaves the last export.");
});

test("AC-S19 AC-S20 a restore is shown, asked for with what was shown, and done as a job", async (t) => {
  const api = await openTestApi(t);
  const { ctx } = api;
  for (const name of ["castle", "forest"]) await addZip(api, name);
  await scanAndImport(api);
  await api.post("/export/sidecars");
  await runJobs(api);
  const packs = await packRows(ctx);
  const packIds = packs.map((pack) => pack.id);
  for (const id of packIds) await writeFields(ctx, "pack", id, { version: "Later" });

  const answer = await api.post("/restore/foretold", { packIds });
  assert.equal(answer.status, 200);
  const foretold = foretoldRestoresSchema.parse(await answer.json());
  assert.deepEqual(
    foretold.packs.map(({ packId, problem, personal }) => [packId, problem, personal]),
    packIds.map((id) => [id, null, 1]),
  );
  const [first] = foretold.packs;
  assert.deepEqual(first?.changes, [
    {
      subject: { about: "pack", id: packIds[0], name: packs[0]?.name, count: 1 },
      field: "version",
      from: "Later",
      to: null,
      isPersonal: true,
      isRecord: false,
    },
  ]);

  const request = {
    packs: foretold.packs.map(({ packId, sidecar, revision }) => ({ packId, sidecar, revision })),
  };
  await writeFields(ctx, "pack", packIds[1] ?? "", { version: "Even later" });
  const wakes = api.wakes();
  const restored = await api.post("/restore", request);
  assert.equal(restored.status, 202);
  assert.deepEqual(restoresSchema.parse(await restored.json()), {
    queued: 1,
    changed: [{ packId: packIds[1], packName: packs[1]?.name }],
  });
  assert.equal(api.wakes(), wakes + 1);
  const { libraryVersion } = await api.read("/activity", activitySchema);
  // It can also change after the second look, right before the job.
  await writeFields(ctx, "pack", packIds[0] ?? "", { version: "Last" });
  await runJobs(api);
  const activity = await api.read("/activity", activitySchema);
  assert.deepEqual(
    activity.failedRestores.map((failed) => failed.packId),
    [packIds[0]],
  );
  assert.notEqual(activity.libraryVersion, libraryVersion);

  const twice = { packIds: [packIds[0], packIds[0]] };
  await assertRefused(await api.post("/restore/foretold", twice), 400, "bad_request");
  const many = { packIds: Array.from({ length: 21 }, () => ctx.newId()) };
  await assertRefused(await api.post("/restore/foretold", many), 400, "bad_request");
  const missing = { packIds: [ctx.newId()] };
  await assertRefused(await api.post("/restore/foretold", missing), 404, "not_found");
  const nonsense = { packs: [{ ...request.packs[0], revision: "nonsense" }] };
  const refused = restoresSchema.parse(await (await api.post("/restore", nonsense)).json());
  assert.deepEqual([refused.queued, refused.changed.length], [0, 1]);
});

test("AC-S31 AC-S32 the answer names terms that would be confirmed and what is left out", async (t) => {
  const api = await openTestApi(t);
  await addZip(api, "castle");
  const inDownloads = async (path: string) => join(api.config.downloadsDir, path);
  const terms = { commercial_use: { value: "yes", note: "Any.", source_quote: "Sell it." } };
  const license = { name: "House License", state: "confirmed", terms };
  const gone = { name: "Gone", files: ["gone.dat"] };
  const archive = { name: "castle.zip", sha256: "0".repeat(64) };
  await writeSidecar({ inDownloads }, "castle.zip", sidecarJson({ license }, [gone], { archive }));
  await scanAndImport(api);
  const [pack] = await packRows(api.ctx);

  const answer = await api.post("/restore/foretold", { packIds: [pack?.id] });
  const { packs } = foretoldRestoresSchema.parse(await answer.json());
  const [first] = packs;
  assert.deepEqual(
    first?.confirmed.map(({ name, terms }) => [name, terms.length]),
    [["House License", LICENSE_TERMS.length]],
  );
  const { label, question } = LICENSE_TERMS[0];
  assert.deepEqual(first?.confirmed[0]?.terms[0], {
    key: "commercial_use",
    label,
    question,
    value: "yes",
    note: "Any.",
    sourceText: "Sell it.",
  });
  assert.deepEqual(first?.leftOut, [{ path: "gone.dat", reason: "no_file" }]);
  assert.deepEqual([first?.moreLeftOut, first?.isOtherArchive], [0, true]);
});

test("AC-S40 the sidecars beside the archives are downloaded as one file", async (t) => {
  const api = await openTestApi(t);
  const { downloadsDir } = api.config;
  const path = "/export/sidecars/download";
  await assertRefused(await api.send(path), 404, "not_found");
  // The first one was written by a person, so the export keeps it as an original.
  await writeFile(
    join(downloadsDir, "castle.zip.satchel.json"),
    JSON.stringify(sidecarJson({ name: "Castle" })),
  );
  await mkdir(join(downloadsDir, "sets"));
  for (const name of ["castle", "gone", "sets/été"]) await addZip(api, name);
  await scanAndImport(api);
  await api.post("/export/sidecars");
  await runJobs(api);
  await rm(join(downloadsDir, "gone.zip.satchel.json"));
  await writeFile(join(downloadsDir, "loose.zip.satchel.json"), "{}");

  const answer = await api.send(path);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("content-type"), "application/zip");
  assert.match(
    answer.headers.get("content-disposition") ?? "",
    /^attachment; filename\*=UTF-8''satchel-sidecars-\d{4}-\d\d-\d\d\.zip$/,
  );
  const zip = join(api.config.dataDir, "answer.zip");
  await writeFile(zip, Buffer.from(await answer.arrayBuffer()));
  const entries: SourceEntry[] = [];
  const open = await openZip(zip, (entry) => void entries.push(entry));
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ["castle.zip.satchel.json", "sets/été.zip.satchel.json"],
  );
  for (const entry of entries) {
    const bytes = await buffer(await entry.open());
    assert.deepEqual(bytes, await readFile(join(downloadsDir, entry.path)));
  }
  await open.close();
  assert.deepEqual(api.errors, []);
});
