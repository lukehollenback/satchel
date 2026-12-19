import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import type { Page as BrowserPage } from "playwright-core";

import type { Page } from "../../src/rules/page-paths.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { dropOn } from "../support/drop-files.ts";
import { cellsIn, NO_PREVIEW } from "../support/library-page.ts";
import { addEvidence, packIdOf } from "../support/license-page.ts";
import { makePng } from "../support/media.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const PASSWORD = "correct horse";

interface View {
  /** The address, for a site whose license and packs have these ids. */
  readonly path: (ids: { readonly license: string; readonly pack: string }) => string;
  /** A text that is there once the page has read what it shows. */
  readonly ready: string | RegExp;
}

/** Every page. The types do not check while one is missing, and a new one is one more line. */
const VIEWS: Readonly<Record<Page, View>> = {
  library: { path: () => "/", ready: "Show All" },
  pack: { path: ({ pack }) => `/packs/${pack}`, ready: "Castle" },
  inbox: { path: () => "/inbox", ready: "Example License" },
  licenses: { path: () => "/licenses", ready: "Example License" },
  license: { path: ({ license }) => `/licenses/${license}`, ready: "The Same License File" },
  settings: { path: () => "/settings", ready: "BLENDER_PATH" },
};

/** What a person operates or looks at. Without a name, a screen reader says only what it is. */
const NEEDS_NAME = new Set([
  ...["button", "link", "checkbox", "radio", "switch", "slider", "textbox", "searchbox"],
  ...["combobox", "listbox", "option", "spinbutton", "menuitem", "tab", "radiogroup"],
  ...["dialog", "progressbar", "img"],
]);

/**
 * The lines of the tree that a screen reader gets whose name is missing, such as `- button`. One
 * with a name is `- button "Log Out"`, and an image without `alt` is `- img`.
 */
function withoutName(tree: string): readonly string[] {
  return tree.split("\n").filter((line) => {
    const [, role = "", rest = ""] = /^\s*- '?([a-z]+)(.*)$/.exec(line) ?? [];
    return NEEDS_NAME.has(role) && !/^ ("|\/)/.test(rest);
  });
}

/** Canvases are in no tree, so each has to be inside of something that has a name. */
const LOOSE_CANVASES = `[...document.querySelectorAll("canvas")].filter(
  (canvas) => canvas.closest("[aria-label], [aria-hidden=true]") === null).length`;

async function assertNamed(page: BrowserPage, where: string): Promise<void> {
  const tree = await page.locator("body").ariaSnapshot();
  assert.match(tree, /- (button|textbox) /, `${where} has controls.`);
  assert.deepEqual(withoutName(tree), [], `${where} has something without a name.`);
  assert.equal(await page.evaluate(LOOSE_CANVASES), 0, `${where} has a picture without a name.`);
}

async function openFull(
  t: TestContext,
): Promise<{ site: Site; ids: Record<"license" | "pack", string> }> {
  const site = await openSite(t);
  const license = await addEvidence(site);
  const images = await Promise.all(
    Array.from({ length: 80 }, async (_, place) => [
      `Wall ${place}.png`,
      await makePng(16, 16, `#8877${String(place + 10)}`),
    ]),
  );
  await site.add("walls.zip", Object.fromEntries(images));
  return { site, ids: { license, pack: await packIdOf(site, "Castle") } };
}

test("a missing name is found", TEST_TIMEOUT, async (t) => {
  const page = await (await openSite(t)).open("about:blank");
  await page.setContent(`<button></button><input><img src="data:,"><img src="data:," alt="">
    <button>Log Out</button><a href="/">Library</a><input aria-label="Name">`);
  const tree = await page.locator("body").ariaSnapshot();
  assert.deepEqual(
    withoutName(tree).map((line) => line.trim()),
    ["- button", "- textbox", "- img"],
  );
});

test("AC-U2 each image has a text alternative and each control a name", TEST_TIMEOUT, async (t) => {
  const { site, ids } = await openFull(t);
  const page = await site.open("/", { expected: [NO_PREVIEW] });
  for (const [name, { path, ready }] of Object.entries(VIEWS)) {
    await page.goto(path(ids));
    await page.getByRole("main").getByText(ready).first().waitFor();
    await assertNamed(page, `The page "${name}"`);
  }
});

test("AC-U2 what opens on a page has names too", TEST_TIMEOUT, async (t) => {
  const { site, ids } = await openFull(t);
  const page = await site.open("/", {
    expected: [NO_PREVIEW],
    viewport: { width: 390, height: 800 },
  });
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByRole("button", { name: /^Show .*Assets$/ }).waitFor();
  await assertNamed(page, "The library with its filters");
  await page.keyboard.press("Escape");
  await cellsIn(page.getByRole("main")).first().click();
  await assertNamed(page, "The library with an asset");

  await page.goto("/licenses");
  await page.getByRole("button", { name: "Add License" }).click();
  await assertNamed(page, "The licenses with a new one");
  await page.goto(`/licenses/${ids.license}`);
  await page.getByRole("button", { name: "Add Note" }).first().click();
  await assertNamed(page, "A license with a note");
});

test("AC-U2 an upload has names", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const desk = join(site.root, "desk");
  await mkdir(desk);
  const paths = ["forest.zip", "notes.txt"].map((name) => join(desk, name));
  await Promise.all(paths.map((path) => writeFile(path, "x")));
  const page = await site.open("/inbox", { expected: [/Failed to load resource/] });
  const go = deferred();
  await page.route("**/uploads/*/files?*", async (route) => {
    await go.promise;
    await route.continue();
  });
  await dropOn(page, paths);
  const upload = page.getByRole("region", { name: "Upload" });
  await upload.getByRole("list", { name: "Files" }).getByText("forest.zip").waitFor();
  await upload.getByRole("button", { name: "Send Again" }).waitFor();
  await assertNamed(page, "An upload that runs");
  go.resolve();
  await upload.getByText(/^1 of 2 was added, and 1 was not\./).waitFor();
  await assertNamed(page, "An upload with a refusal");
});

test("AC-U2 the login has names", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  const page = await site.open("/inbox", { expected: [/401 \(Unauthorized\)/] });
  await page.getByRole("dialog", { name: "Log In" }).waitFor();
  await assertNamed(page, "The login");
});
