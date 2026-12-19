import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { sidecarExportSchema } from "../../src/api/contract.ts";
import { assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { packRows, runJobs, scanAndImport } from "../support/importing.ts";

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
  assert.deepEqual(
    done.leftOut.map(({ packId, packName }) => ({ packId, packName })),
    [{ packId: castle?.id, packName: "Castle" }],
  );

  const missing = { packIds: ["01ARZ3NDEKTSV4RRFFQ69G5FAV"] };
  await assertRefused(await api.post("/export/sidecars", missing), 404, "not_found");
  await assertRefused(await api.post("/export/sidecars", { packIds: [] }), 400, "bad_request");
  assert.deepEqual(await read(), done, "A refused request leaves the last export.");
});
