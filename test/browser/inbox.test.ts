import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { type Activity, activitySchema } from "../../src/api/contract.ts";
import { createLicenseCopyHandler } from "../../src/licenses/copy-job.ts";
import { PageRefusedError } from "../../src/licenses/read-page.ts";
import { assignLicense } from "../../src/query/license-admin.ts";
import { assignPackGroup } from "../../src/query/pack-groups.ts";
import { setPackStatus } from "../../src/query/packs.ts";
import { openSite, type Site } from "../support/browser.ts";
import {
  button,
  clickTwice,
  countChanges,
  drop,
  heading,
  hold,
  itemOf,
  poll,
  told,
} from "../support/inbox-page.ts";
import {
  boxOf,
  isAlone,
  NO_PREVIEW,
  packPanelOf,
  panelOf,
  waitForPacks,
} from "../support/library-page.ts";
import { fakeReader } from "../support/license-copies.ts";
import { addPack, confirmShown, licenseIdOf, propose } from "../support/licenses.ts";
import { arrive } from "../support/serving.ts";
import { sidecarJson } from "../support/sidecars.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const REFUSED = [/409 \(Conflict\)/];
const NO_PAGES = { licenseFetch: false };
const LONG = "x".repeat(240);

/** One of the kinds of subjects above the list. */
const segment = (page: Page, name: string | RegExp) =>
  page.getByRole("group", { name: "Subject" }).getByRole("button", { name });
const NOTHING = "Nothing to Do";
/** Whether a text has less room than it needs. */
const isCut = (text: Locator) =>
  text.evaluate((element: unknown) => {
    const { scrollWidth, clientWidth } = element as Record<"scrollWidth" | "clientWidth", number>;
    return scrollWidth > clientWidth;
  });

/** Each letter of a name can be read inside of what it belongs to. */
async function assertWhole(name: Locator, within: Locator): Promise<void> {
  for (const part of [name, ...(await name.locator("*").all())]) {
    assert.equal(await isCut(part), false, "Nothing of it is cut.");
  }
  const [box, room] = [await boxOf(name), await boxOf(within)];
  assert.ok(box.width > 0 && box.x >= room.x && box.x + box.width <= room.x + room.width);
  assert.ok(box.y >= room.y && box.y + box.height <= room.y + room.height);
}

/** The lines of a name as a person sees them. */
const linesOf = (name: Locator): Promise<string[]> =>
  name.evaluate((element: unknown) => {
    interface Text {
      readonly data: string;
    }
    interface Parent {
      readonly childNodes: Iterable<Text | Parent>;
      readonly ownerDocument: {
        createRange(): {
          setStart(text: Text, at: number): void;
          setEnd(text: Text, at: number): void;
          getBoundingClientRect(): { readonly top: number };
        };
      };
    }
    const { ownerDocument } = element as Parent;
    const lines = new Map<number, string>();
    const read = (parent: Parent): void => {
      for (const node of parent.childNodes) {
        if (!("data" in node)) {
          read(node);
          continue;
        }
        for (let at = 0; at < node.data.length; at += 1) {
          const range = ownerDocument.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + 1);
          const { top } = range.getBoundingClientRect();
          lines.set(top, `${lines.get(top) ?? ""}${node.data[at]}`);
        }
      }
    };
    read(element as Parent);
    return [...lines.values()];
  });

async function dropBroken(site: Site, name: string, content = "no zip"): Promise<void> {
  const ended = new RegExp(`^Failed → .*${name.replace(/\W/g, "\\$&")}`);
  const before = site.output.matching(ended).length;
  await drop(site, name, content);
  await site.output.waitForCount(ended, before + 1);
}

/** Gives a pack without a license, and a vendor when there is one. */
async function addFrom(site: Site, name: string, vendor: string | null = null): Promise<string> {
  const id = await addPack(site.ctx, name);
  await assignPackGroup(site.ctx, "vendor", id, vendor);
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

/** What a notice says, part by part, and the words on its actions. */
async function readNotice(notice: Locator): Promise<readonly string[]> {
  const texts = (selector: string) => notice.locator(selector).allTextContents();
  const [title, subject, fact, actions] = await Promise.all([
    texts("h2"),
    texts(".notice-facts > .chip"),
    texts(".fact"),
    texts(".notice-acts > *"),
  ]);
  return [...title, ...subject, ...fact, actions.join(", ")];
}

test(
  "AC-U36 AC-U7 the work is one list in the order of the spec, and its number counts it",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openWithWork(t);
    const page = await site.open("/inbox");
    await page.getByRole("link", { name: "Inbox 7", exact: true }).waitFor();
    const list = page.getByRole("list", { name: "Notices" });
    await list.locator("> li").nth(6).waitFor();
    const notices = await list.locator("> li").all();
    const shown = await Promise.all(notices.map(readNotice));
    const withoutReasons = shown.map((texts) =>
      /^(Import Failed|Sidecar Not Valid)$/.test(texts[0] ?? "")
        ? [...texts.slice(0, 2), ...texts.slice(-1)]
        : texts,
    );
    assert.deepEqual(withoutReasons, [
      ["License Not Confirmed", "MIT License", "1 Pack", "Review"],
      ["No License", "2 Packs", "Choose License"],
      ["License Copy Missing", "MIT License", "Add Copy, Dismiss"],
      ["Possible Update", "Forest V 1", "forest_v2.zip2 of 3 Files Match", "Import, Ignore"],
      ["Import Failed", "broken.zip", "Retry, Dismiss"],
      ["Sidecar Not Valid", "forest_v1.zip", "Retry, Dismiss"],
      ["Not Reviewed", "Cave", "1 Pack", "Review, Dismiss"],
    ]);
    for (const notice of notices) {
      assert.ok((await notice.locator(".notice-acts > .act").count()) <= 1, "One main action.");
    }
  },
);

test("AC-U161 actions below each other end at the same edge", TEST_TIMEOUT, async (t) => {
  const site = await openWithWork(t);
  const page = await site.open("/inbox", { viewport: { width: 390, height: 844 } });
  const item = itemOf(page, "Not Reviewed");
  await item.waitFor();
  const main = await boxOf(item.locator(".notice-acts > .act"));
  const dismiss = await boxOf(button(item, "Dismiss"));
  assert.ok(dismiss.y >= main.y + main.height - 1, "It is below the main action.");
  assert.equal(Math.round(dismiss.x + dismiss.width), Math.round(main.x + main.width));
});

test("AC-U168 AC-U36 one kind of subject is chosen above the list", TEST_TIMEOUT, async (t) => {
  const site = await openWithWork(t);
  const page = await site.open("/inbox");
  const titles = () =>
    page
      .getByRole("list", { name: "Notices" })
      .getByRole("heading", { level: 2 })
      .allTextContents();
  await segment(page, "All 7").waitFor();
  // No asset has a notice, so that kind is left out.
  assert.deepEqual(
    await page.getByRole("group", { name: "Subject" }).getByRole("button").allTextContents(),
    ["All 7", "License 2", "Pack 3", "Archive 2"],
  );
  await segment(page, "Archive 2").click();
  await page.waitForURL("**/inbox?about=archive");
  assert.deepEqual(await titles(), ["Import Failed", "Sidecar Not Valid"]);
  await page.reload();
  await segment(page, "Archive 2").waitFor();
  assert.equal(await segment(page, "Archive 2").getAttribute("aria-pressed"), "true");
  assert.deepEqual(await titles(), ["Import Failed", "Sidecar Not Valid"]);
  await page.getByRole("link", { name: "Inbox 7", exact: true }).waitFor();

  // With the last one of a kind that kind is gone, and the rest of the work is shown.
  await button(itemOf(page, "Import Failed"), "Dismiss").click();
  await told(page, "broken.zip was dismissed.").waitFor();
  await button(itemOf(page, "Sidecar Not Valid"), "Dismiss").click();
  await segment(page, "All 5").waitFor();
  assert.equal(await segment(page, /^Archive/).count(), 0);
  assert.equal(await segment(page, "All 5").getAttribute("aria-pressed"), "true");
  assert.equal((await titles()).length, 5);
  await page.locator("main li:focus, main:focus").waitFor();
  await segment(page, "License 2").click();
  await page.goBack();
  await segment(page, "All 5").and(page.locator('[aria-pressed="true"]')).waitFor();
});

test("AC-U36 an Inbox without work says so", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/inbox");
  await page.getByText(NOTHING).waitFor();
  assert.deepEqual(await page.getByRole("heading", { level: 2 }).allTextContents(), [
    "Recent Activity",
  ]);
  assert.equal(await page.getByRole("group", { name: "Subject" }).count(), 0);
  await page.getByText("No Imports Yet").waitFor();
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
    const item = itemOf(page, "License Not Confirmed");
    await item.getByText("2 Packs", { exact: true }).waitFor();
    assert.equal(await item.count(), 1);

    await item.getByRole("link", { name: "Review" }).click();
    await page.waitForURL(`**/licenses/${mit}`);
    await confirmShown(ctx, mit, packs);
    await poll(page);
    await page.goBack();
    await heading(page, "License Copy Missing").waitFor();
    await item.waitFor({ state: "detached" });
    await page.goto("/");
    await waitForPacks(page, ["Castle", "Cave"]);
    // The filters name this state too.
    const shelves = page.getByRole("list", { name: "Packs" });
    assert.equal(await shelves.getByText("Not Confirmed").count(), 0);
  },
);

test(
  "AC-U8 a dismissed failure comes back when the import fails again",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await dropBroken(site, "broken.zip");
    const page = await site.open("/inbox");
    const item = itemOf(page, "Import Failed", "broken.zip");
    await button(item, "Dismiss").click();
    await item.waitFor({ state: "detached" });
    await told(page, "broken.zip was dismissed.").waitFor();
    await page.reload();
    await page.getByText(NOTHING).waitFor();

    await dropBroken(site, "broken.zip", "still no zip");
    await poll(page);
    await item.waitFor();
    await button(item, "Retry").click();
    await told(page, "broken.zip will be retried.").waitFor();
    await site.output.waitForCount(/^Failed → /, 3);
    await poll(page);
    await item.waitFor();
  },
);

test("AC-U36 an import that fails appears without a reload", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/inbox");
  await page.getByText(NOTHING).waitFor();
  await dropBroken(site, "broken.zip");
  await poll(page);
  await itemOf(page, "Import Failed", "broken.zip").waitFor();
  await segment(page, "All 1").waitFor();
  assert.equal(await button(page, "Show Changes").count(), 0);
});

test(
  "AC-L12 a page that refused says why, and leads to its address and to where the text is added",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, await addPack(ctx, "Castle"), mit);
    const reason = "The page refused with 403.";
    const { readPage } = fakeReader(() => new PageRefusedError(reason));
    const job = createLicenseCopyHandler(ctx, readPage);
    await job({ licenseId: mit, isRequested: true }, { attempts: 1 });

    const page = await site.open("/inbox");
    const item = itemOf(page, "License Copy Missing", "MIT License");
    await item.getByText(reason).waitFor();
    await item.getByRole("link", { name: "Add Copy" }).click();
    await page.waitForURL(`**/licenses/${mit}`);
    const { url } = await ctx.db
      .selectFrom("licenses")
      .select("url")
      .where("id", "=", mit)
      .executeTakeFirstOrThrow();
    assert.ok(url !== null);
    const address = page.locator(`main a[href="${url}"]`).first();
    await address.waitFor();
    assert.equal(await address.getAttribute("rel"), "noreferrer");
  },
);

test("AC-U37 choosing a license leaves out packs that were unchecked", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const name of ["Castle", "Cave", "Desert"]) await addFrom(site, name, "Example Vendor");
  await addFrom(site, "Forest", "Another Vendor");
  const page = await site.open("/inbox");
  const item = itemOf(page, "No License", "Example Vendor");
  await button(item, "Choose License").click();
  assert.equal(await item.getByRole("checkbox", { checked: true }).count(), 3);
  await item.getByLabel("Cave").uncheck();
  // One that comes now was not seen when the packs were selected.
  await addFrom(site, "Dungeon", "Example Vendor");
  await site.add("harbor.zip", { "a.dat": "a" });
  await poll(page);
  await item.getByText("4 Packs", { exact: true }).waitFor();
  assert.equal(await item.getByLabel("Dungeon").isChecked(), false);
  await item.getByLabel("License", { exact: true }).selectOption({ label: "MIT License" });
  await button(item, "Choose for 2 Packs").click();
  await told(page, "MIT License was chosen for 2 packs.").waitFor();

  await item.getByText("2 Packs", { exact: true }).waitFor();
  await button(item, "Choose License").click();
  assert.deepEqual(await item.locator("li").allTextContents(), ["Cave", "Dungeon"]);
  await itemOf(page, "No License", "Forest").waitFor();
  await itemOf(page, "License Not Confirmed", "MIT License").getByText("2 Packs").waitFor();
});

test("AC-U37 a new license is made once and what was typed stays", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox", { expected: [...REFUSED, /500 \(/, /ERR_FAILED/] });
  const item = itemOf(page, "No License");
  await button(item, "Choose License").click();
  await item.getByLabel("License", { exact: true }).selectOption({ label: "New License" });
  await item.getByLabel("Name").fill("MIT License");
  await item.getByLabel("Source", { exact: true }).fill("https://example.com/license");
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
  const item = itemOf(page, "No License");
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
  await item.getByText("None of these packs waits for a license any more.").waitFor();
  assert.equal(await item.getByLabel("Name").inputValue(), "Example License");
  assert.equal(await button(item, /^Choose for/).isDisabled(), true);
  await button(item, "Cancel").click();
  await item.waitFor({ state: "detached" });
});

test("AC-U38 two archives for one pack are told apart", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const stem = "forest_of_very_tall_and_very_old_trees";
  await site.add(`${stem}_v1.zip`, { "a.dat": "a", "b.dat": "b", "c.dat": "c" });
  await arrive(site.root, `${stem}_v2.zip`, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
  await arrive(site.root, `${stem}_v3.zip`, { "a.dat": "a", "b.dat": "new", "c.dat": "newer" });
  await site.output.waitForCount(/^Held as a possible update → /, 2);
  const page = await site.open("/inbox", { viewport: { width: 320, height: 700 } });
  const second = itemOf(page, "Possible Update", `${stem}_v2.zip`);
  const third = itemOf(page, "Possible Update", `${stem}_v3.zip`);
  await second.getByText("2 of 3 Files Match", { exact: true }).waitFor();
  const number = third.getByText("1 of 3 Files Matches", { exact: true });
  await number.waitFor();
  const packs = await Promise.all(
    [second, third].map((item) => item.getByRole("link").allTextContents()),
  );
  assert.deepEqual(packs[0], packs[1], "Both are for one pack.");
  await assertWhole(third.locator(".held-archive bdi"), third);
  assert.equal(await isCut(number), false);
  const [box, within] = [await number.boundingBox(), await third.boundingBox()];
  assert.ok(box && within && box.x + box.width <= within.x + within.width);

  await button(second, "Ignore").click();
  await told(page, `${stem}_v2.zip is ignored.`).waitFor();
  await second.waitFor({ state: "detached" });
  await third.waitFor();
});

test(
  "AC-U169 the buttons of a notice are stacked only where it is narrow",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addHeld(site, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
    const page = await site.open("/inbox", { viewport: { width: 768, height: 1024 } });
    const item = itemOf(page, "Possible Update", "forest_v2.zip");
    const boxOf = async (name: string) => {
      const box = await button(item, name).boundingBox();
      assert.ok(box && box.height >= 40, `${name} is large enough for a finger.`);
      return box;
    };
    await item.waitFor();
    const [wideIgnore, wideImport] = [await boxOf("Ignore"), await boxOf("Import")];
    assert.ok(wideIgnore.x + wideIgnore.width <= wideImport.x, "The main button is at the edge.");
    assert.equal(wideIgnore.y, wideImport.y);

    await page.setViewportSize({ width: 390, height: 844 });
    const [ignore, imports] = [await boxOf("Ignore"), await boxOf("Import")];
    assert.ok(imports.y + imports.height <= ignore.y, "The main button is the upper one.");
  },
);

test("AC-U38 a held archive says how much of it is the same", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addHeld(site, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
  const page = await site.open("/inbox");
  const item = itemOf(page, "Possible Update", "Forest V 1");
  await item.getByText("2 of 3 Files Match").waitFor();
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
  assert.match(await show(3, 1), /forest_v2\.zip1 of 3 Files Matches/);
  const byName = await show(3, 0);
  assert.match(byName, /forest_v2\.zipSame Name/);
  assert.doesNotMatch(byName, /0 of 3/);
  const alone = await show(null, null);
  assert.match(alone, /forest_v2\.zip/);
  assert.doesNotMatch(alone, /Files|Same/);

  await button(item, "Import").click();
  await told(page, "forest_v2.zip will be imported.").waitFor();
  await site.output.waitFor(/^Imported → forest_v2\.zip/);
  assert.equal(await item.count(), 0);
});

test("AC-U38 a held archive can be ignored", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addHeld(site, { "a.dat": "a", "b.dat": "b", "c.dat": "other" });
  const page = await site.open("/inbox");
  await button(itemOf(page, "Possible Update"), "Ignore").click();
  await told(page, "forest_v2.zip is ignored.").waitFor();
  assert.equal(await itemOf(page, "Possible Update").count(), 0);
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
  const item = itemOf(page, "Import Failed", "broken.zip");
  await item.waitFor();
  await freezeActivity(page);
  // It failed again, so this is another occurrence.
  const later = new Date(Date.now() + 60_000).toISOString();
  await site.ctx.db.updateTable("archives").set({ failed_at: later }).execute();
  await button(item, "Dismiss").click();
  await told(page, "broken.zip changed meanwhile, so nothing was done.").waitFor();
  assert.ok(await item.isVisible());

  await site.ctx.db.updateTable("archives").set({ state: "ignored" }).execute();
  await button(item, "Retry").click();
  await told(page, "broken.zip was settled elsewhere meanwhile, so nothing was done.").waitFor();
  assert.equal(await item.count(), 0);
  await page.getByText(NOTHING).waitFor();
  assert.doesNotMatch((await page.getByRole("main").textContent()) ?? "", /\w{26}/);
});

test("AC-U39 any other refusal is told at the item, which stays", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await dropBroken(site, "broken.zip");
  const page = await site.open("/inbox", { expected: [/ERR_FAILED/] });
  const item = itemOf(page, "Import Failed", "broken.zip");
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
    const held = itemOf(page, "Sidecar Not Valid", "forest_v2.zip");
    await held.waitFor();
    assert.deepEqual(await held.locator(".notice-acts > *").allTextContents(), ["Dismiss"]);

    await drop(site, "castle.zip.satchel.json", changed);
    const item = itemOf(page, "Sidecar Changed", "castle.zip");
    // Nothing is printed when a scan lists a sidecar, so the page is asked until it is there.
    while ((await item.count()) === 0) {
      await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
    }
    await button(item, "Apply").click();
    await told(page, "The sidecar of castle.zip will be applied.").waitFor();
    await site.output.waitFor(/^Sidecar applied → castle\.zip/);
    await poll(page);
    await item.waitFor({ state: "detached" });
    await button(held, "Dismiss").click();
    await told(page, "The sidecar of forest_v2.zip was dismissed.").waitFor();
  },
);

test("AC-U161 long names of archives are shown as a whole", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const stems = ["-of-very-tall_and_very_old_trees-with-a-river", "x".repeat(60)];
  const files = stems.flatMap((stem) => [123456, 654321].map((n) => `forest-${n}${stem}.zip`));
  for (const file of files) await dropBroken(site, file, `no zip ${file}`);
  const page = await site.open("/inbox", { viewport: { width: 320, height: 900 } });
  const entries = page.locator(".log > li");
  for (const [index, file] of files.entries()) {
    const item = itemOf(page, "Import Failed", file);
    await item.waitFor();
    for (const within of [item, entries.filter({ hasText: file })]) {
      const name = within.locator(".chip bdi");
      assert.equal(await name.textContent(), file);
      await assertWhole(name, within);
      const lines = await linesOf(name);
      assert.equal(lines.join(""), file);
      assert.ok(lines.length > 1, "It goes on in the next line.");
      // One word that is longer than a line can only go on anywhere.
      if (index < 2)
        assert.ok(
          lines.slice(0, -1).every((line) => /[-_]$/.test(line)),
          `${lines}`,
        );
    }
  }
  assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
});

test(
  "AC-U162 a notice about many packs is dismissed only in the Inbox",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const castle = await addPack(ctx, "Castle", ["Oak"]);
    const cave = await addPack(ctx, "Cave", ["Elm"]);
    for (const id of [castle, cave]) await setPackStatus(ctx, id, "analyzed");
    const { id: asset } = await ctx.db
      .selectFrom("assets")
      .select("id")
      .where("pack_id", "=", castle)
      .executeTakeFirstOrThrow();
    const actionsIn = async (within: Page | Locator, fact: string) => {
      const item = within.locator(".notice").filter({ hasText: "Not Reviewed" });
      await item.getByText(fact, { exact: true }).waitFor();
      return item.locator(".notice-acts > *").allTextContents();
    };
    const inbox = await site.open("/inbox");
    assert.deepEqual(await actionsIn(inbox, "2 Packs"), ["Review", "Dismiss"]);
    const page = await site.open(`/?packId=${castle}&asset=${asset}`, { expected: [NO_PREVIEW] });
    assert.deepEqual(await actionsIn(panelOf(page), "Castle"), ["Open"]);

    // About this pack alone, it can be dismissed here too.
    await setPackStatus(ctx, cave, "reviewed");
    await page.reload();
    assert.deepEqual(await actionsIn(panelOf(page), "Castle"), ["Open", "Dismiss"]);
  },
);

test("AC-U161 a sidecar that does not fit has the number of its paths", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const missing = ["oak.dat", "elm.dat"].map((path) => ({ name: path, files: [path] }));
  await drop(site, "forest.zip.satchel.json", JSON.stringify(sidecarJson({}, missing)));
  await site.add("forest.zip", { "a.dat": "a" });
  const page = await site.open("/inbox");
  const item = itemOf(page, "Sidecar Mismatch", "forest.zip");
  await item.getByText("2 Paths", { exact: true }).waitFor();
  assert.deepEqual(await item.locator(".notice-acts > *").allTextContents(), ["Dismiss"]);
  const paths = item.getByText(/"oak\.dat"/);
  assert.equal(await paths.isVisible(), false);
  await item.getByText("Show Paths").click();
  await paths.waitFor();
});

test("AC-U40 the activity shows work and how the last imports ended", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await site.add("castle.zip", { "Wall.dat": "a", "Door.dat": "b" });
  await dropBroken(site, "broken.zip");
  const page = await site.open("/inbox");
  const activity = page.getByRole("region", { name: "Recent Activity" });
  await activity.getByText("2 Assets").waitFor();
  await activity
    .getByRole("listitem")
    .filter({ hasText: "broken.zip" })
    .getByText("Import Failed")
    .waitFor();
  assert.equal(await activity.getByText(/Waiting/).count(), 0);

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
  const running = activity.getByRole("listitem").filter({ hasText: "harbor.zip" });
  await running.getByText("Importing", { exact: true }).waitFor();
  await activity.getByText("Reading a License Page").waitFor();
  assert.equal(await activity.getByText("2 Minutes").count(), 2);
  await activity.getByText("1,200 Waiting").waitFor();
  const warnings = button(activity, "21 Warnings");
  assert.equal(await activity.getByText("is empty.").isVisible(), false);
  await warnings.click();
  await activity.getByText("<b>Wall.dat</b> is empty.").waitFor();
  await activity.getByText(/^20 more are shown by satchel status \w{26}\.$/).waitFor();
  assert.equal(await warnings.getAttribute("aria-expanded"), "true");
  await activity.getByRole("link", { name: "Castle" }).click();
  await page.waitForURL(isAlone());
  await packPanelOf(page).waitFor();
});

test("AC-U207 the activity names restores and exports", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await site.add("castle.zip", { "Wall.dat": "a" });
  const { id: packId } = await site.ctx.db
    .selectFrom("packs")
    .select("id")
    .executeTakeFirstOrThrow();
  const page = await site.open("/inbox", { expected: [NO_PREVIEW] });
  const activity = page.getByRole("region", { name: "Recent Activity" });
  const entries = activity.getByRole("listitem");
  await entries.filter({ hasText: "Imported" }).waitFor();
  const error = "The pack changed since it was shown.";
  const startedAt = new Date().toISOString();
  await freezeActivity(page, (now) => ({
    ...now,
    running: [
      {
        id: packId,
        type: "restore-sidecar",
        archive: { id: packId, path: "cave.zip" },
        startedAt,
      },
      { id: packId.replace(/^./, "1"), type: "export-sidecars", archive: null, startedAt },
    ],
    failedRestores: [
      { packId, packName: "Castle", failedAt: new Date(Date.now() + 60_000).toISOString(), error },
    ],
  }));
  await poll(page);
  await entries.filter({ hasText: "cave.zip" }).getByText("Restoring", { exact: true }).waitFor();
  await activity.getByText("Exporting Sidecars").waitFor();
  const failed = entries.filter({ hasText: "Restore Failed" });
  await failed.getByText(error).waitFor();
  // It is newer than the import, so it is above it.
  const texts = await entries.allTextContents();
  const placeOf = (text: string) => texts.findIndex((entry) => entry.includes(text));
  assert.ok(placeOf("Restore Failed") < placeOf("Imported"));
  await failed.getByRole("link", { name: "Castle" }).click();
  await page.waitForURL(isAlone(packId, `pack:${packId}`));
});

test("AC-U41 the keyboard goes on at the next item", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const name of ["a.zip", "b.zip", "c.zip"]) await dropBroken(site, name, `no zip ${name}`);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox");
  const focused = page.locator(":focus");
  const press = async (key: string) => page.keyboard.press(key);
  await button(itemOf(page, "Import Failed", "a.zip"), "Dismiss").focus();
  await press("Enter");
  await told(page, "a.zip was dismissed.").waitFor();
  await page.locator("li:focus", { hasText: "b.zip" }).waitFor();
  await press("Tab");
  assert.equal(await focused.textContent(), "Retry");
  await press("Tab");
  await press("Enter");
  await page.locator("li:focus", { hasText: "c.zip" }).waitFor();
  await button(itemOf(page, "Import Failed", "c.zip"), "Dismiss").focus();
  await press("Enter");
  // It was the last one.
  await page.locator("main:focus").waitFor();

  const item = itemOf(page, "No License");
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

async function openChoice(page: Page, title: string, license: string): Promise<Locator> {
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
    await itemOf(page, "Possible Update").waitFor();
    await freezeActivity(page);
    return page;
  };
  const [late, later, latest] = [await openLate(), await openLate(), await openLate()];

  const first = await site.open("/inbox");
  await button(itemOf(first, "Possible Update"), "Ignore").click();
  await told(first, "forest_v2.zip is ignored.").waitFor();
  for (const title of ["Import Failed", "Sidecar Not Valid"]) {
    const item = itemOf(first, title);
    await button(item, "Dismiss").click();
    await item.waitFor({ state: "detached" });
  }
  const before = await rows();
  const isForest = { name: "Possible Update", action: "Import", page: late };
  const isBroken = { name: "Import Failed", action: "Retry", page: later };
  const isSidecar = { name: "Sidecar Not Valid", action: "Retry", page: latest };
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
  const item = await openChoice(page, "No License", "New License");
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
  await page.getByText("Just Started").waitFor();
  await page.clock.fastForward(61_000);
  await page.getByText("1 Minute", { exact: true }).waitFor();
  await page.clock.fastForward(120_000);
  await page.getByText("3 Minutes").waitFor();
});

test("AC-U63 a choice that is cancelled in time changes nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox", { expected: [/ERR_FAILED/] });
  const changes = countChanges(page);
  const item = await openChoice(page, "No License", "MIT License");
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
  await openChoice(page, "No License", "MIT License");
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
  const item = await openChoice(page, "No License", "New License");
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
  await clickTwice(button(itemOf(page, "Import Failed"), "Dismiss"));
  await told(page, "broken.zip was dismissed.").waitFor();
  const item = await openChoice(page, "No License", "MIT License");
  await clickTwice(button(item, "Choose for 1 Pack"));
  await told(page, "MIT License was chosen for 1 pack.").waitFor();
  assert.deepEqual(changes, ["/api/v1/inbox/dismissals", "/api/v1/packs/license"]);
});

test("AC-U150 Enter on a pack does not choose a license", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const name of ["Castle", "Cave"]) await addFrom(site, name, "Example Vendor");
  const page = await site.open("/inbox");
  const changes = countChanges(page);
  const item = await openChoice(page, "No License", "MIT License");
  await item.getByLabel("Cave").press("Enter");
  await item.getByLabel("Cave").uncheck();
  await item.getByLabel("License", { exact: true }).selectOption({ label: "New License" });
  await item.getByLabel("Name").fill("Example License");
  await item.getByLabel("Name").press("Enter");
  await told(page, "Example License was chosen for 1 pack.").waitFor();
  assert.deepEqual(changes, ["/api/v1/licenses", "/api/v1/packs/license"]);
});

const openPage = async (page: Page, name: "Inbox" | "Licenses" | "Settings"): Promise<void> => {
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
  await openChoice(page, "No License", "New License");
  const item = itemOf(page, "No License", vendor);
  await item.getByLabel("Cave").uncheck();
  await item.getByLabel("Name").fill("Example License");
  await item.getByLabel("Source", { exact: true }).fill("https://example.com/license");

  await openPage(page, "Licenses");
  // One that comes now was not seen when the packs were selected.
  await addFrom(site, "Dungeon", vendor);
  await site.add("harbor.zip", { "a.dat": "a" });
  await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
  await openPage(page, "Inbox");
  await item.getByText("4 Packs", { exact: true }).waitFor();
  await item.getByLabel("Name").waitFor();
  assert.equal(await item.getByLabel("Name").inputValue(), "Example License");
  assert.equal(
    await item.getByLabel("Source", { exact: true }).inputValue(),
    "https://example.com/license",
  );
  const selected = await Promise.all(
    ["Castle", "Cave", "Desert", "Dungeon"].map((name) => item.getByLabel(name).isChecked()),
  );
  assert.deepEqual(selected, [true, false, true, false]);

  // All of it is settled elsewhere, and it stays until it is closed.
  await openPage(page, "Licenses");
  const packs = await ctx.db
    .selectFrom("packs")
    .innerJoin("vendors", "vendors.id", "packs.vendor_id")
    .select("packs.id")
    .where("vendors.name", "=", vendor)
    .execute();
  const ids = packs.map(({ id }) => id);
  await assignLicense(ctx, ids, await licenseIdOf(ctx, "mit"), NO_PAGES);
  await poll(page);
  await openPage(page, "Inbox");
  await item.getByText("None of these packs waits for a license any more.").waitFor();
  assert.equal(await item.getByLabel("Name").inputValue(), "Example License");
  await button(item, "Cancel").click();
  await item.waitFor({ state: "detached" });
});

test("AC-U152 a choice that is being sent goes on elsewhere", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addFrom(site, "Castle");
  const page = await site.open("/inbox", { expected: [/ERR_FAILED/] });
  const changes = countChanges(page);
  const item = await openChoice(page, "No License", "MIT License");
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
  await openChoice(page, "No License", "MIT License");
  const working = await hold(page, url);
  await choose.click();
  await working.arrived;
  await openPage(page, "Licenses");
  working.release();
  await page
    .getByRole("listitem")
    .filter({ hasText: "MIT License" })
    .getByText(/^1 pack/i)
    .waitFor();
  await openPage(page, "Inbox");
  await itemOf(page, "License Not Confirmed", "MIT License").waitFor();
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
  const item = await openChoice(page, "No License", "New License");
  await item.getByLabel("Name").fill("Example License");
  await openPage(page, "Settings");
  await button(page, "Log Out").click();
  await logIn();
  await openPage(page, "Inbox");
  await button(item, "Choose License").waitFor();
  assert.equal(await item.getByLabel("Name").count(), 0);
});

test("AC-U41 the focus goes on at what follows, whatever it is about", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await propose(ctx, await addPack(ctx, "Castle"), await licenseIdOf(ctx, "mit"));
  await dropBroken(site, "broken.zip");
  const page = await site.open("/inbox");
  await button(itemOf(page, "License Copy Missing"), "Dismiss").click();
  await page.locator("li:focus", { hasText: "broken.zip" }).waitFor();
});

test("AC-U169 names from outside stay text and inside their box", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const names = [`<img src=x onerror=alert(1)>${LONG}`, `שלום ${LONG}`, "y".repeat(300)];
  for (const name of names) await addFrom(site, name, name);
  const page = await site.open("/inbox", { viewport: { width: 320, height: 800 } });
  for (const name of names) {
    const item = itemOf(page, "No License", name);
    await button(item, "Choose License").click();
    await item.getByLabel(name).waitFor();
  }
  assert.equal(await page.getByRole("main").locator("img").count(), 0);
  const overflow =
    "(() => { const m = document.querySelector('main'); return m.scrollWidth - m.clientWidth; })()";
  assert.equal(await page.evaluate(overflow), 0);
});
