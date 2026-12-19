import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { openSite, type Site } from "../support/browser.ts";
import {
  attributesOf,
  boxOf,
  cellOf,
  drawn,
  isAlone,
  NO_PREVIEW,
  packPanelOf,
  panelOf,
  plainAssets,
  scrollTo,
  shelfOf,
  tabTo,
  until,
  untilAlone,
  untilFocused,
  waitForPacks,
} from "../support/library-page.ts";
import { addPack } from "../support/searchable-packs.ts";

// One library that only gets narrower (spec §11).

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };

const button = (place: Page | Locator, name: string | RegExp): Locator =>
  place.getByRole("button", { name, exact: true });
const status = (page: Page, text: string): Locator =>
  page.getByRole("main").getByRole("status").filter({ hasText: text });
const chipsOf = (page: Page): Locator => page.getByRole("list", { name: "Filters" });
const groupOf = (page: Page, name: string): Locator =>
  page.getByRole("group", { name, exact: true });
const searchOf = (page: Page): URLSearchParams => new URL(page.url()).searchParams;

/** Three packs of two vendors, of which two are in one collection. */
async function addThree(site: Site) {
  const stone = { vendor: "Stone Works", collection: "Buildings" };
  return {
    castle: await addPack(site.ctx, "Castle", plainAssets(12, "Wall"), stone),
    cottage: await addPack(site.ctx, "Cottage", plainAssets(5, "Roof"), {
      vendor: "Wood Works",
      collection: "Buildings",
    }),
    forest: await addPack(site.ctx, "Forest", plainAssets(4, "Tree"), { vendor: "Wood Works" }),
  };
}

test("AC-U216 a click in the library narrows it and leaves all else", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { castle, forest } = await addThree(site);
  const page = await site.open("/?kind=sprite", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  const all = ["Castle", "Cottage", "Forest"];
  await waitForPacks(page, all);
  // The open panel stays, though the list does not have its asset any more.
  await cellOf(page, "Wall 0").click();
  const panel = panelOf(page).getByRole("heading", { level: 1, name: "Wall 0" });
  await panel.waitFor();

  await shelfOf(page, "Cottage").getByRole("link", { name: "Buildings" }).click();
  await waitForPacks(page, ["Castle", "Cottage"]);
  await shelfOf(page, "Cottage").getByRole("link", { name: "Wood Works" }).click();
  await waitForPacks(page, ["Cottage"]);
  assert.equal(searchOf(page).getAll("collectionId").length, 1, "The other groups stay.");
  assert.deepEqual(searchOf(page).getAll("kind"), ["sprite"]);
  await panel.waitFor();
  // Each is one step in the history.
  await page.goBack();
  await waitForPacks(page, ["Castle", "Cottage"]);
  await page.goBack();
  await waitForPacks(page, all);

  // The value of a click takes the place of those of its group.
  await page.goto(`/?packId=${castle}&packId=${forest}`);
  await waitForPacks(page, ["Castle", "Forest"]);
  await shelfOf(page, "Forest").getByRole("link", { name: "Forest", exact: true }).click();
  await untilAlone(page, "Forest");
  assert.deepEqual(searchOf(page).getAll("packId"), [forest]);
  assert.equal(await page.locator(".shelf-line").count(), 1, "It has no other head.");
  assert.equal(await page.locator("[data-asset]").count(), 4);
  await page.goBack();
  await waitForPacks(page, ["Castle", "Forest"]);
});

test("AC-U216 on a small window the sheet closes when the list is narrowed", {
  ...TEST_TIMEOUT,
}, async (t) => {
  const site = await openSite(t);
  const { castle } = await addThree(site);
  const page = await site.open(`/?info=pack:${castle}`, { viewport: PHONE });
  const info = packPanelOf(page);
  await info.getByRole("link", { name: "Stone Works" }).click();
  await info.waitFor({ state: "detached" });
  await waitForPacks(page, ["Castle"]);
  assert.deepEqual([...searchOf(page).keys()], ["vendorId"]);
});

test("AC-U217 the filters keep their groups and choices", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addThree(site);
  const gem = { name: "Gem", paths: ["gem.dat"], kind: "icon" } as const;
  await addPack(site.ctx, "Jewels", [gem], { license: "proposed" });
  const page = await site.open("/", { viewport: DESKTOP });
  await waitForPacks(page, ["Castle", "Cottage", "Forest", "Jewels"]);
  const filters = page.getByRole("complementary", { name: "Filters" });
  const read = async () => {
    await drawn(page);
    const groups = await filters.locator("legend").allTextContents();
    const choices = await filters
      .locator(".choice:not(.given) > span:first-of-type")
      .allTextContents();
    return { groups, choices };
  };
  const before = await read();
  assert.deepEqual(before.groups, [
    ...["Policy", "Kind", "License State"],
    ...["Collection", "Vendor", "License", "Pack", "Tags"],
  ]);
  await button(filters, "Wood Works 9").click();
  await waitForPacks(page, ["Cottage", "Forest"]);
  // A choice of the same group says what it would add, and one of another group what is left.
  const idle = button(filters, "Icons 0");
  assert.equal(await idle.getAttribute("aria-disabled"), "true");
  assert.deepEqual(await read(), before);
  await button(filters, "Stone Works 12").click();
  await waitForPacks(page, ["Castle", "Cottage", "Forest"]);
  await shelfOf(page, "Forest").getByRole("link", { name: "Forest", exact: true }).click();
  await untilAlone(page, "Forest");
  assert.deepEqual((await read()).groups, before.groups);
  assert.deepEqual((await read()).choices, before.choices);
});

test("AC-U217 a field finds what the list does not name", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (let n = 1; n <= 11; n += 1) {
    await addPack(site.ctx, `Pack ${n}`, plainAssets(20 - n), { vendor: `Maker ${n} of Stones` });
  }
  const page = await site.open("/", { viewport: DESKTOP });
  await status(page, "in 11 Packs").waitFor();
  const vendors = groupOf(page, "Vendor");
  const names = () =>
    vendors.locator(".choice:not([role], .given) > span:first-of-type").allTextContents();
  const eight = Array.from({ length: 8 }, (_, n) => `Maker ${n + 1} of Stones`);
  assert.deepEqual(await names(), eight);
  const field = vendors.getByRole("combobox", { name: "Vendor" });
  const offered = vendors.getByRole("option");
  // With the keyboard alone, and any word of the name is enough.
  await tabTo(page, field);
  await page.keyboard.type("stones");
  await offered.nth(10).waitFor();
  await page.keyboard.type("x");
  await until(async () => (await offered.count()) === 0, "no offer");
  assert.equal(await button(vendors, "Add Vendor").count(), 0, "There is nothing to add.");
  await page.keyboard.press("Enter");
  assert.equal(searchOf(page).size, 0);
  await field.fill("maker 11");
  assert.deepEqual(await attributesOf(offered, "aria-label"), ["Maker 11 of Stones, 9 Assets"]);
  await page.keyboard.press("Enter");
  await waitForPacks(page, ["Pack 11"]);
  await untilFocused(field, "the field, for another one");
  assert.deepEqual(await names(), eight, "The list stays as it was.");
  await field.fill("maker 10");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await waitForPacks(page, ["Pack 10", "Pack 11"]);
  await button(vendors, "Maker 11 of Stones Remove").click();
  await waitForPacks(page, ["Pack 10"]);
  await untilFocused(button(vendors, "Maker 10 of Stones Remove"), "the other one");

  // The packs have only the field, and the server finds them.
  const packs = groupOf(page, "Pack");
  assert.equal(await packs.locator(".choice:not([role])").count(), 0);
  await button(page, "Clear Search and Filters").click();
  const pack = packs.getByRole("combobox", { name: "Pack" });
  await pack.fill("pack 7");
  await packs.getByRole("option", { name: "Pack 7, 13 Assets" }).waitFor();
  await page.keyboard.press("Enter");
  await untilAlone(page, "Pack 7");
  await pack.fill("pack 3");
  await packs.getByRole("option", { name: "Pack 3, 17 Assets" }).click();
  await waitForPacks(page, ["Pack 3", "Pack 7"]);
  await button(packs, "Pack 7 Remove").click();
  await untilAlone(page, "Pack 3");
});

test("AC-U218 each thing that narrows the library has a chip", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { castle } = await addThree(site);
  const page = await site.open("/?query=wall&kind=sprite", { viewport: DESKTOP });
  await status(page, "12 Assets in 1 Pack").waitFor();
  assert.deepEqual(await chipsOf(page).getByRole("listitem").allTextContents(), ["Sprites"]);
  const line = shelfOf(page, "Castle");
  await line.getByRole("link", { name: "Buildings" }).click();
  await button(chipsOf(page), "Buildings").waitFor();
  await line.getByRole("link", { name: "Castle", exact: true }).click();
  await untilAlone(page, "Castle");
  const names = ["Sprites", "Buildings", "Castle"];
  assert.deepEqual(await chipsOf(page).getByRole("listitem").allTextContents(), names);
  assert.equal(await button(chipsOf(page), "Sprites").count(), 0, "A kind has no info.");

  // The name opens the info, and says whether it is open.
  const name = button(chipsOf(page), "Castle");
  assert.equal(await name.getAttribute("aria-expanded"), "false");
  await name.click();
  await packPanelOf(page).getByRole("heading", { name: "Castle" }).waitFor();
  assert.equal(await name.getAttribute("aria-expanded"), "true");

  await button(chipsOf(page), "Remove Buildings").click();
  await untilFocused(button(chipsOf(page), "Remove Castle"), "the next chip");
  assert.equal(
    searchOf(page).toString(),
    `query=wall&kind=sprite&packId=${castle}&info=pack%3A${castle}`,
  );
  await button(chipsOf(page), "Remove Castle").click();
  await untilFocused(button(chipsOf(page), "Remove Sprites"), "the last chip");
  await page.keyboard.press("Enter");
  await chipsOf(page).waitFor({ state: "detached" });
  await untilFocused(page.locator("main"), "the page");
  await packPanelOf(page).waitFor();
  await button(page, "Clear Search and Filters").click();
  await waitForPacks(page, ["Castle", "Cottage", "Forest"]);
});

test("AC-U218 more chips than fit are one row and can all be reached", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const names = Array.from({ length: 14 }, (_, n) => `A Long Name of a Tag ${n}`);
  const castle = await addPack(site.ctx, "Castle", plainAssets(9), { tags: names });
  const tags = names.map((name) => `tag=${name}`);
  for (const viewport of [PHONE, { width: 901, height: 700 }, DESKTOP]) {
    const heights: number[] = [];
    for (const set of ["kind=sprite", ["kind=sprite", ...tags].join("&")]) {
      const page = await site.open(`/?packId=${castle}&${set}`, { viewport });
      const bar = page.locator(".bar");
      await button(chipsOf(page), "Remove Castle").waitFor();
      await drawn(page);
      heights.push((await boxOf(bar)).height);
      const where = `${set.length > 20 ? "many" : "two"} at ${viewport.width} px`;
      const line = await boxOf(bar);
      const size = await boxOf(page.getByRole("slider", { name: "Size" }));
      assert.ok(size.x + size.width <= line.x + line.width, `The size is in the line, ${where}.`);
      const removes = chipsOf(page).getByRole("button", { name: /^Remove / });
      const last = removes.last();
      await removes.first().focus();
      await tabTo(page, last);
      await drawn(page);
      const [row, box] = [await boxOf(chipsOf(page)), await boxOf(last)];
      assert.ok(
        box.x >= row.x && box.x + box.width <= row.x + row.width + 1,
        `The last one is in view, ${where}.`,
      );
      await page.close();
    }
    assert.equal(heights[0], heights[1], `The line is as high with many at ${viewport.width} px.`);
  }
});

test("AC-U217 AC-U218 a long name has two lines in the filters and one in a chip", {
  ...TEST_TIMEOUT,
}, async (t) => {
  const site = await openSite(t);
  const long = "The_Long_Name of Something ".repeat(12).trim().slice(0, 300);
  const tag = long.slice(0, 90).trim();
  const castle = await addPack(site.ctx, "Castle", plainAssets(3), { vendor: "Stone Works" });
  const other = await addPack(site.ctx, long, plainAssets(4), { vendor: long, tags: [tag] });
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open(`/?packId=${castle}&packId=${other}`, { viewport });
    const chips = chipsOf(page);
    const bar = page.locator(".bar");
    await button(chips, "Remove Castle").waitFor();
    await button(chips, `Remove ${long}`).waitFor();
    const { height } = await boxOf(bar);
    for (const chip of await chips.getByRole("listitem").all()) {
      assert.ok((await boxOf(chip)).width <= 220);
    }
    await page.goto(`/?packId=${castle}&packId=${other}&tag=${tag}&tagMode=any`);
    await button(chips, `Remove ${tag}`).waitFor();
    await button(chips, `Remove ${long}`).waitFor();
    assert.equal((await boxOf(bar)).height, height);

    if (viewport === PHONE) await button(page, /^Filters/).click();
    const short = groupOf(page, "Vendor").getByRole("button", { name: /^Stone Works/ });
    const { height: one } = await boxOf(short.locator(".two-lines"));
    for (const [group, name, end] of [
      ["Vendor", long, ".number"],
      ["Pack", long, ".glyph >> nth=1"],
      ["Tags", tag, ".glyph >> nth=1"],
    ] as const) {
      const choice = groupOf(page, group).getByRole("button", { name });
      await choice.scrollIntoViewIfNeeded();
      const text = choice.locator(".two-lines");
      assert.equal(await text.getAttribute("title"), name);
      const { y, height: two } = await boxOf(text);
      assert.equal(Math.round(two), Math.round(2 * one), `${group} at ${viewport.width} px`);
      for (const beside of [choice.locator(".glyph").first(), choice.locator(end)]) {
        const box = await boxOf(beside);
        assert.ok(box.y >= y - 1 && box.y + box.height <= y + one + 1, "It is at the first line.");
      }
    }
    await page.close();
  }
});

test("AC-U26 AC-U218 a narrowed list begins at the top, and back is where a person was", {
  ...TEST_TIMEOUT,
}, async (t) => {
  const site = await openSite(t);
  for (let n = 1; n <= 30; n += 1) {
    await addPack(site.ctx, `Pack ${n}`, plainAssets(40), { vendor: "Stone Works" });
  }
  const page = await site.open("/", { viewport: DESKTOP });
  await status(page, "in 30 Packs").waitFor();
  await scrollTo(page, 2400);
  const top = () => page.evaluate<number>('document.querySelector("main").scrollTop');
  await page.locator("[data-shelf]").getByRole("link", { name: "Stone Works" }).nth(4).focus();
  await page.keyboard.press("Enter");
  await button(chipsOf(page), "Stone Works").waitFor();
  await until(async () => (await top()) === 0, "the start of the narrowed list");
  await page.goBack();
  await chipsOf(page).waitFor({ state: "detached" });
  await until(async () => Math.abs((await top()) - 2400) < 60, "the place before");
});

test("AC-U219 an old link to a pack shows it in the library", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { castle } = await addThree(site);
  const page = await site.open("/licenses", { viewport: DESKTOP });
  await page.getByRole("heading", { level: 1, name: "Licenses" }).waitFor();
  await page.goto(`/packs/${castle}?info=true&query=wall&edit=true`);
  await untilAlone(page, "Castle");
  await packPanelOf(page).getByRole("heading", { name: "Castle" }).waitFor();
  assert.equal(
    new URL(page.url()).href.replace(site.address, ""),
    `/?query=wall&packId=${castle}&info=pack%3A${castle}`,
  );
  // It has its own place in the history and no second one.
  await page.goBack();
  await page.getByRole("heading", { level: 1, name: "Licenses" }).waitFor();
});

test("AC-U220 the page of a license leads to its packs and its assets", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addPack(site.ctx, "Castle", plainAssets(3), { license: "confirmed" });
  await addPack(site.ctx, "Cave", plainAssets(2), { license: "proposed" });
  await addPack(site.ctx, "Forest", plainAssets(2));
  const { license_id: license } = await site.ctx.db
    .selectFrom("packs")
    .select("license_id")
    .where("id", "=", castle)
    .executeTakeFirstOrThrow();
  const page = await site.open(`/licenses/${license}`, { viewport: DESKTOP });
  await page.getByRole("link", { name: "Castle", exact: true }).click();
  await page.waitForURL(isAlone(castle));
  await untilAlone(page, "Castle");
  await page.goBack();
  await page.getByRole("link", { name: "Show Assets" }).click();
  await waitForPacks(page, ["Castle", "Cave"]);
  assert.equal(searchOf(page).toString(), `licenseId=${license}`);
  await button(chipsOf(page), "MIT License").waitFor();
});

test("AC-U95 an empty pack and one set aside say so in its place", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const empty = await addPack(site.ctx, "Empty", []);
  const aside = await addPack(site.ctx, "Aside", [
    { name: "Notes", paths: ["notes.dat"], status: "ignored" },
  ]);
  await site.ctx.db
    .updateTable("packs")
    .set({ status: "ignored" })
    .where("id", "=", aside)
    .execute();
  for (const [id, name, told] of [
    [empty, "Empty", "No Assets"],
    [aside, "Aside", "Ignored"],
  ] as const) {
    const page = await site.open(`/?packId=${id}`, { viewport: DESKTOP });
    await untilAlone(page, name);
    await page.locator(".nothing").getByRole("heading", { name: told }).waitFor();
    assert.equal(await page.getByText("Nothing Matches").count(), 0);
    await page.close();
  }
});
