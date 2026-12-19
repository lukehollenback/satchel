import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { getCollection, renameCollection } from "../../src/query/collections.ts";
import { ensureLicense } from "../../src/query/licenses.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { getTagNamed, renameTag } from "../../src/query/tag-edits.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { editPackShown } from "../support/edits.ts";
import {
  boxOf,
  drawn,
  plainAssets,
  seen,
  until,
  untilFocused,
  waitForPacks,
} from "../support/library-page.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };

const button = (place: Locator, name: string): Locator =>
  place.getByRole("button", { name, exact: true });
const field = (form: Locator, label: string): Locator => form.getByLabel(label, { exact: true });
const headOf = (page: Page): Locator => page.locator(".pack-head");
/** The heading of a collection or a tag above the shelves. */
const groupOf = (page: Page, name: string): Locator =>
  page.locator(".group-head").filter({ has: page.getByRole("heading", { name, exact: true }) });

/** Goes on with the Tab key alone, as a person without a mouse does. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let n = 0; n < 60; n += 1) {
    if ((await target.and(page.locator(":focus")).count()) === 1) return;
    await page.keyboard.press("Tab");
  }
  assert.fail(`The keyboard does not reach ${target}.`);
}

/** The requests that changed something, with what they say. */
function watchChanges(page: Page): unknown[] {
  const changes: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") changes.push(request.postDataJSON());
    if (request.method() === "DELETE") changes.push("removed");
  });
  return changes;
}

/** The values of a pack that a person can edit. */
async function valuesOf({ ctx }: Site, packId: string) {
  const pack = await getPack(ctx, packId);
  const { name, vendor, sourceUrl, version, description, status } = pack;
  return {
    name,
    vendor,
    sourceUrl,
    version,
    description,
    status,
    collection: pack.collection?.name ?? null,
    license: pack.license?.name ?? null,
    tags: pack.tags.map((tag) => tag.name).sort(),
  };
}

test("AC-U175 every field of a pack is edited by keyboard alone", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await ensureLicense(ctx, { name: "Zero License" });
  for (const viewport of [DESKTOP, PHONE]) {
    const packId = await addPack(ctx, `Castle ${viewport.width}`, plainAssets(2));
    // Only an imported pack can get a license.
    await refreshPackStatus(ctx, packId);
    const page = await site.open(`/packs/${packId}`, { viewport });
    const { keyboard } = page;
    const head = headOf(page);
    const form = head.getByRole("form", { name: "Edit Pack" });
    await button(head, "Edit").waitFor();
    await tabTo(page, button(head, "Edit"));
    await keyboard.press("Enter");
    await untilFocused(field(form, "Name"), "the first field");
    const name = `Great Castle ${viewport.width}`;
    await keyboard.press("ControlOrMeta+A");
    await keyboard.type(name);
    for (const [label, text] of [
      ["Vendor", "Stone Works"],
      ["Collection", "Buildings"],
      ["Source", "https://store.example/castle"],
      ["Version", "2.1"],
    ] as const) {
      await tabTo(page, field(form, label));
      await keyboard.type(text);
    }
    await tabTo(page, field(form, "License"));
    await form.getByRole("option", { name: "Zero License" }).waitFor({ state: "attached" });
    await keyboard.type("Zero");
    await tabTo(page, field(form, "Add Tag"));
    await keyboard.type("stone");
    await keyboard.press("Enter");
    await keyboard.type("old");
    await tabTo(page, field(form, "Description"));
    await keyboard.type("Walls.");
    await tabTo(page, button(form, "Save"));
    await keyboard.press("Enter");

    // The new values are there without a reload, and the keyboard goes on at "Edit".
    await head.getByRole("heading", { level: 1, name }).waitFor();
    await form.waitFor({ state: "detached" });
    await untilFocused(button(head, "Edit"), "Edit again");
    for (const text of ["Stone Works", "Version 2.1", "Not Confirmed", "Source"]) {
      await head.getByText(text, { exact: true }).first().waitFor();
    }
    await head.getByRole("link", { name: "Zero License" }).first().waitFor();
    assert.deepEqual(await valuesOf(site, packId), {
      name,
      vendor: "Stone Works",
      sourceUrl: "https://store.example/castle",
      version: "2.1",
      description: "Walls.",
      status: "imported",
      collection: "Buildings",
      license: "Zero License",
      tags: ["old", "stone"],
    });
    await page.getByRole("link", { name: "← Library" }).click();
    await page.getByRole("heading", { level: 2, name, exact: true }).waitFor();
    await page.close();
  }
});

test("AC-U176 nothing of a pack is a field before Edit", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(2), { collection: "Buildings" });
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const changes = watchChanges(page);
  const head = headOf(page);
  const before = await getPack(site.ctx, packId);
  await head.getByRole("heading", { level: 1, name: "Castle" }).click();
  assert.equal(await head.locator("input, select, textarea").count(), 0);
  await button(head, "Edit").click();
  const form = head.getByRole("form");
  await field(form, "Name").fill("Fort");
  await field(form, "Collection").fill("");
  await button(form, "Cancel").click();
  await form.waitFor({ state: "detached" });
  await untilFocused(button(head, "Edit"), "Edit again");
  await button(head, "Edit").click();
  assert.equal(await field(form, "Name").inputValue(), "Castle");
  // Without a change, there is nothing to send.
  await button(form, "Save").click();
  await form.waitFor({ state: "detached" });
  assert.deepEqual(changes, []);
  assert.deepEqual(await getPack(site.ctx, packId), before);
});

test("AC-U177 what was typed about a pack survives a refusal", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(2));
  const page = await site.open(`/packs/${packId}`, {
    viewport: DESKTOP,
    expected: [/400 \(Bad Request\)/, /409 \(Conflict\)/],
  });
  const head = headOf(page);
  const form = head.getByRole("form");
  await button(head, "Edit").click();
  await field(form, "Vendor").fill("Stone Works");
  await field(form, "Name").fill("   ");
  await button(form, "Save").click();
  await form.getByRole("alert").getByText("Cannot be empty.").waitFor();
  await field(form, "Name").fill("Fort");

  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
  await page.goBack();
  assert.equal(await field(form, "Name").inputValue(), "Fort");
  assert.equal(await field(form, "Vendor").inputValue(), "Stone Works");

  await editPackShown(site.ctx, packId, { name: "Great Castle" });
  await button(form, "Save").click();
  await form.getByText("Now: Great Castle").waitFor();
  assert.equal((await getPack(site.ctx, packId)).name, "Great Castle");
  await button(form, "Save").click();
  await head.getByRole("heading", { level: 1, name: "Fort" }).waitFor();
  assert.equal((await getPack(site.ctx, packId)).vendor, "Stone Works");
});

test(
  "AC-U177 the page of a pack says what is refused, and keeps the rest",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    // As many as a pack can have (AC-D20).
    const tags = Array.from({ length: 100 }, (_, n) => `tag ${n}`);
    const packId = await addPack(site.ctx, "Castle", plainAssets(2), { tags });
    const page = await site.open(`/packs/${packId}`, {
      viewport: DESKTOP,
      expected: [/400 \(Bad Request\)/, /409 \(Conflict\)/],
    });
    const head = headOf(page);
    const form = head.getByRole("form");
    await button(head, "Edit").click();
    // The browser takes both, and the server does not.
    await field(form, "Source").fill("ftp://example.com/castle");
    await field(form, "Description").fill("Walls.");
    await field(form, "Add Tag").fill("one more");
    await button(form, "Save").click();
    // It hears of both at once (AC-D17).
    await form.getByRole("alert").getByText("Can have at most 100 tags.").waitFor();
    for (const name of ["Source", "Add Tag"]) {
      assert.equal(await field(form, name).getAttribute("aria-invalid"), "true", name);
    }
    await field(form, "Source").fill("https://example.com/castle");
    assert.equal(await field(form, "Description").inputValue(), "Walls.");
    assert.equal((await getPack(site.ctx, packId)).tags.length, 100);

    // It changes while the person is on another page with a tag that is typed and not added.
    await button(form, "Remove one more").click();
    await button(form, "Remove tag 7").click();
    await field(form, "Add Tag").fill("half");
    await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
    await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
    await editPackShown(site.ctx, packId, { description: "Towers.", vendor: "Stone Works" });
    await page.goBack();
    assert.equal(await field(form, "Add Tag").inputValue(), "half");
    await button(form, "Save").click();
    await form.getByText("Now: Towers.").waitFor();
    assert.equal(await field(form, "Vendor").inputValue(), "Stone Works");
    await button(form, "Save").click();
    await form.waitFor({ state: "detached" });
    const pack = await getPack(site.ctx, packId);
    assert.deepEqual(
      [pack.description, pack.vendor, pack.sourceUrl],
      ["Walls.", "Stone Works", "https://example.com/castle"],
    );
    assert.deepEqual(
      pack.tags.map((tag) => tag.name).sort(),
      [...tags.filter((name) => name !== "tag 7"), "half"].sort(),
    );
  },
);

test("AC-U95 a pack that gets another collection keeps its assets", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(3), { collection: "Buildings" });
  await addPack(site.ctx, "Forest", plainAssets(2), { collection: "Buildings" });
  const { collection } = await getPack(site.ctx, packId);
  const page = await site.open(`/?collectionId=${collection?.id}`, { viewport: DESKTOP });
  await page.getByRole("link", { name: "Castle" }).click();
  const head = headOf(page);
  await button(head, "Edit").click();
  await field(head.getByRole("form"), "Collection").fill("Houses");
  await button(head.getByRole("form"), "Save").click();
  await head.getByRole("form").waitFor({ state: "detached" });
  await page.getByRole("status").filter({ hasText: "3 Assets" }).waitFor();
  assert.equal(await page.locator("[data-asset]").count(), 3);
  assert.equal(await button(page.getByRole("main"), "Clear Search and Filters").count(), 0);
  await page.getByRole("link", { name: "← Library" }).click();
  await waitForPacks(page, ["Forest"]);
  await page.close();

  const phone = await site.open(`/packs/${packId}?collectionId=${collection?.id}`, {
    viewport: PHONE,
  });
  await button(phone.getByRole("banner"), "Filters").waitFor();
});

/** The first cell that can be seen whole, and how far below the top of the window it is. */
async function placeOf(page: Page): Promise<{ readonly id: string; readonly y: number }> {
  const id = (await seen(page, "whole"))[0] ?? assert.fail("There are cells in view.");
  return { id, y: (await boxOf(page.locator(`[data-asset="${id}"]`))).y };
}

/** Scrolls by a script, and waits until the page has heard of it and shows the cells there. */
async function scrollTo(page: Page, top: number): Promise<void> {
  await until(async () => {
    await page.evaluate(`document.querySelector("main").scrollTop = ${top}`);
    await drawn(page);
    await drawn(page);
    return page.evaluate<boolean>(`document.querySelector("main").scrollTop === ${top}`);
  }, `the scroll to ${top}`);
  await until(async () => (await seen(page)).length > 5, "the cells there");
}

test(
  "AC-U95 AC-U130 who went on in the list stays there when the form above it closes",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(900), { collection: "Rocks" });
    const { collection } = await getPack(site.ctx, packId);
    for (let n = 1; n <= 12; n += 1) {
      await addPack(site.ctx, `Pack ${n}`, plainAssets(60), { collection: "Rocks" });
    }
    for (const [path, around, viewport] of [
      [`/packs/${packId}`, ".pack-head", DESKTOP],
      [`/packs/${packId}`, ".pack-head", PHONE],
      [`/?collectionId=${collection?.id}`, ".group-head", DESKTOP],
    ] as const) {
      for (const way of ["Save", "Save, then a cell", "Cancel"]) {
        const page = await site.open(path, { viewport });
        const head = page.locator(around);
        const form = head.getByRole("form");
        await button(head, "Edit").click();
        await field(form, "Name").fill(`${viewport.width} ${around} ${way}`);
        const held = deferred();
        await page.route(/\/api\/v1\/(packs|collections)\/[^/]+$/, async (route) => {
          if (route.request().method() === "PATCH") await held.promise;
          await route.continue();
        });
        if (way === "Cancel") await button(form, "Cancel").focus();
        else await button(form, "Save").click();
        await scrollTo(page, 1500);
        if (way === "Save, then a cell") {
          const id = (await seen(page, "whole"))[0];
          await page.locator(`[data-asset="${id}"]`).focus();
          await drawn(page);
        }
        const before = await placeOf(page);
        if (way === "Cancel") await page.keyboard.press("Enter");
        held.resolve();
        await form.waitFor({ state: "detached" });
        await drawn(page);
        await drawn(page);
        if (way !== "Save, then a cell") await untilFocused(button(head, "Edit"), "Edit again");
        const { id, y } = await placeOf(page);
        const told = `${path} at ${viewport.width} px, ${way}: from ${before.y} to ${y}`;
        // The browser scrolls by whole pixels.
        assert.ok(id === before.id && Math.abs(y - before.y) <= 1, told);
        await page.close();
      }
    }
  },
);

/** Saves another version of the pack. The answer comes with `answer`, and then the form closes. */
async function saveVersion(page: Page, version: string) {
  const head = headOf(page);
  const form = head.getByRole("form");
  await button(head, "Edit").click();
  await field(form, "Version").fill(version);
  const held = deferred();
  await page.route(/\/api\/v1\/packs\/[^/]+$/, async (route) => {
    if (route.request().method() === "PATCH") await held.promise;
    await route.continue();
  });
  await button(form, "Save").click();
  const answer = async (): Promise<void> => {
    held.resolve();
    await form.waitFor({ state: "detached" });
    await untilFocused(button(head, "Edit"), "Edit again");
    await drawn(page);
    await drawn(page);
  };
  return { form, answer };
}

test(
  "AC-U130 a form that closes while the list is scrolled moves nothing",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(900));
    for (const viewport of [DESKTOP, PHONE]) {
      const page = await site.open(`/packs/${packId}`, { viewport });
      const { answer } = await saveVersion(page, `At ${viewport.width}`);
      await scrollTo(page, 1500);
      // Before the next frame, so that the page is told of the scroll first and then of the sizes.
      await page.evaluate(`{
        const main = document.querySelector("main");
        const changes = new MutationObserver(() => {
          if (main.querySelector(".pack-head form") !== null) return;
          changes.disconnect();
          main.scrollTop += 40;
        });
        changes.observe(main, { childList: true, subtree: true });
      }`);
      const listTop = async () => (await boxOf(page.locator(".found > .cells"))).y;
      const before = await listTop();
      await answer();
      const moved = before - (await listTop());
      assert.ok(Math.abs(moved - 40) <= 1, `${moved} px instead of 40 at ${viewport.width} px`);
      await page.close();
    }
  },
);

test(
  "AC-U95 AC-U130 a list that has just begun in view stays when the form above it closes",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(900));
    const faults: string[] = [];
    for (const viewport of [DESKTOP, PHONE]) {
      // Where the form ends. With the last one only the header is over it.
      for (const end of [-60, -4, 20]) {
        const page = await site.open(`/packs/${packId}`, { viewport });
        const { form, answer } = await saveVersion(page, `${end} at ${viewport.width}`);
        const { y, height } = await boxOf(form);
        const top = await page.evaluate<number>(`document.querySelector("main").scrollTop`);
        await scrollTo(page, Math.round(top + y + height - end));
        const before = await placeOf(page);
        await answer();
        const after = await placeOf(page);
        if (after.id !== before.id || Math.abs(after.y - before.y) > 1) {
          faults.push(`${end} at ${viewport.width} px: from ${before.y} to ${after.y}`);
        }
        await page.close();
      }
    }
    assert.deepEqual(faults, []);
  },
);

test("AC-D16 AC-U175 a pack is set aside and taken back on its page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(2));
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const head = headOf(page);
  const choose = async (label: string): Promise<void> => {
    await button(head, "Edit").click();
    await field(head.getByRole("form"), "Status").selectOption({ label });
    await button(head.getByRole("form"), "Save").click();
  };
  await choose("Ignored");
  await page.getByRole("heading", { level: 2, name: "Ignored" }).waitFor();
  await head.getByText("Ignored", { exact: true }).waitFor();
  assert.equal((await getPack(site.ctx, packId)).status, "ignored");
  await choose("Imported");
  await page.locator("[data-asset]").nth(1).waitFor();
  assert.equal(await head.getByText("Ignored", { exact: true }).count(), 0);
});

test("AC-U191 a collection is renamed and merged above its packs", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addPack(ctx, "Castle", plainAssets(2), { collection: "Buildings" });
  const forest = await addPack(ctx, "Forest", plainAssets(2), { collection: "Nature" });
  const idOf = async (id: string) => (await getPack(ctx, id)).collection?.id;
  for (const viewport of [PHONE, DESKTOP]) {
    const page = await site.open(`/?collectionId=${await idOf(castle)}`, {
      viewport,
      expected: [/409 \(Conflict\)/],
    });
    const changes = watchChanges(page);
    await waitForPacks(page, ["Castle"]);
    const form = page.getByRole("form", { name: "Edit Collection" });
    const name = viewport === PHONE ? "Old Buildings" : "nature";
    await button(page.locator(".group-head"), "Edit").click();
    await untilFocused(field(form, "Name"), "the name");
    await field(form, "Name").fill(name);
    await button(form, "Save").click();
    if (viewport === PHONE) {
      await groupOf(page, "Old Buildings").waitFor();
      await untilFocused(button(groupOf(page, "Old Buildings"), "Edit"), "Edit again");
      await page.close();
      continue;
    }
    // Nothing is put together before the person says so.
    await button(form, "Merge With Nature").waitFor();
    assert.notEqual(await idOf(castle), await idOf(forest));
    await button(form, "Merge With Nature").click();
    await groupOf(page, "Nature").waitFor();
    await waitForPacks(page, ["Castle", "Forest"]);
    await form.waitFor({ state: "detached" });
    await untilFocused(button(groupOf(page, "Nature"), "Edit"), "Edit of the other one");
    assert.equal(new URL(page.url()).searchParams.get("collectionId"), await idOf(forest));
    assert.equal(await idOf(castle), await idOf(forest));
    assert.equal(changes.length, 2);
  }
});

test("AC-U191 a tag is renamed, merged and removed above the packs", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addPack(ctx, "Castle", plainAssets(3), { tags: ["old", "stone"] });
  await addPack(ctx, "Forest", plainAssets(2), { tags: ["wood"] });
  const tagsOf = async (id: string) => (await getPack(ctx, id)).tags.map((tag) => tag.name).sort();
  const page = await site.open("/?tag=old&tag=stone", {
    viewport: DESKTOP,
    expected: [/409 \(Conflict\)/],
  });
  const changes = watchChanges(page);
  const form = page.getByRole("form", { name: "Edit Tag" });
  await groupOf(page, "stone").waitFor();
  await button(groupOf(page, "old"), "Edit").click();
  // The server makes a space of the tab, and the address has the name as it is stored.
  await field(form, "Name").fill(" very\told ");
  await button(form, "Save").click();
  await page.waitForURL(/\?tag=very\+old&tag=stone$/);
  await form.waitFor({ state: "detached" });
  await button(groupOf(page, "very old"), "Edit").click();
  await field(form, "Name").fill("ancient");
  await button(form, "Save").click();
  await page.waitForURL(/\?tag=ancient&tag=stone$/);
  await form.waitFor({ state: "detached" });
  await untilFocused(button(groupOf(page, "ancient"), "Edit"), "Edit again");
  await waitForPacks(page, ["Castle"]);

  await button(groupOf(page, "ancient"), "Edit").click();
  await field(form, "Name").fill("Wood");
  await button(form, "Save").click();
  await button(form, "Merge With wood").click();
  await page.waitForURL(/\?tag=wood&tag=stone$/);
  await groupOf(page, "wood").waitFor();
  await form.waitFor({ state: "detached" });
  assert.deepEqual(await tagsOf(castle), ["stone", "wood"]);

  await button(groupOf(page, "wood"), "Edit").click();
  const sent = changes.length;
  await button(form, "Remove Tag").dblclick();
  await untilFocused(button(form, "Remove From 5 Assets"), "the question");
  assert.equal(changes.length, sent, "The first press only asks, also a double one.");
  await page.keyboard.press("Enter");
  await page.waitForURL(/\?tag=stone$/);
  await groupOf(page, "stone").waitFor();
  assert.equal(await page.locator(".group-head").count(), 1);
  assert.deepEqual(await tagsOf(castle), ["stone"]);

  await button(groupOf(page, "stone"), "Edit").click();
  await button(form, "Remove Tag").click();
  await button(form, "Remove From 3 Assets").click();
  await page.waitForURL((url) => url.search === "");
  await waitForPacks(page, ["Castle", "Forest"]);
  await untilFocused(page.getByRole("main"), "the page");
});

test(
  "AC-U130 AC-U191 the keyboard goes on at Edit, whichever answer comes last",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    for (const [name, late, early] of [
      ["ancient", "/tags/named", "/shelves"],
      ["antique", "/facets", "/activity"],
      ["aged", "/activity", "/shelves"],
    ] as const) {
      await addPack(site.ctx, `Castle ${name}`, plainAssets(2), { tags: [`old ${name}`] });
      const page = await site.open(`/?tag=old+${name}`, { viewport: DESKTOP });
      const form = page.getByRole("form", { name: "Edit Tag" });
      await button(page.locator(".group-head"), "Edit").click();
      await field(form, "Name").fill(name);
      let isSaved = false;
      const answered = page.waitForResponse((answer) => {
        isSaved ||= answer.request().method() === "PATCH";
        return isSaved && new URL(answer.url()).pathname.endsWith(early);
      });
      const held = deferred();
      await page.route(
        (url) => url.pathname.endsWith(late),
        async (route) => {
          await held.promise;
          await route.continue();
        },
      );
      await button(form, "Save").click();
      await answered;
      // The page has done what it does with that answer.
      await drawn(page);
      await drawn(page);
      held.resolve();
      await form.waitFor({ state: "detached" });
      await untilFocused(button(groupOf(page, name), "Edit"), `Edit again, with ${late} last`);
      await page.close();
    }
  },
);

test(
  "AC-U177 AC-U191 what is typed during a merge goes along to what is left",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const castle = await addPack(ctx, "Castle", plainAssets(2), {
      collection: "Buildings",
      tags: ["stone"],
    });
    await addPack(ctx, "Forest", plainAssets(2), { collection: "Nature", tags: ["wood"] });
    const { collection } = await getPack(ctx, castle);
    for (const [path, label, other, typed] of [
      [`/?collectionId=${collection?.id}`, "Edit Collection", "Nature", "Wild Nature"],
      ["/?tag=stone", "Edit Tag", "wood", "timber"],
    ] as const) {
      const page = await site.open(path, {
        viewport: DESKTOP,
        expected: [/409 \(Conflict\)/],
      });
      const form = page.getByRole("form", { name: label });
      const name = field(form, "Name");
      await button(page.locator(".group-head"), "Edit").click();
      await name.fill(other);
      await button(form, "Save").click();
      const merge = button(form, `Merge With ${other}`);
      await merge.waitFor();
      const { promise: isTyped, resolve: goOn } = deferred();
      await page.route(/\/api\/v1\/(collections|tags)\/[^/]+$/, async (route) => {
        if (route.request().method() === "PATCH") await isTyped;
        await route.continue();
      });
      const { promise: isSeen, resolve: readOn } = deferred();
      await page.route(/\/api\/v1\/facets/, async (route) => {
        await isSeen;
        await route.continue();
      });
      await merge.click();
      await name.fill(typed);
      goOn();
      // The form is that of the other one now, and the new state is still being read.
      await page.waitForURL((url) => url.search !== new URL(path, url).search);
      await untilFocused(name, "the name of what is left");
      readOn();
      await groupOf(page, other).waitFor();
      await waitForPacks(page, ["Castle", "Forest"]);
      assert.equal(await name.inputValue(), typed);
      await button(form, "Save").click();
      await groupOf(page, typed).waitFor();
      await form.waitFor({ state: "detached" });
      await page.close();
    }
    const pack = await getPack(ctx, castle);
    assert.equal(pack.collection?.name, "Wild Nature");
    assert.deepEqual(
      pack.tags.map((tag) => tag.name),
      ["timber"],
    );
  },
);

test(
  "AC-U177 AC-U191 a merge is offered only for the name that was refused",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const castle = await addPack(site.ctx, "Castle", plainAssets(2), { tags: ["stone"] });
    await addPack(site.ctx, "Forest", plainAssets(2), { tags: ["Wood"] });
    const { id: mergeInto } = await getTagNamed(site.ctx, "Wood");
    const page = await site.open("/?tag=stone", {
      viewport: DESKTOP,
      expected: [/409 \(Conflict\)/],
    });
    const form = page.getByRole("form", { name: "Edit Tag" });
    const name = field(form, "Name");
    const merge = button(form, "Merge With Wood");
    const save = form.locator('[type="submit"][aria-disabled="false"]');
    await button(page.locator(".group-head"), "Edit").click();
    const held = deferred();
    const bodies: unknown[] = [];
    await page.route(/\/api\/v1\/tags\/[^/?]+$/, async (route) => {
      if (route.request().method() === "PATCH") {
        bodies.push(route.request().postDataJSON());
        await held.promise;
      }
      await route.continue();
    });
    await name.fill("wood");
    await button(form, "Save").click();
    await name.fill("Wild");
    held.resolve();
    await save.waitFor();
    assert.equal(await merge.count(), 0);
    assert.equal(await name.inputValue(), "Wild");

    await name.fill("wood");
    await button(form, "Save").click();
    await merge.click();
    await groupOf(page, "Wood").waitFor();
    await form.waitFor({ state: "detached" });
    const { revision: _, ...sent } = bodies.at(-1) as Record<string, unknown>;
    assert.deepEqual(sent, { name: "Wood", mergeInto }, "What the button says.");
    assert.deepEqual(
      (await getPack(site.ctx, castle)).tags.map((tag) => tag.name),
      ["Wood"],
    );
  },
);

test(
  "AC-D10 AC-U191 a merge with what has another name by now is refused",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const castle = await addPack(ctx, "Castle", plainAssets(2), { tags: ["stone"] });
    await addPack(ctx, "Forest", plainAssets(2), { tags: ["Wood"] });
    const page = await site.open("/?tag=stone", {
      viewport: DESKTOP,
      expected: [/409 \(Conflict\)/],
    });
    const form = page.getByRole("form", { name: "Edit Tag" });
    const merge = button(form, "Merge With Wood");
    await button(page.locator(".group-head"), "Edit").click();
    await field(form, "Name").fill("wood");
    await button(form, "Save").click();
    await merge.waitFor();
    await renameTag(ctx, { ...(await getTagNamed(ctx, "Wood")), name: "Timber" });
    await merge.click();
    await form.getByRole("alert").getByText("nothing was merged").waitFor();
    assert.equal(await merge.count(), 0);
    assert.equal(await field(form, "Name").inputValue(), "wood");
    assert.deepEqual(
      (await getPack(ctx, castle)).tags.map((tag) => tag.name),
      ["stone"],
    );
  },
);

test("AC-U191 a merge that is refused leaves the focus on the name", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addPack(ctx, "Castle", plainAssets(2), { collection: "Buildings" });
  await addPack(ctx, "Forest", plainAssets(2), { collection: "Nature" });
  const id = (await getPack(ctx, castle)).collection?.id ?? "";
  const page = await site.open(`/?collectionId=${id}`, {
    viewport: DESKTOP,
    expected: [/409 \(Conflict\)/],
  });
  const form = page.getByRole("form", { name: "Edit Collection" });
  await button(page.locator(".group-head"), "Edit").click();
  await field(form, "Name").fill("Nature");
  await button(form, "Save").click();
  const merge = button(form, "Merge With Nature");
  await merge.waitFor();
  const { revision } = await getCollection(ctx, id);
  await renameCollection(ctx, { id, revision, name: "Theirs" });
  await merge.focus();
  await page.keyboard.press("Enter");
  await form.getByText("Now: Theirs").waitFor();
  await untilFocused(field(form, "Name"), "the name");
  assert.equal(await field(form, "Name").inputValue(), "Nature");
});

test(
  "AC-U177 AC-U191 a tag that somebody else renamed is saved from its old address",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    await addPack(ctx, "Castle", plainAssets(2), { tags: ["old", "stone"] });
    const page = await site.open("/?tag=old&tag=stone", {
      viewport: DESKTOP,
      expected: [/409 \(Conflict\)/],
    });
    const form = page.getByRole("form", { name: "Edit Tag" });
    const entries = await page.evaluate("history.length");
    await button(groupOf(page, "old"), "Edit").click();
    await field(form, "Name").fill("mine");
    const { id, revision } = await getTagNamed(ctx, "old");
    await renameTag(ctx, { id, revision, name: "theirs" });
    await button(form, "Save").click();
    await form.getByText("Now: theirs").waitFor();
    await page.waitForURL(/\?tag=theirs&tag=stone$/);
    await waitForPacks(page, ["Castle"]);
    assert.equal(await field(form, "Name").inputValue(), "mine");
    await button(form, "Save").click();
    await page.waitForURL(/\?tag=mine&tag=stone$/);
    await form.waitFor({ state: "detached" });
    await untilFocused(button(groupOf(page, "mine"), "Edit"), "Edit again");
    assert.equal((await getTagNamed(ctx, "mine")).id, id);
    assert.equal(await page.evaluate("history.length"), entries, "No step back to the old name.");
  },
);

test("AC-U191 a former name of a tag leads to the present one", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(2), { tags: ["old"] });
  const page = await site.open("/?tag=old", { viewport: DESKTOP });
  const form = page.getByRole("form", { name: "Edit Tag" });
  await button(page.locator(".group-head"), "Edit").click();
  await field(form, "Name").fill("ancient");
  const held = deferred();
  await page.route(/\/api\/v1\/tags\/[^/?]+$/, async (route) => {
    if (route.request().method() === "PATCH") await held.promise;
    await route.continue();
  });
  const saved = page.waitForResponse((answer) => answer.request().method() === "PATCH");
  await button(form, "Save").click();
  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
  held.resolve();
  await saved;
  await page.goBack();
  for (const part of ["after the rename", "from an old link"]) {
    await page.waitForURL(/\?tag=ancient$/);
    await groupOf(page, "ancient").waitFor();
    await waitForPacks(page, ["Castle"]);
    assert.equal(await page.getByText("Nothing Matches").count(), 0, part);
    await page.goto("/?tag=OLD");
  }
});

test(
  "AC-D22 AC-U191 a tag that more assets have by now is not removed before it is told",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const castle = await addPack(ctx, "Castle", plainAssets(3), { tags: ["stone", "old"] });
    const quarry = await addPack(ctx, "Quarry", plainAssets(5));
    const page = await site.open("/?tag=stone&tag=old&tagMode=any", {
      viewport: DESKTOP,
      expected: [/409 \(Conflict\)/],
    });
    const stone = groupOf(page, "stone");
    await button(stone, "Edit").click();
    await button(stone, "Remove Tag").click();
    const sure = button(stone, "Remove From 3 Assets");
    const { x, y } = await boxOf(sure);
    await editPackShown(ctx, quarry, { tags: ["stone"] });
    await page.mouse.click(x + 20, y + 10);
    await stone.getByRole("alert").getByText("is on 8 assets now").waitFor();
    await untilFocused(button(stone, "Remove Tag"), "the first question");
    // The second of two quick clicks, which was meant for the old number.
    await page.mouse.click(x + 20, y + 10);
    await untilFocused(button(stone, "Remove From 8 Assets"), "the new number");
    assert.equal((await getTagNamed(ctx, "stone")).assets, 8);

    // The library is filtered by one tag then, so all of them and any of them are the same.
    await page.keyboard.press("Enter");
    await page.waitForURL(/\?tag=old$/);
    const tagsOf = async (id: string) => (await getPack(ctx, id)).tags.map((tag) => tag.name);
    assert.deepEqual([await tagsOf(castle), await tagsOf(quarry)], [["old"], []]);
  },
);

test("AC-U191 a key that is held down answers no second question", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addPack(ctx, "Castle", plainAssets(3), { tags: ["stone"] });
  const quarry = await addPack(ctx, "Quarry", plainAssets(5));
  const page = await site.open("/?tag=stone", {
    viewport: DESKTOP,
    expected: [/409 \(Conflict\)/],
  });
  const changes = watchChanges(page);
  const stone = groupOf(page, "stone");
  await button(stone, "Edit").click();
  await button(stone, "Remove Tag").focus();
  const hold = async (): Promise<void> => {
    for (let n = 0; n < 4; n += 1) {
      await page.keyboard.down("Enter");
      await drawn(page);
    }
  };
  await hold();
  await untilFocused(button(stone, "Remove From 3 Assets"), "the question");
  assert.deepEqual(changes, []);
  await page.keyboard.up("Enter");

  await editPackShown(ctx, quarry, { tags: ["stone"] });
  await hold();
  await stone.getByRole("alert").getByText("is on 8 assets now").waitFor();
  await untilFocused(button(stone, "Remove Tag"), "the first question");
  await hold();
  await untilFocused(button(stone, "Remove Tag"), "the first question, still");
  assert.deepEqual(changes, ["removed"]);
  assert.equal((await getTagNamed(ctx, "stone")).assets, 8);
});

test(
  "AC-U191 a former name of a tag is followed on the page of a pack",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const packId = await addPack(ctx, "Castle", plainAssets(3), { tags: ["old", "wood"] });
    const { id, revision } = await getTagNamed(ctx, "old");
    await renameTag(ctx, { id, revision, name: "new" });
    const page = await site.open(`/packs/${packId}?tag=old&tag=wood`, { viewport: DESKTOP });
    await page.waitForURL(/\/packs\/[^/?]+\?tag=new&tag=wood$/);
    await page.getByRole("status").filter({ hasText: "3 Assets" }).waitFor();
    assert.equal(await page.locator("[data-asset]").count(), 3);
  },
);

test("AC-U191 a removal and Save wait for each other", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(3), { tags: ["stone", "wood"] });
  const form = (page: Page) => page.getByRole("form", { name: "Edit Tag" });
  const sure = "Remove From 3 Assets";
  for (const [tag, first, other, left] of [
    ["stone", sure, "Save", ""],
    ["wood", "Save", sure, "?tag=timber"],
  ] as const) {
    const page = await site.open(`/?tag=${tag}`, { viewport: DESKTOP });
    const changes = watchChanges(page);
    const held = deferred();
    await page.route(/\/api\/v1\/tags\/(?!named)/, async (route) => {
      await held.promise;
      await route.continue();
    });
    await button(page.locator(".group-head"), "Edit").click();
    await field(form(page), "Name").fill("timber");
    await button(form(page), "Remove Tag").click();
    await button(form(page), first).click();
    await form(page).locator('[type="submit"][aria-disabled="true"]').waitFor();
    await button(form(page), other).click({ force: true });
    held.resolve();
    await page.waitForURL((url) => url.search === left);
    await form(page).waitFor({ state: "detached" });
    assert.equal(changes.length, 1, `Only ${first}.`);
    await page.close();
  }
});

test("AC-U191 a tag that nothing has gets no heading", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(2), { tags: ["old"] });
  const page = await site.open("/?tag=older", {
    viewport: DESKTOP,
    // Only the server knows whether it is a former name of another one.
    expected: [/404 \(Not Found\)/],
  });
  await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
  assert.equal(await page.locator(".group-head:visible").count(), 0);
  await page.getByRole("button", { name: "Clear Search and Filters" }).click();
  await waitForPacks(page, ["Castle"]);
});
