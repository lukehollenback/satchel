import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import {
  activitySchema,
  type Inbox,
  inboxSchema,
  licenseDetailsSchema,
  savedCopySchema,
} from "../../src/api/contract.ts";
import { PageFailedError } from "../../src/licenses/read-page.ts";
import { createLicense } from "../../src/query/license-admin.ts";
import { setPackStatus } from "../../src/query/packs.ts";
import { assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { runJobs, scanAndImport } from "../support/importing.ts";
import { fakeReader } from "../support/license-copies.ts";
import { addPack, licenseIdOf, propose } from "../support/licenses.ts";
import { writeSidecar } from "../support/sidecars.ts";

const itemsOf = async (api: TestApi) => (await api.read("/inbox", inboxSchema)).items;
const countOf = async (api: TestApi) => (await api.read("/activity", activitySchema)).inbox;

/** A library with one item of each type. */
async function openWithWork(t: TestContext): Promise<TestApi> {
  const api = await openTestApi(t);
  const { ctx, config } = api;
  const lib = { inDownloads: async (path: string) => join(config.downloadsDir, path) };
  await writeZip(await lib.inDownloads("forest_v1.zip"), { "a.dat": "a", "b.dat": "b" });
  await scanAndImport(api);
  await writeZip(await lib.inDownloads("forest_v2.zip"), { "a.dat": "a", "b.dat": "other" });
  await writeFile(await lib.inDownloads("broken.zip"), "not a zip");
  await writeSidecar(lib, "forest_v1.zip", "not JSON");
  await scanAndImport(api);
  await propose(ctx, await addPack(ctx, "Castle"), await licenseIdOf(ctx, "mit"));
  await setPackStatus(ctx, await addPack(ctx, "Cave"), "analyzed");
  return api;
}

test("AC-U7 the Inbox has an item of each type, and the activity their number", async (t) => {
  const api = await openWithWork(t);
  const items = await itemsOf(api);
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
  );
  assert.equal(await countOf(api), 6, "Looking packs over is optional.");
  assert.equal(items.filter((item) => item.needsPerson).length, 6);
});

test("AC-U9 an item is dismissed as it was shown, or not at all", async (t) => {
  const api = await openWithWork(t);
  const find = async (type: Inbox["items"][number]["type"]) =>
    (await itemsOf(api)).find((item) => item.type === type) ?? assert.fail(type);
  const dismiss = (body: unknown) => api.post("/inbox/dismissals", body);

  const { key, fingerprint } = await find("failed-import");
  await assertRefused(await dismiss({ key, fingerprint: "another" }), 409, "conflict", /changed/);
  const settled = { key: "failed-import:gone", fingerprint };
  await assertRefused(await dismiss(settled), 409, "conflict", /no longer/);
  const choose = await find("choose-license");
  const fixed = { key: choose.key, fingerprint: choose.fingerprint };
  await assertRefused(await dismiss(fixed), 409, "conflict", /cannot be dismissed/);
  await assertRefused(await dismiss({ key }), 400, "bad_request", /fingerprint/);
  const long = { key: "a".repeat(1001), fingerprint };
  await assertRefused(await dismiss(long), 400, "bad_request", /key/);
  assert.equal(await countOf(api), 6);

  for (let times = 0; times < 2; times += 1) {
    assert.equal((await dismiss({ key, fingerprint })).status, 204);
    assert.equal(await countOf(api), 5);
  }
  assert.ok(!(await itemsOf(api)).some((item) => item.key === key));
});

test("AC-L27 a person gives the text of a license", async (t) => {
  const api = await openTestApi(t);
  const id = await licenseIdOf(api.ctx, "mit");
  const save = (body: unknown) => api.post(`/licenses/${id}/copies`, body);
  const url = "https://example.com/license";
  const first = await save({ text: "You <b>may</b>.", url });
  const copy = savedCopySchema.parse(await first.json());
  assert.deepEqual([first.status, copy.isNew], [201, true]);
  const again = await save({ text: "You <b>may</b>.", url: null });
  assert.deepEqual([again.status, await again.json()], [200, { id: copy.id, isNew: false }]);

  const { copies, hasCopy } = await api.read(`/licenses/${id}`, licenseDetailsSchema);
  assert.equal(hasCopy, true);
  assert.deepEqual(
    copies.map(({ source, text, url, takenBy }) => [source, text, url, takenBy]),
    [["person", "You <b>may</b>.", url, "human:tester"]],
  );

  await assertRefused(await save({ text: " \u200b " }), 400, "bad_request", /empty/);
  await assertRefused(
    await save({ text: "a".repeat(1024 * 1024 + 1) }),
    400,
    "bad_request",
    /1 MiB/,
  );
  await assertRefused(
    await save({ text: "a", url: "javascript:alert(1)" }),
    400,
    "bad_request",
    /url/,
  );
  await assertRefused(await save({}), 400, "bad_request", /text/);
  assert.equal(api.wakes(), 0);
});

test("AC-L27 a person asks for the page of a license again, and the runner hears of it", async (t) => {
  const api = await openTestApi(t);
  const { ctx } = api;
  const check = (id: string) => api.post(`/licenses/${id}/check`);
  const mit = await licenseIdOf(ctx, "mit");
  await assertRefused(await check(mit), 400, "bad_request", /No pack has/);
  const bare = await createLicense(ctx, { name: "No Address" });
  await assertRefused(await check(bare), 400, "bad_request", /no web address/);
  assert.equal(api.wakes(), 0);

  await propose(ctx, await addPack(ctx, "Forest"), mit);
  const reader = fakeReader(() => new PageFailedError("It is away."));
  for (let times = 1; times <= 2; times += 1) {
    assert.equal((await check(mit)).status, 202);
    assert.equal(api.wakes(), times);
    await runJobs(api, reader.readPage);
    assert.equal(reader.asked.length, times);
  }
  const missing = (await itemsOf(api)).find((item) => item.type === "license-copy");
  assert.equal(missing?.reason, "It is away.");
});

test("AC-L28 no page is asked for when none may be read", async (t) => {
  const api = await openTestApi(t, { env: { LICENSE_FETCH: "false" } });
  const mit = await licenseIdOf(api.ctx, "mit");
  await propose(api.ctx, await addPack(api.ctx, "Forest"), mit);
  const refused = await api.post(`/licenses/${mit}/check`);
  await assertRefused(refused, 400, "bad_request", /LICENSE_FETCH/);
  assert.equal(api.wakes(), 0);
});

test("AC-L10 a license that is given to a pack has its page read at once", async (t) => {
  const api = await openTestApi(t);
  const packId = await addPack(api.ctx, "Forest");
  const licenseId = await licenseIdOf(api.ctx, "mit");
  assert.equal((await api.post("/packs/license", { packIds: [packId], licenseId })).status, 204);
  assert.equal(api.wakes(), 1);
  // Other terms give a curated license a copy of its own, whose page waits to be read too.
  const { revision } = await api.read(`/licenses/${licenseId}`, licenseDetailsSchema);
  const terms = { revision, terms: { attribution_required: { value: "yes" } } };
  const edited = await api.post(`/licenses/${licenseId}/terms`, terms, "PATCH");
  assert.equal(edited.status, 200, await edited.text());
  assert.equal(api.wakes(), 2);
});
