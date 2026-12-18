import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import {
  activitySchema,
  type Inbox,
  inboxSchema,
  type LicenseDetailsView,
  licenseDetailsSchema,
  savedCopySchema,
} from "../../src/api/contract.ts";
import { createLicenseCopyHandler } from "../../src/licenses/copy-job.ts";
import { PageFailedError, PageRefusedError } from "../../src/licenses/read-page.ts";
import { claimNextJob, failJob, finishJob } from "../../src/query/jobs.ts";
import { createLicense } from "../../src/query/license-admin.ts";
import { LICENSE_COPY_JOB } from "../../src/query/license-copy-jobs.ts";
import { setPackStatus } from "../../src/query/packs.ts";
import { assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { runJobs, scanAndImport } from "../support/importing.ts";
import { fakeReader, jobRows } from "../support/license-copies.ts";
import { addPack, confirmShown, licenseIdOf, propose } from "../support/licenses.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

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

test("AC-U60 a decision about an archive names the item as it was shown", async (t) => {
  const api = await openWithWork(t);
  const find = async (type: "possible-update" | "failed-import" | "sidecar") => {
    const item = (await itemsOf(api)).find((candidate) => candidate.type === type);
    assert.ok(item && "archiveId" in item, type);
    const { key, fingerprint, archiveId } = item;
    return { archiveId, shown: { item: { key, fingerprint } } };
  };
  const held = await find("possible-update");
  const failed = await find("failed-import");
  const sidecar = await find("sidecar");
  const states = () =>
    api.ctx.db.selectFrom("archives").select(["id", "state"]).orderBy("id").execute();
  const before = await states();
  const refused = async (path: string, body: unknown, message: RegExp) => {
    await assertRefused(await api.post(path, body), 409, "conflict", message);
    assert.deepEqual([await states(), api.wakes()], [before, 0], path);
  };
  for (const [{ archiveId, shown }, decisions] of [
    [held, ["import", "ignore"]],
    [failed, ["retry"]],
    [sidecar, ["apply-sidecar"]],
  ] as const) {
    for (const decision of decisions) {
      const path = `/archives/${archiveId}/${decision}`;
      await refused(path, { item: { ...shown.item, fingerprint: "another" } }, /changed/);
      await refused(path, { item: { ...shown.item, key: `${shown.item.key}x` } }, /no longer/);
      const other = archiveId === held.archiveId ? failed : held;
      await refused(path, other.shown, /another archive/);
    }
  }
  for (const [{ archiveId, shown }, decision] of [
    [failed, "retry"],
    [sidecar, "apply-sidecar"],
  ] as const) {
    assert.equal((await api.post("/inbox/dismissals", shown.item)).status, 204);
    await refused(`/archives/${archiveId}/${decision}`, shown, /no longer/);
  }

  // One page ignores it, and then another one that still shows it wants to import it.
  assert.equal((await api.post(`/archives/${held.archiveId}/ignore`, held.shown)).status, 204);
  const late = await api.post(`/archives/${held.archiveId}/import`, held.shown);
  await assertRefused(late, 409, "conflict", /no longer/);
  const now = new Map((await states()).map(({ id, state }) => [id, state]));
  assert.equal(now.get(held.archiveId), "ignored");
  // Without an item it is the decision of somebody who saw that it is ignored.
  assert.equal((await api.post(`/archives/${held.archiveId}/import`)).status, 204);
});

test("AC-U61 packs get a license only while they have the one that was seen", async (t) => {
  const api = await openTestApi(t);
  const { ctx } = api;
  const [mit, cc0] = [await licenseIdOf(ctx, "mit"), await licenseIdOf(ctx, "cc0-1.0")];
  const packIds = [await addPack(ctx, "Castle"), await addPack(ctx, "Cave")];
  const [castle = ""] = packIds;
  const give = (licenseId: string, seenLicenseId: string | null, ids = packIds) =>
    api.post("/packs/license", { packIds: ids, licenseId, seenLicenseId });
  const rows = () =>
    ctx.db.selectFrom("packs").select(["license_id", "license_state"]).orderBy("name").execute();
  await propose(ctx, castle, mit);
  await confirmShown(ctx, mit, [castle]);
  const before = await rows();
  await assertRefused(await give(cc0, null), 409, "conflict", /"Castle"/);
  await assertRefused(await give(cc0, mit), 409, "conflict", /"Cave"/);
  assert.deepEqual([await rows(), api.wakes()], [before, 0]);
  assert.equal((await give(cc0, mit, [castle])).status, 204);
  assert.equal((await rows())[0]?.license_id, cc0);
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
  const given = await api.post("/packs/license", {
    packIds: [packId],
    licenseId,
    seenLicenseId: null,
  });
  assert.equal(given.status, 204);
  assert.equal(api.wakes(), 1);
  // Other terms give a curated license a copy of its own, whose page waits to be read too.
  const { revision } = await api.read(`/licenses/${licenseId}`, licenseDetailsSchema);
  const terms = { revision, terms: { attribution_required: { value: "yes" } } };
  const edited = await api.post(`/licenses/${licenseId}/terms`, terms, "PATCH");
  assert.equal(edited.status, 200, await edited.text());
  assert.equal(api.wakes(), 2);
});

test("AC-L30 a license tells how the last visit to its page ended, and whether one is to come", async (t) => {
  let time = Date.parse("2026-01-01T00:00:00Z");
  const api = await openTestApi(t, { now: () => new Date(time) });
  const id = await licenseIdOf(api.ctx, "mit");
  await propose(api.ctx, await addPack(api.ctx, "Forest"), id);
  const look = async () => {
    const { lastVisit, isVisitPending } = await api.read(`/licenses/${id}`, licenseDetailsSchema);
    return { lastVisit, isVisitPending };
  };
  const version = async () => (await api.read("/activity", activitySchema)).libraryVersion;
  assert.deepEqual(await look(), { lastVisit: null, isVisitPending: false });

  let last: LicenseDetailsView["lastVisit"] = null;
  for (const [page, outcome, reason] of [
    [new PageFailedError("It is away."), "failed", "It is away."],
    [new PageRefusedError("It says no."), "refused", "It says no."],
    ["First terms.", "saved", null],
    ["First terms.", "unchanged", null],
    ["Second terms.", "saved", null],
    [new PageFailedError("It is away."), "failed", "It is away."],
  ] as const) {
    time += 60_000;
    assert.equal((await api.post(`/licenses/${id}/check`)).status, 202);
    assert.deepEqual(await look(), { lastVisit: last, isVisitPending: true }, "It waits.");
    const before = await version();
    const { readPage } = fakeReader(() => page);
    await runJobs(api, async (url, signal) => {
      assert.deepEqual(await look(), { lastVisit: last, isVisitPending: true }, "It runs.");
      return readPage(url, signal);
    });
    last = { at: new Date(time).toISOString(), outcome, reason };
    assert.deepEqual(await look(), { lastVisit: last, isVisitPending: false });
    assert.notEqual(await version(), before, outcome);
  }
});

test("AC-L30 a page that saw the result also hears that the visit ended", async (t) => {
  const api = await openTestApi(t);
  const { ctx } = api;
  const id = await licenseIdOf(ctx, "mit");
  await propose(ctx, await addPack(ctx, "Forest"), id);
  const look = async () => ({
    version: (await api.read("/activity", activitySchema)).libraryVersion,
    isPending: (await api.read(`/licenses/${id}`, licenseDetailsSchema)).isVisitPending,
  });
  for (const end of [
    (job: string) => finishJob(ctx, job),
    (job: string) => failJob(ctx, job, "It broke."),
  ]) {
    await api.post(`/licenses/${id}/check`);
    const job = (await claimNextJob(ctx)) ?? assert.fail("Nothing waits.");
    const running = await look();
    // The result is stored before the job is marked as done.
    await createLicenseCopyHandler(ctx, fakeReader().readPage)(job.payload, { attempts: 1 });
    const seen = await look();
    assert.equal(seen.isPending, true);
    assert.notEqual(seen.version, running.version, "The result is news too.");
    await end(job.id);
    const after = await look();
    assert.equal(after.isPending, false);
    assert.notEqual(after.version, seen.version);
  }
});

test("AC-L28 AC-U10 nothing waits for a page when none may be read", async (t) => {
  const api = await openTestApi(t, { env: { LICENSE_FETCH: "false" } });
  const { ctx } = api;
  const jobs = () => jobRows(ctx, LICENSE_COPY_JOB);
  const missing = async () =>
    (await itemsOf(api)).filter((item) => item.type === "license-copy").map((item) => item.name);
  const mit = await licenseIdOf(ctx, "mit");
  const packIds = [await addPack(ctx, "Forest")];
  const given = await api.post("/packs/license", { packIds, licenseId: mit, seenLicenseId: null });
  assert.equal(given.status, 204);
  assert.deepEqual([await jobs(), await missing()], [[], ["MIT License"]], "A license is given.");

  const { revision } = await api.read(`/licenses/${mit}`, licenseDetailsSchema);
  const terms = { revision, terms: { attribution_required: { value: "no" } } };
  assert.equal((await api.post(`/licenses/${mit}/terms`, terms, "PATCH")).status, 200);
  assert.deepEqual([await jobs(), await missing()], [[], ["MIT License (local copy)"]], "Terms.");

  const lib = { inDownloads: async (path: string) => join(api.config.downloadsDir, path) };
  await writeZip(await lib.inDownloads("a.zip"), { "a.dat": "a" });
  const license = { name: "Another License", url: "https://example.com/license" };
  await writeSidecar(lib, "a.zip", sidecarJson({ license }));
  await scanAndImport(api);
  assert.deepEqual(await jobs(), [], "A sidecar.");
  assert.ok((await missing()).includes("Another License"));
});

test("AC-L30 AC-U10 an item that comes with the end of a visit is another version", async (t) => {
  const api = await openTestApi(t);
  const { ctx } = api;
  const id = await licenseIdOf(ctx, "mit");
  await propose(ctx, await addPack(ctx, "Forest"), id);
  const version = async () => (await api.read("/activity", activitySchema)).libraryVersion;
  const reasons = async () =>
    (await itemsOf(api)).flatMap((item) => (item.type === "license-copy" ? [item.reason] : []));
  await api.post(`/licenses/${id}/check`);
  const job = (await claimNextJob(ctx)) ?? assert.fail("Nothing waits.");
  const { readPage } = fakeReader(() => new PageRefusedError("It says no."));
  await createLicenseCopyHandler(ctx, readPage)(job.payload, { attempts: 1 });

  // The result is stored, but the job still runs, so the list has no item yet.
  const before = await version();
  assert.deepEqual(await reasons(), []);
  await finishJob(ctx, job.id);
  assert.notEqual(await version(), before);
  assert.deepEqual(await reasons(), ["It says no."]);
});
