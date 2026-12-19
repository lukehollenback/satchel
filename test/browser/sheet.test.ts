import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { openSite, type Site } from "../support/browser.ts";
import {
  boxOf,
  cellOf,
  drawn,
  endSessionAt,
  NO_PREVIEW,
  panelOf,
  until,
  untilFocused,
} from "../support/library-page.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const PHONE = { width: 390, height: 700 };
const DESKTOP = { width: 1200, height: 420 };
const PASSWORD = "correct horse";
const REFUSED = /401 \(Unauthorized\)/;
/** How often a page asks for the activity. */
const POLL_MS = 5000;
const KEYBOARD = 300;

async function addGates(site: Site): Promise<void> {
  await addPack(site.ctx, "Castle", [
    { name: "Gate", paths: Array.from({ length: 20 }, (_, n) => `gate-${n}.dat`) },
    { name: "Wall", paths: ["wall.dat"] },
  ]);
}

async function openAsset(page: Page, name: string) {
  await cellOf(page, name).click();
  const panel = panelOf(page);
  await panel.getByRole("heading", { level: 1, name }).waitFor();
  return panel;
}

const nameField = (page: Page) => panelOf(page).getByLabel("Name", { exact: true });
const isModal = (page: Page) =>
  page.evaluate<boolean>(`document.querySelector("dialog.side-panel").matches(":modal")`);
const scrolled = (page: Page) =>
  page.evaluate<number>(`document.querySelector("dialog.side-panel").scrollTop`);

/** What the keyboard of a phone does to the page. */
const openKeyboard = (page: Page) =>
  page.evaluate(`{
    const view = window.visualViewport;
    Object.defineProperty(view, "height", { value: innerHeight - ${KEYBOARD} });
    view.dispatchEvent(new Event("resize"));
  }`);

test(
  "AC-U170 a sheet that the browser closes stays with what was typed",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addGates(site);
    const page = await site.open("/", { viewport: PHONE, expected: [NO_PREVIEW] });
    const panel = await openAsset(page, "Gate");
    await panel.getByRole("button", { name: "Edit", exact: true }).click();
    await nameField(page).fill("Old Gate");
    // A browser does this by itself when Escape or the back gesture comes again without a tap between.
    await page.evaluate(`document.querySelector("dialog.side-panel").close()`);
    await until(() => isModal(page), "the sheet to be back");
    assert.equal(await nameField(page).inputValue(), "Old Gate");
    await untilFocused(nameField(page), "the field that had it");

    await panel.getByRole("button", { name: "Cancel" }).click();
    await panel.getByRole("button", { name: "Close", exact: true }).click();
    await panel.waitFor({ state: "detached" });
    await openAsset(page, "Wall");
  },
);

test("AC-U18 the login is over a sheet that opens below it", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  await addGates(site);
  const page = await site.open("/", { viewport: DESKTOP, expected: [REFUSED, NO_PREVIEW] });
  const login = page.getByRole("dialog", { name: "Log In" });
  const logIn = async () => {
    await login.getByLabel("Password").fill(PASSWORD);
    await login.getByRole("button", { name: "Log In" }).click();
    await login.waitFor({ state: "hidden" });
  };
  await logIn();
  const panel = await openAsset(page, "Gate");
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await nameField(page).fill("Old Gate");
  await endSessionAt(page, "**/api/v1/activity");
  await page.clock.fastForward(POLL_MS);
  await login.waitFor();
  await login.getByLabel("Password").fill("correct");

  await page.setViewportSize(PHONE);
  await until(() => isModal(page), "the panel to be a sheet");
  await untilFocused(login.getByLabel("Password"), "the password");
  assert.equal(await login.getByLabel("Password").inputValue(), "correct");
  await logIn();
  assert.equal(await nameField(page).inputValue(), "Old Gate");
  await untilFocused(nameField(page), "the field that had it");
});

test("AC-U170 a sheet stands on the keyboard of the device", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addGates(site);
  const page = await site.open("/", { viewport: PHONE, expected: [NO_PREVIEW] });
  const panel = await openAsset(page, "Gate");
  const before = await boxOf(panel);
  assert.equal(Math.round(before.y + before.height), PHONE.height);
  await openKeyboard(page);
  const { y, height } = await boxOf(panel);
  assert.equal(Math.round(y + height), PHONE.height - KEYBOARD);
  assert.ok(y > 0, "What is below it can still be touched to close it.");
});

test("AC-U170 the keyboard covers no field that has the focus", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addGates(site);
  const open = () => site.open("/", { viewport: PHONE, expected: [NO_PREVIEW] });
  const assertSeen = async (field: Locator, top: number, end: number): Promise<void> => {
    const { y, height } = await boxOf(field);
    assert.ok(
      y >= top && y + height <= end,
      `It is at ${y} to ${y + height}, not ${top} to ${end}.`,
    );
  };

  const page = await open();
  const panel = await openAsset(page, "Gate");
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  const description = panel.getByLabel("Description", { exact: true });
  await description.focus();
  await openKeyboard(page);
  await assertSeen(description, (await boxOf(panel)).y, PHONE.height - KEYBOARD);

  // One that can be seen anyway stays where it is.
  const second = await open();
  await openAsset(second, "Gate");
  await panelOf(second).getByRole("button", { name: "Edit", exact: true }).click();
  await nameField(second).focus();
  const before = await scrolled(second);
  await openKeyboard(second);
  await drawn(second);
  assert.equal(await scrolled(second), before);
});

test("AC-U170 the keyboard covers no field of the filters", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addGates(site);
  const page = await site.open("/", { viewport: PHONE, expected: [NO_PREVIEW] });
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const filters = page.getByRole("dialog", { name: "Filters" });
  const tag = filters.locator("input:not([type=checkbox])").last();
  await tag.focus();
  await openKeyboard(page);
  // That button lies over the end of the sheet.
  const show = await boxOf(filters.getByRole("button", { name: /^Show/ }));
  const { y, height } = await boxOf(tag);
  assert.ok(
    y >= (await boxOf(filters)).y && y + height <= show.y,
    `It is at ${y}, above ${show.y}.`,
  );
});

test("AC-U170 a panel is at the same place when the window changes", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addGates(site);
  const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  await openAsset(page, "Gate");
  await page.evaluate(`document.querySelector("dialog.side-panel").scrollTop = 90`);
  await drawn(page);
  await page.setViewportSize({ width: 390, height: DESKTOP.height });
  await until(() => isModal(page), "the panel to be a sheet");
  assert.equal(await scrolled(page), 90);
  await page.setViewportSize(DESKTOP);
  await until(async () => !(await isModal(page)), "the panel to be in its place");
  // The browser keeps what is seen where it is, and the lines above it can break elsewhere.
  const back = await scrolled(page);
  assert.ok(Math.abs(back - 90) < 40, `It is at ${back}.`);
});
