import assert from "node:assert/strict";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { type Activity, activitySchema } from "../../src/api/contract.ts";
import { createLicenseCopyHandler } from "../../src/licenses/copy-job.ts";
import { PageRefusedError } from "../../src/licenses/read-page.ts";
import { assignLicense } from "../../src/query/license-admin.ts";
import { setPackStatus } from "../../src/query/packs.ts";
import { openSite, type Site } from "../support/browser.ts";
import { fakeReader } from "../support/license-copies.ts";
import { addPack, confirmShown, licenseIdOf, propose } from "../support/licenses.ts";
import { arrive } from "../support/serving.ts";
import { sidecarJson } from "../support/sidecars.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
/** How often a page asks for the activity. */
const POLL_MS = 5000;
const REFUSED = [/409 \(Conflict\)/];
const NO_PAGES = { licenseFetch: false };
const LONG = "x".repeat(240);

const heading = (page: Page, name: string | RegExp, level = 3) =>
  page.getByRole("heading", { level, name });
/** The item of the Inbox whose title has this text. */
const itemOf = (page: Page, name: string | RegExp): Locator =>
  page.getByRole("listitem").filter({ has: heading(page, name) });
const button = (within: Page | Locator, name: string | RegExp) =>
  within.getByRole("button", { name });
const told = (page: Page, text: string | RegExp) =>
  page.getByRole("main").getByRole("status").getByText(text);
const poll = (page: Page) => page.clock.fastForward(POLL_MS);

/** Puts a file into `downloads/` as a whole, so that no scan finds half of it. */
async function drop(site: Site, name: string, content: string): Promise<void> {
  await writeFile(join(site.root, name), content);
  await rename(join(site.root, name), join(site.root, "library", "downloads", name));
}

async function dropBroken(site: Site, name: string, content = "no zip"): Promise<void> {
  const ended = new RegExp(`^Failed → .*${name.replace(/\W/g, "\\$&")}`);
  const before = site.output.matching(ended).length;
  await drop(site, name, content);
  await site.output.waitForCount(ended, before + 1);
}

/** Gives a pack without a license, and a vendor when there is one. */
async function addFrom(site: Site, name: string, vendor: string | null = null): Promise<string> {
  const id = await addPack(site.ctx, name);
  await site.ctx.db.updateTable("packs").set({ vendor }).where("id", "=", id).execute();
  return id;
}

/** Holds back what happens elsewhere: the page learns of it only when it looks itself. */
async function freezeActivity(page: Page, change = (activity: Activity) => activity) {
  const url = "**/api/v1/activity";
  const json = await page.evaluate("fetch('/api/v1/activity').then((answer) => answer.json())");
  const activity = activitySchema.parse(change(activitySchema.parse(json)));
  await page.route(url, (route) => route.fulfill({ json: activity }));
}

/** Two imports of one pack, of which the second is held, with a sidecar that cannot be used. */
async function addHeld(site: Site, entries: Record<string, string>): Promise<void> {
  await site.add("forest_v1.zip", { "a.dat": "a", "b.dat": "b", "c.dat": "c" });
  await arrive(site.root, "forest_v2.zip", entries);
  await site.output.waitFor(/^Held as a possible update → /);
}

async function openWithWork(t: TestContext): Promise<Site> {
  const site = await openSite(t);
  const { ctx } = site;
  await drop(site, "forest_v1.zip.satchel.json", "not JSON");
  await addHeld(site, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
  await dropBroken(site, "broken.zip");
  await propose(ctx, await addPack(ctx, "Castle"), await licenseIdOf(ctx, "mit"));
  await setPackStatus(ctx, await addPack(ctx, "Cave"), "analyzed");
  return site;
}

test("AC-U36 AC-U7 work is shown in groups, and the number counts it", TEST_TIMEOUT, async (t) => {
  const site = await openWithWork(t);
  const page = await site.open("/inbox");
  await page.getByText("6 things need you.").waitFor();
  await page.getByRole("link", { name: "Inbox 6", exact: true }).waitFor();
  const groups = {
    Licenses: [
      "Confirm MIT License",
      /^Choose a license for 2 packs without a vendor$/,
      "Save a copy of MIT License",
    ],
    Imports: [
      "forest_v2.zip may be an update of Forest V 1",
      "broken.zip could not be imported",
      "The sidecar of forest_v1.zip cannot be used",
    ],
    "When You Have Time": ["Check names and tags"],
  };
  for (const [name, titles] of Object.entries(groups)) {
    const items = page.getByRole("list", { name, exact: true }).getByRole("listitem");
    const shown = await items.getByRole("heading", { level: 3 }).allTextContents();
    assert.equal(shown.length, titles.length, name);
    for (const [index, title] of titles.entries()) {
      if (typeof title === "string") assert.equal(shown[index], title);
      else assert.match(shown[index] ?? "", title);
      const actions = items.nth(index).locator(".acts > *");
      assert.ok([1, 2].includes(await actions.count()), `${shown[index]} has one or two actions.`);
      assert.equal(await items.nth(index).locator(".acts > .act").count(), 1);
    }
  }
  assert.deepEqual(await page.getByRole("heading", { level: 2 }).allTextContents(), [
    ...Object.keys(groups),
    "Recent Activity",
  ]);
  await itemOf(page, "Check names").getByRole("link", { name: "Browse Packs" }).click();
  await page.waitForURL("**/?status=analyzed");
});

test("AC-U36 an Inbox without work says so", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/inbox");
  await page.getByText("Nothing needs you.").waitFor();
  assert.deepEqual(await page.getByRole("heading", { level: 2 }).allTextContents(), [
    "Recent Activity",
  ]);
  await page.getByText("Nothing was imported yet.").waitFor();
});

test(
  "AC-U6 packs that share a license are one item until it is confirmed",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const mit = await licenseIdOf(ctx, "mit");
    const packs = [await addPack(ctx, "Castle"), await addPack(ctx, "Cave")];
    for (const id of packs) await propose(ctx, id, mit);
    const page = await site.open("/inbox");
    const item = itemOf(page, "Confirm MIT License");
    await item.getByText("not confirmed for 2 packs").waitFor();
    await item.getByText("Copy missing").waitFor();
    for (const term of ["Allows Commercial Use", "Requires Attribution", "Allows AI Training"]) {
      await item.getByText(term).waitFor();
    }
    assert.equal(await heading(page, /^Confirm /).count(), 1);

    await item.getByRole("link", { name: "Review License" }).click();
    await page.waitForURL(`**/licenses/${mit}`);
    await confirmShown(ctx, mit, packs);
    await poll(page);
    await page.goBack();
    await heading(page, "Save a copy of MIT License").waitFor();
    await item.waitFor({ state: "detached" });
    await page.goto("/");
    await page.getByText("Castle").first().waitFor();
    assert.equal(await page.getByText("Not confirmed").count(), 0);
  },
);

test(
  "AC-U8 a dismissed failure comes back when the import fails again",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await dropBroken(site, "broken.zip");
    const page = await site.open("/inbox");
    const item = itemOf(page, "broken.zip could not be imported");
    await button(item, "Dismiss").click();
    await item.waitFor({ state: "detached" });
    await told(page, "broken.zip was dismissed.").waitFor();
    await page.reload();
    await page.getByText("Nothing needs you.").waitFor();

    await dropBroken(site, "broken.zip", "still no zip");
    await poll(page);
    await item.waitFor();
    await button(item, "Try Again").click();
    await told(page, "broken.zip is tried again.").waitFor();
    await site.output.waitForCount(/^Failed → /, 3);
    await poll(page);
    await item.waitFor();
  },
);

test("AC-U36 an import that fails appears without a reload", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/inbox");
  await page.getByText("Nothing needs you.").waitFor();
  await dropBroken(site, "broken.zip");
  await poll(page);
  await itemOf(page, "broken.zip could not be imported").waitFor();
  await page.getByText("1 thing needs you.").waitFor();
  assert.equal(await button(page, "Show Changes").count(), 0);
});

test("AC-L12 a page that refused asks for the text with the address", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  await propose(ctx, await addPack(ctx, "Castle"), mit);
  const reason = "The site does not let Satchel read it (403).";
  const { readPage } = fakeReader(() => new PageRefusedError(reason));
  const job = createLicenseCopyHandler(ctx, readPage);
  await job({ licenseId: mit, isRequested: true }, { attempts: 1 });

  const page = await site.open("/inbox");
  const item = itemOf(page, "Save a copy of MIT License");
  await item.getByText(reason).waitFor();
  const { url } = await ctx.db
    .selectFrom("licenses")
    .select("url")
    .where("id", "=", mit)
    .executeTakeFirstOrThrow();
  const address = item.getByRole("link", { name: url ?? "" });
  assert.equal(await address.getAttribute("href"), url);
  assert.equal(await address.getAttribute("rel"), "noreferrer");
  await item.getByRole("link", { name: "Add Copy" }).click();
  await page.waitForURL(`**/licenses/${mit}`);
});

test("AC-U37 choosing a license leaves out packs that were unchecked", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const name of ["Castle", "Cave", "Desert"]) await addFrom(site, name, "Example Vendor");
  await addFrom(site, "Forest", "Another Vendor");
  const page = await site.open("/inbox");
  const item = itemOf(page, "Choose a license for 3 packs by Example Vendor");
  await button(item, "Choose License").click();
  assert.equal(await item.getByRole("checkbox", { checked: true }).count(), 3);
  await item.getByLabel("Cave").uncheck();
  // One that comes now was not seen when the packs were selected.
  await addFrom(site, "Dungeon", "Example Vendor");
  await site.add("harbor.zip", { "a.dat": "a" });
  await poll(page);
  const renamed = itemOf(page, "Choose a license for 4 packs by Example Vendor");
  assert.equal(await renamed.getByLabel("Dungeon").isChecked(), false);
  await renamed.getByLabel("License", { exact: true }).selectOption({ label: "MIT License" });
  await button(renamed, "Choose for 2 Packs").click();
  await told(page, "MIT License was chosen for 2 packs.").waitFor();

  const rest = itemOf(page, "Choose a license for 2 packs by Example Vendor");
  await rest.waitFor();
  await button(rest, "Choose License").click();
  assert.deepEqual(await rest.locator("li").allTextContents(), ["Cave", "Dungeon"]);
  await itemOf(page, "Choose a license for Forest").waitFor();
  await itemOf(page, "Confirm MIT License").getByText("not confirmed for 2 packs").waitFor();
});

test("AC-U37 a new license is made once and what was typed stays", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox", { expected: [...REFUSED, /500 \(/, /ERR_FAILED/] });
  const item = itemOf(page, "Choose a license for Castle");
  await button(item, "Choose License").click();
  await item.getByLabel("License", { exact: true }).selectOption({ label: "New License" });
  await item.getByLabel("Name").fill("MIT License");
  await item.getByLabel("Address").fill("https://example.com/license");
  const choose = button(item, "Choose for 1 Pack");
  await choose.click();
  await item
    .getByRole("alert")
    .getByText(/already means the license/)
    .waitFor();
  assert.equal(await item.getByLabel("Name").inputValue(), "MIT License");

  // The license is made, and then giving it to the pack fails.
  await page.route("**/api/v1/packs/license", (route) => route.abort());
  await item.getByLabel("Name").fill("Example License");
  await choose.click();
  await item.getByRole("alert").getByText("Satchel cannot be reached.").waitFor();
  await page.unroute("**/api/v1/packs/license");
  await choose.click();
  await told(page, "Example License was chosen for 1 pack.").waitFor();
  await item.waitFor({ state: "detached" });
  const made = await site.ctx.db
    .selectFrom("licenses")
    .select(["name", "url"])
    .where("name", "like", "Example%")
    .execute();
  assert.deepEqual(made, [{ name: "Example License", url: "https://example.com/license" }]);
});

test("AC-U37 a pack that got a license meanwhile keeps it", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addFrom(site, "Castle");
  await addFrom(site, "Cave");
  const page = await site.open("/inbox");
  const item = itemOf(page, /^Choose a license for/);
  await button(item, "Choose License").click();
  await item.getByLabel("License", { exact: true }).selectOption({ label: "MIT License" });
  await freezeActivity(page);
  const other = await licenseIdOf(ctx, "cc0-1.0");
  await assignLicense(ctx, [castle], other, NO_PAGES);
  await button(item, "Choose for 2 Packs").click();
  await item
    .getByRole("alert")
    .getByText(/got a license meanwhile/)
    .waitFor();
  const packs = () => ctx.db.selectFrom("packs").select("license_id").orderBy("name").execute();
  assert.deepEqual(await packs(), [{ license_id: other }, { license_id: null }]);
  assert.deepEqual(await item.locator("li").allTextContents(), ["Cave"]);

  // All of it is settled elsewhere, and the form stays until it is closed.
  await item.getByLabel("License", { exact: true }).selectOption({ label: "New License" });
  await item.getByLabel("Name").fill("Example License");
  const rows = await ctx.db.selectFrom("packs").select("id").where("name", "=", "Cave").execute();
  await assignLicense(
    ctx,
    rows.map(({ id }) => id),
    other,
    NO_PAGES,
  );
  await page.unroute("**/api/v1/activity");
  await poll(page);
  await item.getByText("All of these packs have a license now.").waitFor();
  assert.equal(await item.getByLabel("Name").inputValue(), "Example License");
  assert.equal(await button(item, /^Choose for/).isDisabled(), true);
  await button(item, "Cancel").click();
  await item.waitFor({ state: "detached" });
});

test("AC-U38 a held archive says how much of it is the same", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addHeld(site, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
  const page = await site.open("/inbox");
  const item = itemOf(page, "forest_v2.zip may be an update of Forest");
  await item.getByText("2 of 3 files are the same.").waitFor();
  const show = async (files: number | null, same: number | null) => {
    await site.ctx.db
      .updateTable("archives")
      .set({ held_files: files, held_same_files: same })
      .where("state", "=", "held")
      .execute();
    await page.reload();
    await item.waitFor();
    return (await item.textContent()) ?? "";
  };
  const byName = await show(3, 0);
  assert.match(byName, /because of its name/);
  assert.doesNotMatch(byName, /0 of 3/);
  assert.doesNotMatch(await show(null, null), /files|name/);

  await button(item, "Import Separately").click();
  await told(page, "forest_v2.zip is imported separately.").waitFor();
  await site.output.waitFor(/^Imported → forest_v2\.zip/);
  assert.equal(await item.count(), 0);
});

test("AC-U38 a held archive can be ignored", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addHeld(site, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
  const page = await site.open("/inbox");
  await button(itemOf(page, /^forest_v2/), "Ignore").click();
  await told(page, "forest_v2.zip is ignored.").waitFor();
  assert.equal(await itemOf(page, /^forest_v2/).count(), 0);
  const { state } = await site.ctx.db
    .selectFrom("archives")
    .select("state")
    .where("path", "=", "forest_v2.zip")
    .executeTakeFirstOrThrow();
  assert.equal(state, "ignored");
});

test("AC-U39 an item that was settled or changed elsewhere says so", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await dropBroken(site, "broken.zip");
  const page = await site.open("/inbox", { expected: REFUSED });
  const item = itemOf(page, "broken.zip could not be imported");
  await item.waitFor();
  await freezeActivity(page);
  // It failed again, so this is another occurrence.
  const later = new Date(Date.now() + 60_000).toISOString();
  await site.ctx.db.updateTable("archives").set({ failed_at: later }).execute();
  await button(item, "Dismiss").click();
  await told(page, "broken.zip changed meanwhile, so nothing was done.").waitFor();
  assert.ok(await item.isVisible());

  await site.ctx.db.updateTable("archives").set({ state: "ignored" }).execute();
  await button(item, "Try Again").click();
  await told(page, "broken.zip was settled elsewhere meanwhile, so nothing was done.").waitFor();
  assert.equal(await item.count(), 0);
  await page.getByText("Nothing needs you.").waitFor();
  assert.doesNotMatch((await page.getByRole("main").textContent()) ?? "", /\w{26}/);
});

test("AC-U39 any other refusal is told at the item, which stays", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await dropBroken(site, "broken.zip");
  const page = await site.open("/inbox", { expected: [/ERR_FAILED/] });
  const item = itemOf(page, "broken.zip could not be imported");
  await page.route("**/inbox/dismissals", (route) => route.abort());
  await button(item, "Dismiss").click();
  await item.getByRole("alert").getByText("Satchel cannot be reached.").waitFor();
  await page.unroute("**/inbox/dismissals");
  await button(item, "Dismiss").click();
  await told(page, "broken.zip was dismissed.").waitFor();
});

test(
  "a changed sidecar is applied, and that of a held archive is only dismissed",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await drop(site, "castle.zip.satchel.json", JSON.stringify(sidecarJson({ name: "Castle" })));
    await site.add("castle.zip", { "a.dat": "castle" });
    await drop(site, "forest_v2.zip.satchel.json", "not JSON");
    await addHeld(site, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
    const changed = JSON.stringify(sidecarJson({ name: "Old Castle" }));
    const page = await site.open("/inbox");
    const held = itemOf(page, "The sidecar of forest_v2.zip cannot be used");
    await held.waitFor();
    assert.deepEqual(await held.locator(".acts > *").allTextContents(), ["Dismiss"]);

    await drop(site, "castle.zip.satchel.json", changed);
    const item = itemOf(page, "The sidecar of castle.zip changed");
    // Nothing is printed when a scan lists a sidecar, so the page is asked until it is there.
    while ((await item.count()) === 0) {
      await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
    }
    await button(item, "Apply Sidecar").click();
    await told(page, "The sidecar of castle.zip is applied.").waitFor();
    await site.output.waitFor(/^Sidecar applied → castle\.zip/);
    await poll(page);
    await item.waitFor({ state: "detached" });
    await button(held, "Dismiss").click();
    await told(page, "The sidecar of forest_v2.zip was dismissed.").waitFor();
  },
);

test("AC-U40 the activity shows work and how the last imports ended", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await site.add("castle.zip", { "Wall.dat": "a", "Door.dat": "b" });
  await dropBroken(site, "broken.zip");
  const page = await site.open("/inbox");
  const activity = page.getByRole("region", { name: "Recent Activity" });
  await activity.getByText("2 assets, no warnings").waitFor();
  await activity.getByText("broken.zip could not be imported").waitFor();
  assert.equal(await activity.getByText(/waiting/).count(), 0);

  const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const startedAt = new Date(Date.now() - 125_000).toISOString();
  await freezeActivity(page, (now) => ({
    ...now,
    waiting: 1200,
    running: [
      { id, type: "import-archive", archive: { id, path: "harbor.zip" }, startedAt },
      { id: id.replace("0", "1"), type: "save-license-copy", archive: null, startedAt },
    ],
    imports: now.imports.map((entry) =>
      entry.state === "imported"
        ? { ...entry, warnings: ["<b>Wall.dat</b> is empty."], warningCount: 21 }
        : entry,
    ),
  }));
  await poll(page);
  await activity.getByText("Importing harbor.zip").waitFor();
  await activity.getByText("Reading a license page").waitFor();
  assert.equal(await activity.getByText("for 2 minutes").count(), 2);
  await activity.getByText("1,200 more are waiting.").waitFor();
  const warnings = button(activity, "21 warnings");
  assert.equal(await activity.getByText("is empty.").isVisible(), false);
  await warnings.click();
  await activity.getByText("<b>Wall.dat</b> is empty.").waitFor();
  await activity.getByText(/and 20 more\. .*satchel status \w{26}/).waitFor();
  assert.equal(await warnings.getAttribute("aria-expanded"), "true");
  await activity.getByRole("link", { name: "Castle" }).click();
  await page.waitForURL("**/packs/*");
});

test("AC-U41 the keyboard goes on at the next item", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const name of ["a.zip", "b.zip", "c.zip"]) await dropBroken(site, name, `no zip ${name}`);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox");
  const focused = page.locator(":focus");
  const press = async (key: string) => page.keyboard.press(key);
  await button(itemOf(page, /^a\.zip/), "Dismiss").focus();
  await press("Enter");
  await told(page, "a.zip was dismissed.").waitFor();
  await focused.filter({ has: heading(page, /^b\.zip/) }).waitFor();
  await press("Tab");
  assert.equal(await focused.textContent(), "Try Again");
  await press("Tab");
  await press("Enter");
  await focused.filter({ has: heading(page, /^c\.zip/) }).waitFor();
  await button(itemOf(page, /^c\.zip/), "Dismiss").focus();
  await press("Enter");
  // Nothing follows in this group.
  await page.locator("main:focus").waitFor();

  const item = itemOf(page, "Choose a license for Castle");
  await button(item, "Choose License").focus();
  await press("Enter");
  await press("Tab");
  assert.equal(await focused.getAttribute("type"), "checkbox");
  await press("Tab");
  await focused.selectOption({ label: "MIT License" });
  await press("Tab");
  assert.equal(await focused.textContent(), "Choose for 1 Pack");
  await press("Enter");
  await told(page, "MIT License was chosen for 1 pack.").waitFor();
  await page.locator("main li:focus, main:focus").waitFor();
});

test("names from outside stay text and inside their box", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const names = [`<img src=x onerror=alert(1)>${LONG}`, `שלום ${LONG}`, "y".repeat(300)];
  for (const name of names) await addFrom(site, name, name);
  const page = await site.open("/inbox", { viewport: { width: 390, height: 800 } });
  for (const name of names) {
    const item = itemOf(page, name);
    await button(item, "Choose License").click();
    await item.getByLabel(name).waitFor();
  }
  assert.equal(await page.getByRole("main").locator("img").count(), 0);
  const overflow =
    "(() => { const m = document.querySelector('main'); return m.scrollWidth - m.clientWidth; })()";
  assert.equal(await page.evaluate(overflow), 0);
});
