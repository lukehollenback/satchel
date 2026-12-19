import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import type { Page } from "playwright-core";

import type { SidecarExportView } from "../../src/api/contract.ts";
import { requestExport } from "../../src/query/sidecar-exports.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { button, countChanges, drop, itemOf, poll } from "../support/inbox-page.ts";
import { boxOf, drawn, isAlone, NO_PREVIEW, packPanelOf, until } from "../support/library-page.ts";
import { sidecarJson } from "../support/sidecars.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const EXPORT = "**/api/v1/export/sidecars";

const backup = (page: Page) => page.getByRole("region", { name: "Backup", exact: true });
const exportButton = (page: Page) => button(backup(page), "Export Sidecars");

/** The name of the file too, or the next archive would look like an update of the last one. */
const addPack = (site: Site, name: string) => site.add(`${name}.zip`, { [`${name}.dat`]: name });

type Export = NonNullable<SidecarExportView>;
type LeftOut = Export["leftOut"][number];
const RUNNING: Export = {
  startedAt: "2026-01-01T10:00:00.000Z",
  finishedAt: null,
  done: 412,
  total: 1400,
  written: 400,
  unchanged: 11,
  originals: 3,
  leftOut: [],
  moreLeftOut: 0,
};

test("AC-U185 an export is started and its result shown", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  // A person wrote the first one, and the second claims what only a person can say.
  await drop(site, "castle.zip.satchel.json", JSON.stringify(sidecarJson({ name: "Castle" })));
  const claims = sidecarJson({ name: "Cave", status: "reviewed" });
  await drop(site, "cave.zip.satchel.json", JSON.stringify(claims));
  for (const name of ["castle", "cave", "desert"]) await addPack(site, name);
  const page = await site.open("/settings", { expected: [NO_PREVIEW] });
  await backup(page).getByText("None", { exact: true }).waitFor();
  const download = backup(page).getByRole("link", { name: "Download Sidecars", exact: true });
  assert.equal(await download.count(), 0);
  await exportButton(page).click();
  for (const text of ["2 Written", "1 Original Kept", "1 Left Out"]) {
    await backup(page).getByText(text, { exact: true }).waitFor();
  }
  await backup(page).getByText("Last Export").waitFor();
  // What is none of them is not named.
  assert.equal(await backup(page).getByText("Unchanged").count(), 0);
  const left = backup(page).getByRole("region", { name: "Left Out" }).getByRole("listitem");
  assert.deepEqual(await left.allTextContents(), ["Cave"]);
  const downloads = join(site.root, "library", "downloads");
  await access(join(downloads, "desert.zip.satchel.json"));
  await backup(page).getByText(downloads, { exact: true }).waitFor();
  const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
  assert.match(file.suggestedFilename(), /^satchel-sidecars-[\d-]{10}\.zip$/);
  assert.equal(await file.failure(), null);

  // Asked for by something else, it is shown here all the same.
  await requestExport(site.ctx);
  await addPack(site, "dungeon");
  await poll(page);
  await backup(page).getByText("2 Unchanged", { exact: true }).waitFor();
  await left.getByRole("link", { name: "Cave" }).click();
  await page.waitForURL(isAlone());
  await packPanelOf(page).waitFor();
  await page.goBack();
  await backup(page).getByRole("link", { name: "Sidecar Not Trusted" }).click();
  await itemOf(page, "Sidecar Not Trusted").waitFor();
});

test("AC-U208 a running export is followed and not started again", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("about:blank");
  const left = (n: number, packName: string, cause: LeftOut["cause"], reason = "It is why.") => ({
    packId: `01ARZ3NDEKTSV4RRFFQ69G5FA${n}`,
    packName,
    cause,
    reason,
  });
  let last: Export = RUNNING;
  await page.route(EXPORT, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: last }) : route.fallback(),
  );
  await page.goto(`${site.address}/settings`);
  const changes = countChanges(page);
  await backup(page).getByText("412 of 1,400 Packs").waitFor();
  const bar = backup(page).getByRole("progressbar", { name: "Exported Packs" });
  assert.equal(await bar.getAttribute("value"), "412");
  assert.equal(await exportButton(page).getAttribute("aria-disabled"), "true");
  await exportButton(page).click({ force: true });
  last = { ...RUNNING, done: 900 };
  await page.clock.fastForward(1000);
  await backup(page).getByText("900 of 1,400 Packs").waitFor();
  const leftOut = [
    left(1, "Castle", "gone"),
    left(2, "Cave", "other", "Nobody expected this."),
    left(3, "Desert", "gone"),
    left(4, "Forest", "claims"),
  ];
  last = { ...last, finishedAt: "2026-01-01T10:02:00.000Z", leftOut, moreLeftOut: 1200 };
  await page.clock.fastForward(1000);
  await backup(page).getByText("1,204 Left Out", { exact: true }).waitFor();
  // Each reason once and short, with its packs. Only what has no short one has its sentence.
  const reasons = backup(page).getByRole("region", { name: "Left Out" });
  assert.deepEqual(await reasons.getByRole("heading", { level: 4 }).allTextContents(), [
    "Archive Missing or Changed",
    "Nobody expected this.",
    "Sidecar Not Trusted",
  ]);
  const gone = reasons.getByRole("region", { name: "Archive Missing or Changed" });
  assert.deepEqual(await gone.getByRole("listitem").allTextContents(), ["Castle", "Desert"]);
  assert.equal(await reasons.getByText("It is why.").count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await drawn(page);
  for (const link of await reasons.getByRole("link").all()) {
    assert.ok((await boxOf(link)).height >= 40, `A finger hits ${await link.textContent()}.`);
  }
  await backup(page).getByText("1,200 More", { exact: true }).waitFor();
  assert.equal(await bar.count(), 0);
  assert.equal(await exportButton(page).getAttribute("aria-disabled"), "false");
  assert.deepEqual(changes, []);
});

test("AC-U208 an export that cannot be started says why", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site, "castle");
  const page = await site.open("/settings", { expected: [/ERR_FAILED/] });
  await backup(page).getByText("None", { exact: true }).waitFor();
  await page.route(EXPORT, (route) =>
    route.request().method() === "POST" ? route.abort() : route.fallback(),
  );
  await exportButton(page).click();
  await backup(page).getByRole("alert").getByText("Satchel cannot be reached.").waitFor();
  // The next look for news says what there is.
  await poll(page);
  await until(async () => (await backup(page).getByRole("alert").textContent()) === "", "no error");
  await page.unroute(EXPORT);
  await exportButton(page).click();
  await backup(page).getByText("1 Written", { exact: true }).waitFor();
  assert.equal(await backup(page).getByRole("alert").textContent(), "");
});

test("AC-U208 the button waits until the page knows of the export", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site, "castle");
  const page = await site.open("/settings");
  await backup(page).getByText("None", { exact: true }).waitFor();
  const changes = countChanges(page);
  const started = page.waitForResponse(
    (answer) => answer.request().method() === "POST" && answer.url().endsWith("/export/sidecars"),
  );
  const reading = deferred();
  const released = deferred();
  await page.route(EXPORT, async (route) => {
    if (route.request().method() === "GET") {
      reading.resolve();
      await released.promise;
    }
    await route.fallback();
  });
  await exportButton(page).click();
  await started;
  await reading.promise;
  // Everything else that the page reads after a change is there.
  await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
  await drawn(page);
  assert.equal(await exportButton(page).getAttribute("aria-disabled"), "true");
  await exportButton(page).click({ force: true });
  released.resolve();
  await backup(page).getByText("1 Written", { exact: true }).waitFor();
  assert.deepEqual(changes, ["/api/v1/export/sidecars"]);
});

test("AC-U208 an error of one answer does not end the look for news", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("about:blank", { expected: [/500 \(Internal Server Error\)/] });
  let isBroken = false;
  let last = RUNNING;
  const error = { code: "internal", message: "Something went wrong." };
  await page.route(EXPORT, (route) =>
    route.fulfill(isBroken ? { status: 500, json: { error } } : { json: last }),
  );
  await page.goto(`${site.address}/settings`);
  await backup(page).getByText("412 of 1,400 Packs").waitFor();
  isBroken = true;
  await page.clock.fastForward(1000);
  const alert = backup(page).getByRole("alert");
  await alert.getByText("Something went wrong.").waitFor();
  await backup(page).getByText("412 of 1,400 Packs").waitFor();
  isBroken = false;
  last = { ...RUNNING, done: 900 };
  await page.clock.fastForward(1000);
  await backup(page).getByText("900 of 1,400 Packs").waitFor();
  assert.equal(await alert.textContent(), "");
});

test("AC-U208 a start whose answer is lost is looked up", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site, "castle");
  const page = await site.open("/settings", { expected: [/ERR_FAILED/] });
  await backup(page).getByText("None", { exact: true }).waitFor();
  await page.route(EXPORT, async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await exportButton(page).click();
  await backup(page).getByText("1 Written", { exact: true }).waitFor();
  assert.equal(await backup(page).getByRole("alert").textContent(), "");
});

test("AC-U208 a start without any answer is told until the next one", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/settings", { expected: [/ERR_FAILED/] });
  await backup(page).getByText("None", { exact: true }).waitFor();
  await page.route(EXPORT, (route) => route.abort());
  await exportButton(page).click();
  const alert = backup(page).getByRole("alert");
  await alert.getByText("Satchel cannot be reached.").waitFor();
  await page.unroute(EXPORT);
  await poll(page);
  await until(async () => (await alert.textContent()) === "", "no error");
});

test("AC-U208 an old export is not taken for a lost start", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site, "castle");
  const page = await site.open("/settings", { expected: [/ERR_FAILED/] });
  await exportButton(page).click();
  await backup(page).getByText("1 Written", { exact: true }).waitFor();

  // The page does not know of it yet when the button is pressed.
  const released = deferred();
  await page.route(EXPORT, async (route) => {
    if (route.request().method() !== "GET") return route.abort();
    await released.promise;
    await route.fallback();
  });
  await page.reload();
  const lost = page.waitForEvent("requestfailed", (request) => request.method() === "POST");
  await exportButton(page).click();
  await lost;
  released.resolve();
  await backup(page).getByText("1 Written", { exact: true }).waitFor();
  await backup(page).getByRole("alert").getByText("Satchel cannot be reached.").waitFor();
});
