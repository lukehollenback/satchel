import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { type Settings, settingsSchema } from "../../src/api/contract.ts";
import { openSite } from "../support/browser.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
/** How often a page asks for the activity. */
const POLL_MS = 5000;
const SETTINGS = "**/api/v1/settings";
const TOOLS = ["SEVENZIP_PATH", "FFMPEG_PATH", "BLENDER_PATH"];

/** The setting that has this name on the page. */
const setting = (page: Page, name: string): Locator =>
  page
    .getByRole("main")
    .locator("dl > div")
    .filter({ has: page.getByText(name, { exact: true }) });

const noPassword = (page: Page): Locator =>
  page
    .getByRole("main")
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name: "No Password Set" }) });

/** Starts Satchel anew with other settings, as far as a page can tell. */
async function answerWith(page: Page, change: (settings: Settings) => Settings): Promise<void> {
  await page.route(SETTINGS, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ json: change(settingsSchema.parse(await response.json())) });
  });
}

/** What is said about the tools with a glyph beside it. */
const statesWithGlyph = (page: Page): Promise<string[]> =>
  page.locator(".state:has(.glyph)").allTextContents();

const withPassword = (settings: Settings): Settings => ({ ...settings, hasPassword: true });

test("AC-A3 Settings lists each optional tool as missing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/settings");
  for (const [place, name] of ["7-Zip", "FFmpeg", "Blender"].entries()) {
    const tool = setting(page, name);
    await tool.getByText("Missing", { exact: true }).waitFor();
    await tool.getByText(TOOLS[place] ?? "", { exact: true }).waitFor();
  }
  assert.equal(await page.getByText("Found", { exact: true }).count(), 0);
  assert.deepEqual(await statesWithGlyph(page), ["Missing", "Missing", "Missing"]);
});

test("AC-U121 Settings says what is set", TEST_TIMEOUT, async (t) => {
  const absent = join(import.meta.dirname, "<b>absent</b>");
  const site = await openSite(t, { env: { SEVENZIP_PATH: process.execPath, FFMPEG_PATH: absent } });
  const page = await site.open("/settings");
  for (const [name, path, variable] of [
    ["Library", join(site.root, "library"), "LIBRARY_ROOT"],
    ["Data", join(site.root, "data"), "DATA_DIR"],
    ["7-Zip", process.execPath, "SEVENZIP_PATH"],
  ] as const) {
    await setting(page, name).getByText(path, { exact: true }).waitFor();
    await setting(page, name).getByText(variable, { exact: true }).waitFor();
  }
  const downloads = join(site.root, "library", "downloads");
  await setting(page, "Downloads").getByText(downloads, { exact: true }).waitFor();
  await setting(page, "7-Zip").getByText("Found", { exact: true }).waitFor();
  await setting(page, "FFmpeg").getByText("Missing", { exact: true }).waitFor();
  // Nothing is the matter with a tool that is there.
  assert.deepEqual(await statesWithGlyph(page), ["Missing", "Missing"]);
  await setting(page, "FFmpeg").getByText(absent, { exact: true }).waitFor();

  const password = setting(page, "Password");
  await password.getByText("Off", { exact: true }).waitFor();
  await noPassword(page).getByText("Anyone on the network can change the library.").waitFor();
  await password.getByText("UI_PASSWORD", { exact: true }).waitFor();
  // Nothing of it can be changed here. The export only writes a backup.
  const controls = page.getByRole("main").locator("button, input, select, textarea");
  assert.deepEqual(await controls.allTextContents(), [
    "System",
    "Light",
    "Dark",
    "Export Sidecars",
  ]);
});

test("AC-U121 Settings says that a password is set", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: "correct horse" } });
  const page = await site.open("/settings", { expected: [/401 \(Unauthorized\)/] });
  await page.getByLabel("Password").fill("correct horse");
  await page.getByRole("button", { name: "Log In" }).click();
  const password = setting(page, "Password");
  await password.getByText("On", { exact: true }).waitFor();
  await password.getByRole("button", { name: "Log Out" }).waitFor();
  assert.equal(await noPassword(page).count(), 0);
  assert.doesNotMatch(await page.content(), /correct horse/);
});

test("AC-U121 the choice of the theme shows its glyphs and the focus", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/settings", { viewport: { width: 390, height: 844 } });
  const choices = page.getByRole("group", { name: "Theme" });
  const marked = choices.getByRole("button").filter({ has: page.locator(".glyph") });
  assert.deepEqual(await marked.allTextContents(), ["Light", "Dark"]);
  // The row can be scrolled on a small window, so a ring around a button would be cut off.
  await choices.getByRole("button", { name: "Dark" }).focus();
  await page.keyboard.press("Shift+Tab");
  const ring = await page.evaluate<readonly string[]>(`(() => {
    const { outlineStyle, outlineOffset } = getComputedStyle(document.activeElement);
    return [document.activeElement.textContent, outlineStyle, outlineOffset];
  })()`);
  assert.deepEqual(ring, ["Light", "solid", "-2px"]);
});

test("AC-U122 Settings shows what Satchel was started with last", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/settings", { expected: [/ERR_INTERNET_DISCONNECTED/] });
  const password = setting(page, "Password");
  await password.getByText("Off", { exact: true }).waitFor();

  // While the page is open, Satchel goes away and comes back.
  await page.context().setOffline(true);
  await page.clock.fastForward(POLL_MS);
  await page.getByText("Satchel cannot be reached.").waitFor();
  await answerWith(page, withPassword);
  await page.context().setOffline(false);
  await page.clock.fastForward(POLL_MS);
  await password.getByText("On", { exact: true }).waitFor();

  // While another page is open, nobody sees Satchel go.
  await page.getByRole("link", { name: "Licenses" }).click();
  await page.getByRole("heading", { level: 1, name: "Licenses" }).waitFor();
  await page.unroute(SETTINGS);
  await page.getByRole("link", { name: "Settings" }).click();
  await password.getByText("Off", { exact: true }).waitFor();
});

test("AC-U122 a change of the library offers nothing on Settings", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/settings");
  await setting(page, "Password").waitFor();
  await page.evaluate("fetch('/api/v1/activity').then((answer) => answer.text())");
  await site.add("forest.zip", { "oak.dat": "oak" });
  // The number of the Inbox follows, so the page has learned of the change.
  await page.clock.fastForward(POLL_MS);
  await page.getByRole("link", { name: "Inbox 1" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Show Changes" }).count(), 0);
});
