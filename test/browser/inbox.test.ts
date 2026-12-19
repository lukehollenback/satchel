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
import { deferred } from "../support/deferred.ts";
import { NO_PREVIEW, waitForPacks } from "../support/library-page.ts";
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
    const page = await site.open("/inbox", { expected: [NO_PREVIEW] });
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
    await waitForPacks(page, ["Castle", "Cave"]);
    // The filters name this state too.
    const shelves = page.getByRole("list", { name: "Packs" });
    assert.equal(await shelves.getByText("Not confirmed").count(), 0);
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
    await told(page, "broken.zip will be tried again.").waitFor();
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
    .getByText(/no longer wait for a license, so nothing was chosen/)
    .waitFor();
  const packs = () => ctx.db.selectFrom("packs").select("license_id").orderBy("name").execute();
  assert.deepEqual(await packs(), [{ license_id: other }, { license_id: null }]);
  // The refusal is told at once, and the list is read again after it.
  await item.locator("li", { hasText: "Castle" }).waitFor({ state: "detached" });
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
  await item.getByText("None of these packs waits for a license here any more.").waitFor();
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
  assert.match(await show(3, 1), /1 of 3 files is the same\./);
  const byName = await show(3, 0);
  assert.match(byName, /because of its name/);
  assert.doesNotMatch(byName, /0 of 3/);
  assert.doesNotMatch(await show(null, null), /files|name/);

  await button(item, "Import Separately").click();
  await told(page, "forest_v2.zip will be imported separately.").waitFor();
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
    await told(page, "The sidecar of castle.zip will be applied.").waitFor();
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
  await page
    .locator("li:focus")
    .filter({ has: heading(page, /^b\.zip/) })
    .waitFor();
  await press("Tab");
  assert.equal(await focused.textContent(), "Try Again");
  await press("Tab");
  await press("Enter");
  await page
    .locator("li:focus")
    .filter({ has: heading(page, /^c\.zip/) })
    .waitFor();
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

/** Lets a request wait until the test says how it ends. */
async function hold(page: Page, url: string) {
  const arrived = deferred();
  const released = deferred();
  await page.route(url, async (route) => {
    arrived.resolve();
    await released.promise;
    await route.fallback();
  });
  return { arrived: arrived.promise, release: released.resolve };
}

/** Two clicks before the page can render anything. */
const clickTwice = (target: Locator) =>
  target.evaluate((element: unknown) => {
    const clicked = element as { click: () => void };
    clicked.click();
    clicked.click();
  });

/** Counts what the page sends to change something. */
function countChanges(page: Page): string[] {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") sent.push(new URL(request.url()).pathname);
  });
  return sent;
}

async function openChoice(page: Page, title: string | RegExp, license: string): Promise<Locator> {
  const item = itemOf(page, title);
  await button(item, "Choose License").click();
  await item.getByLabel("License", { exact: true }).selectOption({ label: license });
  return item;
}

test("AC-U60 what one page settled is not done over by another", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await drop(site, "forest_v1.zip.satchel.json", "not JSON");
  await addHeld(site, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
  await dropBroken(site, "broken.zip");
  const rows = () =>
    site.ctx.db.selectFrom("archives").select(["path", "state"]).orderBy("path").execute();
  // Three that were opened before, because a page shows the new state after the first refusal.
  const openLate = async (): Promise<Page> => {
    const page = await site.open("/inbox", { expected: REFUSED });
    await itemOf(page, /^forest_v2/).waitFor();
    await freezeActivity(page);
    return page;
  };
  const [late, later, latest] = [await openLate(), await openLate(), await openLate()];

  const first = await site.open("/inbox");
  await button(itemOf(first, /^forest_v2/), "Ignore").click();
  await told(first, "forest_v2.zip is ignored.").waitFor();
  for (const title of [/^broken/, /^The sidecar of forest_v1/]) {
    const item = itemOf(first, title);
    await button(item, "Dismiss").click();
    await item.waitFor({ state: "detached" });
  }
  const before = await rows();
  const isForest = { name: /^forest_v2/, action: "Import Separately", page: late };
  const isBroken = { name: /^broken/, action: "Try Again", page: later };
  const isSidecar = { name: /^The sidecar of forest_v1/, action: "Try Again", page: latest };
  for (const { name, action, page } of [isForest, isBroken, isSidecar]) {
    await button(itemOf(page, name), action).click();
    await told(page, /was settled elsewhere meanwhile, so nothing was done\./).waitFor();
    assert.deepEqual(await rows(), before);
  }
});

test("AC-U61 a license that was confirmed in the last moment stays", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addFrom(site, "Castle");
  const mit = await licenseIdOf(ctx, "mit");
  const page = await site.open("/inbox", { expected: REFUSED });
  const item = await openChoice(page, /^Choose a license for/, "New License");
  await item.getByLabel("Name").fill("Example License");
  // After the page looked, and before its request arrives.
  const request = await hold(page, "**/api/v1/packs/license");
  await button(item, "Choose for 1 Pack").click();
  await request.arrived;
  await assignLicense(ctx, [castle], mit, NO_PAGES);
  await confirmShown(ctx, mit, [castle]);
  request.release();
  await item
    .getByRole("alert")
    .getByText(/so nothing was chosen/)
    .waitFor();
  const pack = ctx.db.selectFrom("packs").select(["license_id", "license_state"]);
  assert.deepEqual(await pack.execute(), [{ license_id: mit, license_state: "confirmed" }]);
});

test("AC-U62 the time of a running job goes on by itself", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/inbox");
  const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const startedAt = new Date().toISOString();
  const archive = { id, path: "harbor.zip" };
  await freezeActivity(page, (now) => ({
    ...now,
    running: [{ id, type: "import-archive", archive, startedAt }],
  }));
  await poll(page);
  await page.getByText("just started").waitFor();
  await page.clock.fastForward(61_000);
  await page.getByText("for 1 minute", { exact: true }).waitFor();
  await page.clock.fastForward(120_000);
  await page.getByText("for 3 minutes").waitFor();
});

test("AC-U63 a choice that is cancelled in time changes nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox", { expected: [/ERR_FAILED/] });
  const changes = countChanges(page);
  const item = await openChoice(page, "Choose a license for Castle", "MIT License");
  const look = await hold(page, "**/api/v1/inbox");
  await button(item, "Choose for 1 Pack").click();
  await look.arrived;
  const looked = page.waitForResponse("**/api/v1/inbox");
  await button(item, "Cancel").click();
  look.release();
  await looked;
  await page.unroute("**/api/v1/inbox");
  await button(item, "Choose License").waitFor();
  // Another round trip of the page, after which the cancelled one would have been sent.
  await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
  assert.deepEqual(changes, []);

  // Once it is on its way it is too late, and what became of it is told.
  await openChoice(page, "Choose a license for Castle", "MIT License");
  await page.route("**/api/v1/packs/license", (route) => route.abort());
  const change = await hold(page, "**/api/v1/packs/license");
  await button(item, "Choose for 1 Pack").click();
  await change.arrived;
  const cancel = button(item, "Cancel");
  await item.locator('button[aria-disabled="true"]', { hasText: "Cancel" }).waitFor();
  await cancel.click({ force: true });
  assert.equal(await cancel.count(), 1, "The form is still open.");
  change.release();
  await item.getByRole("alert").getByText("Satchel cannot be reached.").waitFor();
  assert.deepEqual(changes, ["/api/v1/packs/license"]);
  await cancel.click();
  await button(item, "Choose License").waitFor();
});

test("AC-U63 a session that ends after a license was added says so", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox", { expected: [/401 \(Unauthorized\)/] });
  const item = await openChoice(page, "Choose a license for Castle", "New License");
  await item.getByLabel("Name").fill("Example License");
  const error = { code: "login_required", message: "Log in to use Satchel." };
  await page.route("**/api/v1/packs/license", (route) =>
    route.fulfill({ status: 401, json: { error } }),
  );
  await button(item, "Choose for 1 Pack").click();
  await page.getByText(/the license was added and no pack got it/).waitFor();
  assert.equal(await page.getByText(/nothing was done/).count(), 0);
});

test("AC-U64 two clicks at once are one", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await dropBroken(site, "broken.zip");
  await addFrom(site, "Castle");
  const page = await site.open("/inbox");
  const changes = countChanges(page);
  await clickTwice(button(itemOf(page, /^broken/), "Dismiss"));
  await told(page, "broken.zip was dismissed.").waitFor();
  const item = await openChoice(page, "Choose a license for Castle", "MIT License");
  await clickTwice(button(item, "Choose for 1 Pack"));
  await told(page, "MIT License was chosen for 1 pack.").waitFor();
  assert.deepEqual(changes, ["/api/v1/inbox/dismissals", "/api/v1/packs/license"]);
});

test("AC-U150 Enter on a pack does not choose a license", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const name of ["Castle", "Cave"]) await addFrom(site, name, "Example Vendor");
  const page = await site.open("/inbox");
  const changes = countChanges(page);
  const item = await openChoice(page, /^Choose a license for/, "MIT License");
  await item.getByLabel("Cave").press("Enter");
  await item.getByLabel("Cave").uncheck();
  await item.getByLabel("License", { exact: true }).selectOption({ label: "New License" });
  await item.getByLabel("Name").fill("Example License");
  await item.getByLabel("Name").press("Enter");
  await told(page, "Example License was chosen for 1 pack.").waitFor();
  assert.deepEqual(changes, ["/api/v1/licenses", "/api/v1/packs/license"]);
});

const openPage = async (page: Page, name: "Inbox" | "Licenses"): Promise<void> => {
  await page
    .getByRole("navigation")
    .getByRole("link", { name: new RegExp(`^${name}`) })
    .click();
  await heading(page, name, 1).waitFor();
};

test("AC-U152 a choice stays after a look at another page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const vendor = "Example Vendor";
  for (const name of ["Castle", "Cave", "Desert"]) await addFrom(site, name, vendor);
  const page = await site.open("/inbox");
  const item = await openChoice(page, /by Example Vendor$/, "New License");
  await item.getByLabel("Cave").uncheck();
  await item.getByLabel("Name").fill("Example License");
  await item.getByLabel("Address").fill("https://example.com/license");

  await openPage(page, "Licenses");
  // One that comes now was not seen when the packs were selected.
  await addFrom(site, "Dungeon", vendor);
  await site.add("harbor.zip", { "a.dat": "a" });
  await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
  await openPage(page, "Inbox");
  await heading(page, "Choose a license for 4 packs by Example Vendor").waitFor();
  await item.getByLabel("Name").waitFor();
  assert.equal(await item.getByLabel("Name").inputValue(), "Example License");
  assert.equal(await item.getByLabel("Address").inputValue(), "https://example.com/license");
  const selected = await Promise.all(
    ["Castle", "Cave", "Desert", "Dungeon"].map((name) => item.getByLabel(name).isChecked()),
  );
  assert.deepEqual(selected, [true, false, true, false]);

  // All of it is settled elsewhere, and it stays until it is closed.
  await openPage(page, "Licenses");
  const packs = await ctx.db
    .selectFrom("packs")
    .select("id")
    .where("vendor", "=", vendor)
    .execute();
  const ids = packs.map(({ id }) => id);
  await assignLicense(ctx, ids, await licenseIdOf(ctx, "mit"), NO_PAGES);
  await poll(page);
  await openPage(page, "Inbox");
  await item.getByText("None of these packs waits for a license here any more.").waitFor();
  assert.equal(await item.getByLabel("Name").inputValue(), "Example License");
  await button(item, "Cancel").click();
  await item.waitFor({ state: "detached" });
});

test("AC-U152 a choice that is being sent goes on elsewhere", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox", { expected: [/ERR_FAILED/] });
  const changes = countChanges(page);
  const item = await openChoice(page, "Choose a license for Castle", "MIT License");
  const url = "**/api/v1/packs/license";
  await page.route(url, (route) => route.abort());
  const failing = await hold(page, url);
  const choose = button(item, "Choose for 1 Pack");
  await choose.click();
  await failing.arrived;
  await openPage(page, "Licenses");
  await openPage(page, "Inbox");
  // It is still under way, so it is neither closed nor sent again (AC-U63, AC-U64).
  await item.locator('button[aria-disabled="true"]', { hasText: "Cancel" }).waitFor();
  await button(item, "Cancel").click({ force: true });
  await choose.click({ force: true });
  failing.release();
  await item.getByRole("alert").getByText("Satchel cannot be reached.").waitFor();
  assert.deepEqual(changes, ["/api/v1/packs/license"]);

  // One that is closed stays closed.
  await button(item, "Cancel").click();
  await openPage(page, "Licenses");
  await openPage(page, "Inbox");
  await button(item, "Choose License").waitFor();
  assert.equal(await choose.count(), 0);

  // What is done while the person is elsewhere is over.
  await page.unroute(url);
  await openChoice(page, "Choose a license for Castle", "MIT License");
  const working = await hold(page, url);
  await choose.click();
  await working.arrived;
  await openPage(page, "Licenses");
  working.release();
  await page
    .getByRole("listitem")
    .filter({ hasText: "MIT License" })
    .getByText(/^1 pack/)
    .waitFor();
  await openPage(page, "Inbox");
  await itemOf(page, "Confirm MIT License").waitFor();
  assert.equal(await item.count(), 0);
});

test("AC-U152 a logout clears what was chosen", TEST_TIMEOUT, async (t) => {
  const password = "correct horse";
  const site = await openSite(t, { env: { UI_PASSWORD: password } });
  await addFrom(site, "Castle");
  const page = await site.open("/inbox", {
    expected: [/401 \(Unauthorized\)/, NO_PREVIEW],
  });
  const logIn = async () => {
    await page.getByLabel("Password").fill(password);
    await button(page, "Log In").click();
  };
  await logIn();
  const item = await openChoice(page, "Choose a license for Castle", "New License");
  await item.getByLabel("Name").fill("Example License");
  await openPage(page, "Licenses");
  await button(page, "Log Out").click();
  await logIn();
  await openPage(page, "Inbox");
  await button(item, "Choose License").waitFor();
  assert.equal(await item.getByLabel("Name").count(), 0);
});

test("AC-U41 the focus goes on in the next group", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await propose(ctx, await addPack(ctx, "Castle"), await licenseIdOf(ctx, "mit"));
  await dropBroken(site, "broken.zip");
  const page = await site.open("/inbox");
  // The last one of the licenses.
  await button(itemOf(page, "Save a copy of MIT License"), "Dismiss").click();
  await page
    .locator("li:focus")
    .filter({ has: heading(page, /^broken\.zip/) })
    .waitFor();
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
