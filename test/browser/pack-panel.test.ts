import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { savePackEntitlement } from "../../src/query/entitlements.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { editPackShown } from "../support/edits.ts";
import {
  cellOf,
  drawn,
  endSessionAt,
  infoOf,
  NO_PREVIEW,
  openInfo,
  packPanelOf,
  panelOf,
  placeOf,
  plainAssets,
  scrollTo,
  tabTo,
  until,
  untilFocused,
} from "../support/library-page.ts";
import { licenseIdOf, propose } from "../support/licenses.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const PASSWORD = "correct horse";
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
const WINDOWS = [DESKTOP, PHONE];

const button = (place: Locator, name: string | RegExp): Locator =>
  place.getByRole("button", { name, exact: true });
const headOf = (page: Page): Locator => page.locator(".pack-head");
const editForm = (page: Page): Locator =>
  packPanelOf(page).getByRole("form", { name: "Edit Pack" });
const purchaseForm = (page: Page): Locator =>
  packPanelOf(page).getByRole("form", { name: "Purchase" });
const field = (form: Locator, name: string): Locator => form.getByLabel(name, { exact: true });
const question = (page: Page): Locator =>
  page.getByRole("region", { name: "Changes Not Saved", exact: true });
const searchOf = (page: Page): string => new URL(page.url()).search;
/** A step back in the history takes the browser a moment longer than the page. */
const untilSearch = (page: Page, search: string): Promise<void> =>
  until(async () => searchOf(page) === search, `the address with "${search}"`);
const gone = (place: Locator): Promise<void> => place.waitFor({ state: "detached" });
const untilOpen = (page: Page, isOpen: boolean): Promise<void> =>
  infoOf(page)
    .and(page.locator(`[aria-expanded="${isOpen}"]`))
    .waitFor();

/** A pack with a license, so that a purchase can be noted. */
async function addCastle(site: Site, count = 30): Promise<string> {
  const packId = await addPack(site.ctx, "Castle", plainAssets(count), { collection: "Rocks" });
  await propose(site.ctx, packId, await licenseIdOf(site.ctx, "mit"));
  return packId;
}

/** A press beside a sheet, where the page is seen above it. */
const pressBeside = (page: Page): Promise<void> => page.mouse.click(PHONE.width / 2, 6);

test("AC-U212 AC-U214 Info opens the panel of a pack and closes it", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  for (const viewport of WINDOWS) {
    const page = await site.open(`/packs/${packId}`, { viewport, expected: [NO_PREVIEW] });
    const panel = packPanelOf(page);
    await untilOpen(page, false);
    await tabTo(page, infoOf(page));
    await page.keyboard.press("Enter");
    await panel.getByRole("heading", { level: 1, name: "Castle" }).waitFor();
    await untilFocused(panel, "the panel");
    await untilOpen(page, true);
    await untilSearch(page, `?info=pack%3A${packId}`);

    await page.reload();
    await panel.getByRole("heading", { name: "License Terms" }).waitFor();
    await button(panel, "Close").click();
    await gone(panel);
    await untilSearch(page, "");
    await untilFocused(infoOf(page), "what opens it");
    await page.goBack();
    await panel.waitFor();
    await page.keyboard.press("Escape");
    await gone(panel);
    await untilFocused(infoOf(page), "what opens it, after Escape");

    await page.keyboard.press("Enter");
    await untilFocused(panel, "the panel");
    await page.goBack();
    await gone(panel);
    await openInfo(page);
    if (viewport === PHONE) await pressBeside(page);
    else await infoOf(page).click();
    await gone(panel);
    await untilFocused(infoOf(page), "what opens it, after a second press");
    await page.close();
  }
});

test("AC-U212 only one panel is beside a pack", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  const { collection } = await getPack(site.ctx, packId);
  const page = await site.open(`/packs/${packId}?collectionId=${collection?.id}`, {
    viewport: DESKTOP,
    expected: [NO_PREVIEW],
  });
  await openInfo(page);
  await cellOf(page, "Stone 3").click();
  await panelOf(page).getByRole("heading", { level: 1, name: "Stone 3" }).waitFor();
  await untilFocused(panelOf(page), "the panel of the asset");
  assert.equal(await packPanelOf(page).count(), 0);
  await untilOpen(page, false);
  const asset = new URL(page.url()).searchParams.get("asset");
  await openInfo(page);
  await untilFocused(packPanelOf(page), "the panel of the pack");
  assert.equal(await panelOf(page).count(), 0);
  assert.equal(new URL(page.url()).searchParams.get("asset"), null);

  // The search stays on the page, and so does the panel.
  await page.getByRole("searchbox").fill("Stone 2");
  await page.waitForURL(/query=Stone\+2/);
  await packPanelOf(page).waitFor();
  const back = page.getByRole("link", { name: "← Library" });
  assert.doesNotMatch((await back.getAttribute("href")) ?? "", /info/);

  await page.goto(`/packs/${packId}?info=true&asset=${asset}`);
  await panelOf(page).getByRole("heading", { level: 1, name: "Stone 3" }).waitFor();
  assert.equal(await packPanelOf(page).count(), 0);
  // Closing the asset brings no other panel.
  await button(panelOf(page), "Close").click();
  await gone(panelOf(page));
  await drawn(page);
  assert.equal(await packPanelOf(page).count(), 0);
});

test("AC-U213 AC-U214 Edit shows the form in the panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  for (const viewport of WINDOWS) {
    const page = await site.open(`/packs/${packId}`, { viewport, expected: [NO_PREVIEW] });
    const { vendor: before } = await getPack(site.ctx, packId);
    const form = editForm(page);
    const panel = packPanelOf(page);
    const edit = button(headOf(page), "Edit");
    for (const way of ["Save", "Cancel"]) {
      const vendor = `${way} at ${viewport.width}`;
      await edit.click();
      await untilFocused(field(form, "Name"), "the first field");
      await field(form, "Vendor").fill(vendor);
      // The head says what is saved.
      await headOf(page).getByRole("heading", { level: 1, name: "Castle" }).waitFor();
      assert.equal(await headOf(page).getByText(vendor).count(), 0);
      await button(form, way).click();
      await gone(panel);
      await untilFocused(edit, "Edit");
      await untilSearch(page, "");
      await headOf(page)
        .getByText(way === "Save" ? vendor : `Save at ${viewport.width}`)
        .waitFor();
    }
    assert.notEqual((await getPack(site.ctx, packId)).vendor, before);

    await openInfo(page);
    await button(panel, "Edit").click();
    await untilFocused(field(form, "Name"), "the first field");
    await button(form, "Cancel").click();
    await gone(form);
    await untilFocused(button(panel, "Edit"), "Edit of the panel");
    if (viewport === DESKTOP) {
      // The one in the head does the same while the info is open.
      await edit.click();
      await untilFocused(field(form, "Name"), "the first field");
      await edit.click();
      await untilFocused(field(form, "Name"), "the first field again");
      await button(form, "Cancel").click();
      await gone(form);
      await panel.getByRole("heading", { level: 1, name: "Castle" }).waitFor();
    }
    await button(panel, "Close").click();
    await gone(panel);
    await untilFocused(infoOf(page), "Info");
    await page.close();
  }
});

test("AC-U213 nothing closes a form of the pack by mistake", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  for (const viewport of WINDOWS) {
    const page = await site.open(`/packs/${packId}`, { viewport, expected: [NO_PREVIEW] });
    const tryToClose = async (form: Locator): Promise<void> => {
      await page.keyboard.press("Escape");
      if (viewport === PHONE) await pressBeside(page);
      // Not in a field, which has Escape for itself.
      await button(packPanelOf(page), "Close").focus();
      await page.keyboard.press("Escape");
      await drawn(page);
      assert.equal(await form.count(), 1);
    };
    await button(headOf(page), "Edit").click();
    await tryToClose(editForm(page));
    await button(editForm(page), "Cancel").click();
    await gone(packPanelOf(page));
    const panel = await openInfo(page);
    await button(panel, "Add Purchase").click();
    await tryToClose(purchaseForm(page));
    await page.close();
  }
});

test("AC-U213 an asset waits for what was typed about a pack", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  for (const about of ["pack", "purchase"] as const) {
    const page = await site.open(`/packs/${packId}`, {
      viewport: DESKTOP,
      expected: [NO_PREVIEW],
    });
    const form = about === "pack" ? editForm(page) : purchaseForm(page);
    const typed = field(form, about === "pack" ? "Vendor" : "Account");
    const open = async (): Promise<void> => {
      if (about === "pack") await button(headOf(page), "Edit").click();
      else await button(await openInfo(page), "Add Purchase").click();
    };
    const stone = cellOf(page, "Stone 3");
    const openedStone = panelOf(page).getByRole("heading", { level: 1, name: "Stone 3" });

    // Without a change there is nothing to ask, and the form is gone.
    await open();
    await stone.click();
    await openedStone.waitFor();
    await button(panelOf(page), "Close").click();
    await gone(panelOf(page));
    await openInfo(page);
    assert.equal(await form.count(), 0);
    await infoOf(page).click();
    await gone(packPanelOf(page));

    await open();
    await typed.fill("Team");
    await stone.click();
    await button(question(page), "Keep Editing").click();
    await gone(question(page));
    await untilFocused(typed, "the field");
    assert.equal(await typed.inputValue(), "Team");
    await untilSearch(page, about === "pack" ? "?edit=true" : `?info=pack%3A${packId}`);

    // Closed, another page and back, and nothing is lost.
    await button(packPanelOf(page), "Close").click();
    await gone(packPanelOf(page));
    await infoOf(page).click();
    assert.equal(await typed.inputValue(), "Team");
    await page.getByRole("link", { name: "← Library" }).click();
    await page.getByRole("link", { name: "Castle", exact: true }).first().click();
    await typed.waitFor();
    assert.equal(await typed.inputValue(), "Team");

    await stone.click();
    await button(question(page), "Discard Changes").click();
    await openedStone.waitFor();
    await untilFocused(panelOf(page), "the panel of the asset");
    await openInfo(page);
    assert.equal(await form.count(), 0);
    await page.close();
  }
});

test("AC-U213 the pack waits for what was typed about an asset", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP, expected: [NO_PREVIEW] });
  await cellOf(page, "Stone 3").click();
  await button(panelOf(page), "Edit").click();
  const name = panelOf(page).getByLabel("Name", { exact: true });
  await name.fill("Old Stone");
  await button(headOf(page), "Edit").click();
  await button(question(page), "Keep Editing").click();
  await untilFocused(name, "the field");
  assert.equal(await name.inputValue(), "Old Stone");
  assert.equal(await packPanelOf(page).count(), 0);

  await infoOf(page).click();
  await button(question(page), "Discard Changes").click();
  await packPanelOf(page).getByRole("heading", { name: "License Terms" }).waitFor();
  // That "Edit" was pressed before is over.
  assert.equal(await editForm(page).count(), 0);
});

test("AC-U213 a form that was saved on the way closes its panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP, expected: [NO_PREVIEW] });
  await button(headOf(page), "Edit").click();
  await field(editForm(page), "Vendor").fill("Stone Works");
  const held = deferred();
  await page.route(/\/api\/v1\/packs\/[^/]+$/, async (route) => {
    if (route.request().method() === "PATCH") await held.promise;
    await route.continue();
  });
  await button(editForm(page), "Save").click();
  await page.getByRole("link", { name: "← Library" }).click();
  await page.getByRole("link", { name: "Castle", exact: true }).first().click();
  await editForm(page).waitFor();
  held.resolve();
  await gone(packPanelOf(page));
  await headOf(page).getByText("Stone Works").waitFor();
  await untilSearch(page, "");
});

/** Opens a pack from the library, so that there is a page to go back to. */
async function enter(page: Page, name = "Castle"): Promise<void> {
  await page.getByRole("link", { name, exact: true }).first().click();
  await infoOf(page).waitFor();
}

const leave = (page: Page): Promise<void> => page.getByRole("link", { name: "← Library" }).click();

const closePanel = async (panel: Locator): Promise<void> => {
  await button(panel, "Close").click();
  await gone(panel);
};

test(
  "AC-U213 the form of a pack begins only when it takes the place of an asset",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    // Only an imported pack is there to review.
    await refreshPackStatus(site.ctx, await addCastle(site));
    for (const way of ["back", "Close", "another asset"]) {
      const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
      await enter(page);
      await button(headOf(page), "Mark as Reviewed").waitFor();
      await cellOf(page, "Stone 3").click();
      await button(panelOf(page), "Edit").click();
      await field(panelOf(page), "Name").fill("Old Stone");
      await button(headOf(page), "Edit").click();
      await question(page).waitFor();
      if (way === "back") {
        await page.goBack();
        await gone(question(page));
        await untilFocused(field(panelOf(page), "Name"), "the field");
        await closePanel(panelOf(page));
      } else if (way === "Close") {
        await closePanel(panelOf(page));
        await untilFocused(page.getByRole("main"), "the page");
      } else {
        await cellOf(page, "Stone 5").click();
        await button(question(page), "Discard Changes").click();
        await panelOf(page).getByRole("heading", { level: 1, name: "Stone 5" }).waitFor();
        await closePanel(panelOf(page));
      }
      assert.equal(await button(headOf(page), "Mark as Reviewed").count(), 1, way);
      const panel = await openInfo(page);
      await panel.getByRole("heading", { name: "License Terms" }).waitFor();
      assert.equal(await editForm(page).count(), 0, way);
      await closePanel(panel);
      await leave(page);
      await enter(page);
      await drawn(page);
      assert.equal(await packPanelOf(page).count(), 0, way);
      await page.close();
    }
  },
);

test(
  "AC-U213 the form of a pack waits for what was typed about its purchase",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addCastle(site);
    for (const way of ["the panel", "the head", "the head, with the panel closed"]) {
      const page = await site.open(`/packs/${packId}`, {
        viewport: DESKTOP,
        expected: [NO_PREVIEW],
      });
      const panel = await openInfo(page);
      const account = field(purchaseForm(page), "Account");
      const isClosed = way.endsWith("closed");
      const pressEdit = (): Promise<void> =>
        button(way === "the panel" ? panel.locator(".side-top") : headOf(page), "Edit").click();

      // Nothing was typed, so there is nothing to ask.
      await button(panel, "Add Purchase").click();
      await purchaseForm(page).waitFor();
      await pressEdit();
      await untilFocused(field(editForm(page), "Name"), "the first field");
      await button(editForm(page), "Cancel").click();
      await button(panel, "Add Purchase").click();
      await account.fill("Team");
      if (isClosed) await closePanel(panel);

      await pressEdit();
      await button(question(page), "Keep Editing").waitFor();
      assert.equal(await account.inputValue(), "Team", way);
      assert.equal(await editForm(page).count(), 0, way);
      // A second press changes nothing about that.
      await pressEdit();
      await untilFocused(button(question(page), "Keep Editing"), "the question");
      await button(question(page), "Keep Editing").click();
      await gone(question(page));
      assert.equal(await account.inputValue(), "Team", way);
      if (!isClosed) await untilFocused(account, "the field");
      await untilSearch(page, `?info=pack%3A${packId}`);

      if (isClosed) await closePanel(panel);
      await pressEdit();
      await button(question(page), "Discard Changes").click();
      await untilFocused(field(editForm(page), "Name"), "the first field of the pack");
      await button(editForm(page), "Cancel").click();
      if (isClosed) {
        await gone(panel);
        await openInfo(page);
      }
      await button(panel, "Add Purchase").waitFor();
      assert.equal(await purchaseForm(page).count(), 0, way);
      await page.close();
    }
  },
);

test("AC-U213 back leaves a pack after any number of edits", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addCastle(site);
  const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  const form = editForm(page);
  const atLibrary = () => page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
  await enter(page);
  for (const [n, way] of ["Save", "Cancel", "Save"].entries()) {
    await button(headOf(page), "Edit").click();
    await field(form, "Vendor").fill(`Stone ${n}`);
    await button(form, way).click();
    await gone(packPanelOf(page));
    await untilSearch(page, "");
  }
  await page.goBack();
  await atLibrary();

  // Forward shows the pack, and then the form.
  await page.goForward();
  await infoOf(page).waitFor();
  assert.equal(await packPanelOf(page).count(), 0);
  await page.goForward();
  await form.waitFor();
  await field(form, "Version").fill("2.1");
  await page.goBack();
  await gone(packPanelOf(page));
  await page.goForward();
  await form.waitFor();
  assert.equal(await field(form, "Version").inputValue(), "2.1");

  // Who goes on after a question does not collect addresses either.
  await cellOf(page, "Stone 3").click();
  await button(question(page), "Keep Editing").click();
  await gone(question(page));
  await button(form, "Save").click();
  await gone(packPanelOf(page));
  await page.goBack();
  await atLibrary();
});

test(
  "AC-U213 a pack without a license has nothing typed about a purchase",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addCastle(site);
    // Only the license of an imported pack can be changed.
    await refreshPackStatus(site.ctx, packId);
    for (const isOpen of [true, false]) {
      await propose(site.ctx, packId, await licenseIdOf(site.ctx, "mit"));
      const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
      await enter(page);
      await button(await openInfo(page), "Add Purchase").click();
      await field(purchaseForm(page), "Account").fill("Team");
      if (!isOpen) await closePanel(packPanelOf(page));
      await editPackShown(site.ctx, packId, { licenseId: null });
      await page.clock.fastForward(5000);
      await page.getByRole("button", { name: "Show Changes", exact: true }).click();
      await headOf(page).getByText("MIT License").first().waitFor({ state: "detached" });
      if (isOpen) await gone(purchaseForm(page));
      await cellOf(page, "Stone 3").click();
      await panelOf(page).getByRole("heading", { level: 1, name: "Stone 3" }).waitFor();
      assert.equal(await question(page).count(), 0);
      await closePanel(panelOf(page));
      await leave(page);
      await enter(page);
      await drawn(page);
      assert.equal(await packPanelOf(page).count(), 0);
      await page.close();
    }
  },
);

test("AC-U212 Info leads to the question that waits", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP, expected: [NO_PREVIEW] });
  await cellOf(page, "Stone 3").click();
  await button(panelOf(page), "Edit").click();
  await field(panelOf(page), "Name").fill("Old Stone");
  for (const press of ["first", "second", "third"]) {
    await infoOf(page).click();
    await untilFocused(button(question(page), "Keep Editing"), `the question, ${press} press`);
    assert.equal(await infoOf(page).getAttribute("aria-expanded"), "false", press);
    assert.equal(await field(panelOf(page), "Name").inputValue(), "Old Stone");
  }
  await button(question(page), "Discard Changes").click();
  await packPanelOf(page).waitFor();
  await untilOpen(page, true);
});

test("AC-U213 Edit goes on with the form that waits for an answer", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP, expected: [NO_PREVIEW] });
  for (const opener of ["Info", "Edit"]) {
    if (opener === "Info") await button(await openInfo(page), "Edit").click();
    else await button(headOf(page), "Edit").click();
    await field(editForm(page), "Vendor").fill(`Stone Works ${opener}`);
    await cellOf(page, "Stone 3").click();
    await question(page).waitFor();
    await button(headOf(page), "Edit").click();
    await gone(question(page));
    await untilFocused(field(editForm(page), "Name"), "the first field");
    assert.equal(await field(editForm(page), "Vendor").inputValue(), `Stone Works ${opener}`);
    await button(editForm(page), "Save").click();
    await gone(editForm(page));
    if (opener === "Info") {
      await packPanelOf(page).getByRole("heading", { name: "License Terms" }).waitFor();
      await closePanel(packPanelOf(page));
    } else await gone(packPanelOf(page));
  }
});

test("AC-U213 a form without anything typed is gone with the page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addCastle(site);
  const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  await enter(page);
  for (const opener of ["Edit", "Add Purchase"]) {
    for (const way of ["← Library", "Settings"]) {
      if (opener === "Edit") await button(headOf(page), "Edit").click();
      else await button(await openInfo(page), opener).click();
      await packPanelOf(page).getByRole("form").waitFor();
      await page.getByRole("link", { name: way, exact: true }).click();
      await gone(packPanelOf(page));
      if (way === "Settings")
        await page.getByRole("link", { name: "Library", exact: true }).click();
      await enter(page);
      await drawn(page);
      assert.equal(await packPanelOf(page).count(), 0, `${opener}, ${way}`);
      const panel = await openInfo(page);
      assert.equal(await panel.getByRole("form").count(), 0, `${opener}, ${way}`);
      await closePanel(panel);
    }
  }
});

test("AC-U213 what was typed about two packs stays apart", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addCastle(site);
  await addPack(site.ctx, "Quarry", plainAssets(5));
  const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  const vendor = field(editForm(page), "Vendor");
  for (const name of ["Castle", "Quarry"]) {
    await enter(page, name);
    await drawn(page);
    assert.equal(await packPanelOf(page).count(), 0, name);
    await button(headOf(page), "Edit").click();
    await vendor.fill(`Typed in ${name}`);
    await leave(page);
  }
  for (const name of ["Castle", "Quarry"]) {
    await enter(page, name);
    await vendor.waitFor();
    assert.equal(await vendor.inputValue(), `Typed in ${name}`);
    await button(editForm(page), "Save").click();
    await gone(packPanelOf(page));
    await headOf(page).getByText(`Typed in ${name}`).waitFor();
    await leave(page);
  }
});

test("AC-U177 AC-U213 what was typed about a pack survives a login", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  const packId = await addCastle(site);
  for (const viewport of WINDOWS) {
    const page = await site.open(`/packs/${packId}`, {
      viewport,
      expected: [NO_PREVIEW, /401 \(Unauthorized\)/],
    });
    const dialog = page.getByRole("dialog", { name: "Log In" });
    const logIn = async (): Promise<void> => {
      await dialog.getByLabel("Password").fill(PASSWORD);
      await button(dialog, "Log In").click();
      await dialog.waitFor({ state: "hidden" });
    };
    await logIn();
    for (const about of ["pack", "purchase"]) {
      const isPack = about === "pack";
      const form = isPack ? editForm(page) : purchaseForm(page);
      const typed = field(form, isPack ? "Vendor" : "Account");
      const text = `${about} at ${viewport.width}`;
      if (isPack) await button(headOf(page), "Edit").click();
      else
        await button((await openInfo(page)).locator(".purchase-part"), /Edit|Add Purchase/).click();
      await typed.fill(text);
      await endSessionAt(page, isPack ? "**/api/v1/packs/*" : "**/api/v1/packs/*/entitlement");
      await button(form, "Save").click();
      await logIn();
      await form
        .getByRole("alert")
        .getByText(/session had ended/)
        .waitFor();
      assert.equal(await typed.inputValue(), text);
      await button(form, "Save").click();
      await gone(form);
      await (isPack ? headOf(page) : packPanelOf(page)).getByText(text).waitFor();
    }
    await page.context().clearCookies();
    await page.close();
  }
});

test("AC-U214 the list stays when the panel of a pack comes and goes", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site, 900);
  for (const width of [1400, 1024]) {
    for (const way of ["Info", "Edit"]) {
      const viewport = { width, height: 900 };
      const page = await site.open(`/packs/${packId}`, { viewport, expected: [NO_PREVIEW] });
      await cellOf(page, "Stone 0").waitFor();
      const opener = button(headOf(page), way);
      await scrollTo(page, 1500);
      const before = await placeOf(page);
      // The pointer does not reach it there, and the keyboard would scroll to it.
      await opener.dispatchEvent("click");
      await packPanelOf(page).waitFor();
      const assertKept = async (when: string): Promise<void> => {
        for (let frames = 0; frames < 3; frames += 1) await drawn(page);
        const { y } = await placeOf(page, before.id);
        const told = `${when} with ${way} at ${width} px: from ${before.y} to ${y}`;
        assert.ok(Math.abs(y - before.y) <= 1, told);
      };
      await assertKept("opened");
      await button(packPanelOf(page), "Close").click();
      await gone(packPanelOf(page));
      await assertKept("closed");
      // Nobody sees the button now.
      await untilFocused(page.getByRole("main"), "the page");
      await page.close();
    }
  }
});

test("AC-U214 nothing in the panel of a pack is cut off", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const long = "A_very_long_name_without_any_room_".repeat(8);
  const packId = await addCastle(site);
  await editPackShown(site.ctx, packId, { name: long, description: long, tags: [long] });
  const entitlement = { store: long, account: long, notes: long };
  await savePackEntitlement(site.ctx, { packId, revision: null, entitlement });
  for (const width of [320, 390, 900, 1024, 1400]) {
    const viewport = { width, height: 800 };
    const page = await site.open(`/packs/${packId}`, { viewport, expected: [NO_PREVIEW] });
    const assertWhole = async (what: string): Promise<void> => {
      for (const place of ["main", "dialog[open]"]) {
        const isWhole = `(({ scrollWidth, clientWidth }) => scrollWidth <= clientWidth)(
          document.querySelector("${place}"))`;
        assert.ok(await page.evaluate(isWhole), `${what} in ${place} at ${width} px`);
      }
    };
    const panel = await openInfo(page);
    await assertWhole("The info");
    await button(panel.locator(".purchase-part"), "Edit").click();
    await purchaseForm(page).waitFor();
    await assertWhole("The purchase");
    await button(purchaseForm(page), "Cancel").click();
    await button(panel, "Edit").first().click();
    await editForm(page).waitFor();
    await assertWhole("The form");
    await page.close();
  }
});

test("AC-U214 the focus finds the page in a window that got small", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addCastle(site, 900);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP, expected: [NO_PREVIEW] });
  await openInfo(page);
  await scrollTo(page, 1500);
  await page.setViewportSize(PHONE);
  await page.locator("dialog:modal").waitFor();
  await page.keyboard.press("Escape");
  await gone(packPanelOf(page));
  await untilFocused(page.getByRole("main"), "the page");
});
