import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import type { Page } from "playwright-core";

import type { SidecarExportView } from "../../src/api/contract.ts";
import { requestExport } from "../../src/query/sidecar-exports.ts";
import { openSite, type Site } from "../support/browser.ts";
import { button, countChanges, drop, poll } from "../support/inbox-page.ts";
import { NO_PREVIEW } from "../support/library-page.ts";
import { sidecarJson } from "../support/sidecars.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const EXPORT = "**/api/v1/export/sidecars";

const backup = (page: Page) => page.getByRole("region", { name: "Backup", exact: true });
const exportButton = (page: Page) => button(backup(page), "Export Sidecars");

/** The name of the file too, or the next archive would look like an update of the last one. */
const addPack = (site: Site, name: string) => site.add(`${name}.zip`, { [`${name}.dat`]: name });

type Export = NonNullable<SidecarExportView>;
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
  await backup(page).getByText("A full backup has the data folder too.").waitFor();
  await backup(page).getByText("None", { exact: true }).waitFor();
  await exportButton(page).click();
  for (const text of ["2 Written", "0 Unchanged", "1 Original Kept", "1 Left Out"]) {
    await backup(page).getByText(text, { exact: true }).waitFor();
  }
  await backup(page).getByText("Last Export").waitFor();
  const left = backup(page).getByRole("region", { name: "Left Out" }).getByRole("listitem");
  assert.equal(await left.count(), 1);
  await access(join(site.root, "library", "downloads", "desert.zip.satchel.json"));

  // Asked for by something else, it is shown here all the same.
  await requestExport(site.ctx);
  await addPack(site, "dungeon");
  await poll(page);
  await backup(page).getByText("2 Unchanged", { exact: true }).waitFor();
  await left.getByRole("link", { name: "Cave" }).click();
  await page.waitForURL("**/packs/*");
});

test("AC-U208 a running export is followed and not started again", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("about:blank");
  const left = { packId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", packName: "Cave", reason: "It is gone." };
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
  last = { ...last, finishedAt: "2026-01-01T10:02:00.000Z", leftOut: [left], moreLeftOut: 1200 };
  await page.clock.fastForward(1000);
  await backup(page).getByText("1,201 Left Out", { exact: true }).waitFor();
  await backup(page).getByText("It is gone.").waitFor();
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
  await page.unroute(EXPORT);
  await exportButton(page).click();
  await backup(page).getByText("1 Written", { exact: true }).waitFor();
  assert.equal(await backup(page).getByRole("alert").textContent(), "");
});
