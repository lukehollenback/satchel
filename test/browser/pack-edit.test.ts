import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";
import { ensureLicense } from "../../src/query/licenses.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { editPackShown } from "../support/edits.ts";
import {
  drawn,
  packPanelOf,
  pathOfInfo,
  placeOf,
  plainAssets,
  scrollTo,
  seen,
  tabTo,
  untilFocused,
  waitForPacks,
} from "../support/library-page.ts";
import { addPack } from "../support/searchable-packs.ts";
import { button, DESKTOP, field, gone, PHONE } from "../support/side-panels.ts";
import { watchChanges } from "../support/watch-changes.ts";

// What is edited about a pack (spec §11, AC-U175). What holds for every form that is in a panel is in
// `side-panels.test.ts`.

const TEST_TIMEOUT = { timeout: 60_000 };

const formOf = (page: Page): Locator =>
  packPanelOf(page).getByRole("form", { name: "Edit Pack", exact: true });

/** The values of a pack that a person can edit. */
async function valuesOf({ ctx }: Site, packId: string) {
  const pack = await getPack(ctx, packId);
  const { name, sourceUrl, version, description, status } = pack;
  return {
    name,
    vendor: pack.vendor?.name ?? null,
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
    const page = await site.open(pathOfInfo(packId), { viewport });
    const { keyboard } = page;
    const panel = packPanelOf(page);
    const form = formOf(page);
    await button(panel, "Edit").waitFor();
    await tabTo(page, button(panel, "Edit"));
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
    await panel.getByRole("heading", { level: 1, name }).waitFor();
    await form.waitFor({ state: "detached" });
    await untilFocused(button(panel, "Edit"), "Edit again");
    for (const text of [
      "Stone Works",
      "Buildings",
      "2.1",
      "Zero License",
      "Not Confirmed",
      "Source",
    ]) {
      await panel.getByText(text, { exact: true }).first().waitFor();
    }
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
    await page.goto("/");
    await page.getByRole("heading", { level: 2, name, exact: true }).waitFor();
    await page.close();
  }
});

test("AC-U176 nothing of a pack is a field before Edit", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(2), { collection: "Buildings" });
  const page = await site.open(pathOfInfo(packId), { viewport: DESKTOP });
  const changes = watchChanges(page);
  const panel = packPanelOf(page);
  const before = await getPack(site.ctx, packId);
  await panel.getByRole("heading", { level: 1, name: "Castle" }).click();
  assert.equal(await panel.locator("input, select, textarea").count(), 0);
  await button(panel, "Edit").click();
  const form = formOf(page);
  await field(form, "Name").fill("Fort");
  await field(form, "Collection").fill("");
  await button(form, "Cancel").click();
  await form.waitFor({ state: "detached" });
  await untilFocused(button(panel, "Edit"), "Edit again");
  await button(panel, "Edit").click();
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
  const page = await site.open(pathOfInfo(packId), {
    viewport: DESKTOP,
    expected: [/400 \(Bad Request\)/, /409 \(Conflict\)/],
  });
  const panel = packPanelOf(page);
  const form = formOf(page);
  await button(panel, "Edit").click();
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
  await panel.getByRole("heading", { level: 1, name: "Fort" }).waitFor();
  assert.equal((await getPack(site.ctx, packId)).vendor?.name, "Stone Works");
});

test(
  "AC-U177 the panel of a pack says what is refused, and keeps the rest",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    // As many as a pack can have (AC-D20).
    const tags = Array.from({ length: 100 }, (_, n) => `tag ${n}`);
    const packId = await addPack(site.ctx, "Castle", plainAssets(2), { tags });
    const page = await site.open(pathOfInfo(packId), {
      viewport: DESKTOP,
      expected: [/400 \(Bad Request\)/, /409 \(Conflict\)/],
    });
    const panel = packPanelOf(page);
    const form = formOf(page);
    await button(panel, "Edit").click();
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
      [pack.description, pack.vendor?.name, pack.sourceUrl],
      ["Walls.", "Stone Works", "https://example.com/castle"],
    );
    assert.deepEqual(
      pack.tags.map((tag) => tag.name).sort(),
      [...tags.filter((name) => name !== "tag 7"), "half"].sort(),
    );
  },
);

test("AC-U175 a pack that no longer matches keeps its panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(3), { collection: "Buildings" });
  await addPack(site.ctx, "Forest", plainAssets(2), { collection: "Buildings" });
  const { collection } = await getPack(site.ctx, packId);
  const page = await site.open(`/?collectionId=${collection?.id}&info=pack:${packId}`, {
    viewport: DESKTOP,
  });
  await waitForPacks(page, ["Castle", "Forest"]);
  await button(packPanelOf(page), "Edit").click();
  await field(formOf(page), "Collection").fill("Houses");
  await button(formOf(page), "Save").click();
  await gone(formOf(page));
  await packPanelOf(page).getByText("Houses", { exact: true }).waitFor();
  await waitForPacks(page, ["Forest"]);
  await untilFocused(button(packPanelOf(page), "Edit"), "Edit again");
});

test(
  "AC-U130 who went on in the list stays there when a form beside it closes",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(900), { collection: "Rocks" });
    const { collection } = await getPack(site.ctx, packId);
    for (let n = 1; n <= 12; n += 1) {
      await addPack(site.ctx, `Pack ${n}`, plainAssets(60), { collection: "Rocks" });
    }
    for (const info of [`pack:${packId}`, `collection:${collection?.id}`]) {
      for (const way of ["Save", "Save, then a cell", "Cancel"]) {
        const page = await site.open(`/?collectionId=${collection?.id}&info=${info}`, {
          viewport: DESKTOP,
        });
        const panel = page.locator(".side-panel");
        const form = panel.getByRole("form");
        await button(panel, "Edit").click();
        await field(form, "Name").fill(`${info} ${way}`);
        const held = deferred();
        await page.route(/\/api\/v1\/(packs|collections)\/[^/]+$/, async (route) => {
          if (route.request().method() === "PATCH") await held.promise;
          await route.continue();
        });
        await button(form, way === "Cancel" ? "Cancel" : "Save").focus();
        if (way !== "Cancel") await page.keyboard.press("Enter");
        await scrollTo(page, 1500);
        const cell = page.locator(`[data-asset="${(await seen(page, "whole"))[0]}"]`);
        if (way === "Save, then a cell") {
          await cell.focus();
          await drawn(page);
        }
        const before = await placeOf(page);
        if (way === "Cancel") await page.keyboard.press("Enter");
        held.resolve();
        await gone(form);
        await drawn(page);
        await drawn(page);
        const isInList = way === "Save, then a cell";
        await untilFocused(isInList ? cell : button(panel, "Edit"), "where the person is");
        const { y } = await placeOf(page, before.id);
        const told = `${info}, ${way}: from ${before.y} to ${y}`;
        // The browser scrolls by whole pixels.
        assert.ok(Math.abs(y - before.y) <= 1, told);
        await page.close();
      }
    }
  },
);

test("AC-D16 AC-U175 a pack is set aside and taken back in its panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(2));
  const page = await site.open(pathOfInfo(packId), { viewport: DESKTOP });
  const panel = packPanelOf(page);
  const choose = async (label: string): Promise<void> => {
    await button(panel, "Edit").click();
    await field(formOf(page), "Status").selectOption({ label });
    await button(formOf(page), "Save").click();
    await gone(formOf(page));
  };
  await choose("Ignored");
  await panel.getByText("Ignored", { exact: true }).waitFor();
  assert.equal((await getPack(site.ctx, packId)).status, "ignored");
  await choose("Imported");
  await page.locator("[data-asset]").nth(1).waitFor();
  // The panel and the list are read one by one.
  await panel.getByText("Ignored", { exact: true }).waitFor({ state: "detached" });
});
