import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import type { Page as BrowserPage } from "playwright-core";

import { listPolicies } from "../../src/query/policies.ts";
import type { Page } from "../../src/rules/page-paths.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { dropOn } from "../support/drop-files.ts";
import { makeFont } from "../support/fonts.ts";
import { cellOf, cellsIn, NO_PREVIEW, openInfo, panelOf } from "../support/library-page.ts";
import { addEvidence, packIdOf } from "../support/license-page.ts";
import { makePng, makeWav } from "../support/media.ts";
import { plainModel } from "../support/models.ts";
import { addPack } from "../support/searchable-packs.ts";
import {
  addCastle,
  editOf,
  formIn,
  INFO_KINDS,
  infoPanelOf,
  keyOf,
  NAMES,
} from "../support/side-panels.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
/** A browser without a graphics card draws a model slowly. */
const MODEL_TIMEOUT = { timeout: 120_000 };
const PASSWORD = "correct horse";

type Ids = Readonly<Record<"license" | "pack" | "policy", string>>;

interface View {
  /** The address, for a site whose license, packs and policies have these ids. */
  readonly path: (ids: Ids) => string;
  /** A text that is there once the page has read what it shows. */
  readonly ready: string | RegExp;
}

/** Every page. The types do not check while one is missing, and a new one is one more line. */
const VIEWS: Readonly<Record<Page, View>> = {
  library: { path: () => "/", ready: "Show All" },
  inbox: { path: () => "/inbox", ready: "Example License" },
  licenses: { path: () => "/licenses", ready: "Example License" },
  license: { path: ({ license }) => `/licenses/${license}`, ready: "Same License File" },
  "new-policy": { path: () => "/policies/new", ready: "Save Policy" },
  policy: { path: ({ policy }) => `/policies/${policy}`, ready: "Allow Unconfirmed Licenses" },
  settings: { path: () => "/settings", ready: "BLENDER_PATH" },
  icons: { path: () => "/icons", ready: "Attribution Required" },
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

/**
 * Canvases, players and models are in no tree, so each has a name or is inside of something that has
 * one. The name of a whole area, such as the panel of an asset, does not say what the picture is.
 */
const LOOSE_PICTURES = `[...document.querySelectorAll("canvas, audio, model-viewer")].filter(
  (each) => !each.alt && each.closest(
    "[aria-label]:not(aside, nav, section, main, form, ul), [aria-hidden=true]") === null).length`;

async function assertNamed(page: BrowserPage, where: string): Promise<void> {
  const tree = await page.locator("body").ariaSnapshot();
  assert.match(tree, /- (button|textbox|link) /, `${where} has controls.`);
  assert.deepEqual(withoutName(tree), [], `${where} has something without a name.`);
  assert.equal(await page.evaluate(LOOSE_PICTURES), 0, `${where} has a picture without a name.`);
}

async function openFull(t: TestContext): Promise<{ site: Site; ids: Ids }> {
  const site = await openSite(t);
  const license = await addEvidence(site);
  const images = await Promise.all(
    Array.from({ length: 80 }, async (_, place) => [
      `Wall ${place}.png`,
      await makePng(16, 16, `#8877${String(place + 10)}`),
    ]),
  );
  await site.add("walls.zip", Object.fromEntries(images));
  const [policy] = await listPolicies(site.ctx);
  const pack = await packIdOf(site, "Castle");
  return { site, ids: { license, pack, policy: policy?.id ?? "" } };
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
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).waitFor();
  await assertNamed(page, "A license that is edited");
});

test("AC-U2 the info of everything has names", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  const page = await site.open("/", { expected: [NO_PREVIEW] });
  for (const kind of INFO_KINDS) {
    await page.goto(`/?info=${keyOf(values, kind)}`);
    await infoPanelOf(page, kind).getByRole("heading", { level: 1, name: NAMES[kind] }).waitFor();
    await assertNamed(page, `The info of the ${kind}`);
    if (kind === "license") continue;
    await editOf(page, kind).click();
    await formIn(page, kind).waitFor();
    await assertNamed(page, `The form of the ${kind}`);
  }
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
  await upload.getByText(/^1 of 2 Added, 1 /).waitFor();
  await assertNamed(page, "An upload with a refusal");
});

test("AC-U2 what opens on the page of a pack has names", MODEL_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: {
      "castle.zip": {
        "Wall.png": await makePng(16, 16),
        "walk_00.png": await makePng(16, 16, "#ff0000"),
        "walk_01.png": await makePng(16, 16, "#00ff00"),
        "walk_02.png": await makePng(16, 16, "#0000ff"),
        "walk_03.png": await makePng(16, 16, "#ffff00"),
        "Slam.wav": makeWav(1),
        "Runes.ttf": makeFont("triangle", ["A", "z"]),
        "Square.glb": plainModel(),
        "readme.txt": "Have fun.",
      },
    },
  });
  const { id } = await site.ctx.db.selectFrom("packs").select("id").executeTakeFirstOrThrow();
  const page = await site.open(`/?packId=${id}`, { expected: [NO_PREVIEW] });
  const info = await openInfo(page);
  await info.getByRole("button", { name: "readme.txt" }).click();
  await page.getByRole("document", { name: "readme.txt" }).waitFor();
  await assertNamed(page, "The info of a pack with a readme");
  // What each of them is shown with, once it is there.
  for (const [name, shown] of [
    ["Wall", ".stage img"],
    ["Slam", ".stage audio"],
    ["Runes", ".stage img"],
    ["Square", ".stage model-viewer"],
    ["Castle Walk", ".stage img"],
  ] as const) {
    await cellOf(page, name).click();
    await panelOf(page).getByRole("heading", { level: 1, name }).waitFor();
    await panelOf(page).locator(shown).first().waitFor();
    await assertNamed(page, `The asset "${name}"`);
  }
  // An animation that stands still is a picture on a canvas.
  await panelOf(page).getByRole("button", { name: "Pause" }).click();
  await panelOf(page).locator(".stage canvas").waitFor();
  await assertNamed(page, "An animation that stands still");
});

test("AC-U2 splitting and merging have names", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", [
    { name: "Gate", paths: ["gate.dat", "gate-open.dat"] },
    { name: "Wall", paths: ["wall.dat"] },
  ]);
  const page = await site.open(`/?packId=${packId}`);
  await cellOf(page, "Gate").click();
  const panel = panelOf(page);
  await panel.getByRole("button", { name: "Split Asset" }).click();
  await panel.getByRole("form", { name: "Split Asset" }).getByRole("checkbox").first().check();
  await assertNamed(page, "The form that splits");
  await panel.getByRole("button", { name: "Cancel" }).click();
  await panel.getByRole("button", { name: "Merge" }).click();
  const merge = panel.getByRole("form", { name: "Merge" });
  await merge.getByRole("checkbox", { name: /^Wall\b/ }).check();
  await merge.getByRole("radio").first().waitFor();
  await assertNamed(page, "The form that merges");
});

test("AC-U2 the login has names", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  const page = await site.open("/inbox", { expected: [/401 \(Unauthorized\)/] });
  await page.getByRole("dialog", { name: "Log In" }).waitFor();
  await assertNamed(page, "The login");
});
