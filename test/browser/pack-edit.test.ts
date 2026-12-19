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
import { drawn, plainAssets, untilFocused, waitForPacks } from "../support/library-page.ts";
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
      await merge.click();
      await name.fill(typed);
      goOn();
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
    assert.deepEqual(sent, { name: "Wood", merge: true }, "What the button says.");
    assert.deepEqual(
      (await getPack(site.ctx, castle)).tags.map((tag) => tag.name),
      ["Wood"],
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
    await button(stone, "Remove From 3 Assets").waitFor();
    await editPackShown(ctx, quarry, { tags: ["stone"] });
    await button(stone, "Remove From 3 Assets").click();
    await untilFocused(button(stone, "Remove From 8 Assets"), "the new number");
    await stone.getByRole("alert").getByText("is on 8 assets now").waitFor();
    assert.equal((await getTagNamed(ctx, "stone")).assets, 8);

    // The library is filtered by one tag then, so all of them and any of them are the same.
    await page.keyboard.press("Enter");
    await page.waitForURL(/\?tag=old$/);
    const tagsOf = async (id: string) => (await getPack(ctx, id)).tags.map((tag) => tag.name);
    assert.deepEqual([await tagsOf(castle), await tagsOf(quarry)], [["old"], []]);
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
