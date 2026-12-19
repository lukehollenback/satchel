import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { writeZip } from "../support/archives.ts";
import { openSite, type Site } from "../support/browser.ts";
import { dropOn } from "../support/drop-files.ts";
import {
  attributesOf,
  drawn,
  focusedCell,
  hasFocus,
  packPanelOf,
  panelOf,
  passUntil,
  plainAssets,
  seen,
  shelfOf,
  until,
  untilAlone,
  untilFocused,
  waitForPacks,
} from "../support/library-page.ts";
import { button, heading, pack, section, statesOf } from "../support/license-page.ts";
import { licenseIdOf } from "../support/licenses.ts";
import { makePng } from "../support/media.ts";
import { addPack } from "../support/searchable-packs.ts";
import { sidecarJson } from "../support/sidecars.ts";

// What a person does from one end of Satchel to the other, over several pages. What one page does is
// in the tests of that page.

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const POLL_MS = 5000;
/** More than any page here has from one end to the other. */
const MOST_STOPS = 80;
const MOST_CELLS = 2000;

const FIELD = { name: "Field License", url: "https://license.example/field" };
const RIVER = { name: "River License", url: "https://license.example/river" };
const termsOf = ({ name }: typeof FIELD) => `${name}\n\nYou may use it in any game.`;

interface Archive {
  /** Its path in the folder of the person. */
  readonly path: string;
  readonly pack: string;
  readonly collection: string;
  readonly license: typeof FIELD;
  /** Whether the license file is in it. Otherwise only its sidecar names the license. */
  readonly hasLicenseFile?: boolean;
  readonly assets: readonly string[];
}

/** Makes archives with their sidecars, as they are on the computer of a person. */
async function makeCollection(site: Site, archives: readonly Archive[]): Promise<string> {
  const folder = join(site.root, "desk");
  let made = 0;
  for (const { path, pack: name, collection, license, hasLicenseFile = true, assets } of archives) {
    const place = join(folder, path);
    await mkdir(dirname(place), { recursive: true });
    const pictures: Record<string, Buffer> = {};
    for (const asset of assets) {
      made += 1;
      pictures[`${asset}.png`] = await makePng(
        16,
        16,
        `#${(made * 40_503).toString(16).padStart(6, "0")}`,
      );
    }
    await writeZip(place, {
      ...pictures,
      ...(hasLicenseFile ? { "License.txt": termsOf(license) } : {}),
    });
    await writeFile(
      `${place}.satchel.json`,
      JSON.stringify(sidecarJson({ name, collection, license })),
    );
  }
  return folder;
}

const todo = (page: Page, title: string, about: string) =>
  page
    .getByRole("list", { name: "Notices" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name: title }) })
    .filter({ has: page.getByText(about, { exact: true }) });
const upload = (page: Page) => page.getByRole("region", { name: "Upload" });

/**
 * Notes each key that a person presses while nothing has the focus, or something that they cannot
 * see. The first key of all is allowed, because a page that is opened has no focus yet.
 */
const WATCH_FOCUS = `{
  window.lostKeys = [];
  let isFirst = true;
  addEventListener("keydown", ({ key, target }) => {
    const wasFirst = isFirst;
    isFirst = false;
    if (wasFirst) return;
    const { top, bottom, left, right, width, height } = target.getBoundingClientRect();
    const isSeen = width > 0 && height > 0 &&
      bottom > 0 && right > 0 && top < innerHeight && left < innerWidth;
    if (target === document.body || target === document.documentElement) {
      window.lostKeys.push(key + " with the focus nowhere at " + location.pathname);
    } else if (!isSeen) {
      window.lostKeys.push(key + " on what is out of view: " + target.outerHTML.slice(0, 200));
    }
  }, { capture: true });
}`;

/** Presses Tab until the focus is there, as a person does who looks at the page. */
async function tabTo(page: Page, place: Locator, key: "Tab" | "Shift+Tab" = "Tab") {
  await place.waitFor();
  for (let stops = 0; stops < MOST_STOPS; stops += 1) {
    await page.keyboard.press(key);
    if (await hasFocus(place)) return;
  }
  assert.fail(`${key} does not lead to ${place}.`);
}

test(
  "AC-U2 AC-U126 a person uploads, finds, opens and confirms by keyboard alone",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const folder = await makeCollection(site, [
      {
        path: "meadow.zip",
        pack: "Meadow",
        collection: "Outside",
        license: FIELD,
        assets: ["barn", "oak", "well"],
      },
      {
        path: "hill.zip",
        pack: "Hill",
        collection: "Outside",
        license: FIELD,
        hasLicenseFile: false,
        assets: ["rock"],
      },
    ]);
    const page = await site.open("/", { viewport: DESKTOP });
    const { keyboard } = page;
    const main = page.getByRole("main");
    await page.evaluate(WATCH_FOCUS);

    // Upload.
    await tabTo(page, page.getByRole("navigation").getByRole("link", { name: "Inbox" }));
    await keyboard.press("Enter");
    await heading(page, "Inbox").waitFor();
    await untilFocused(main, "the Inbox");
    const choose = button(page, "Choose Files");
    await tabTo(page, choose);
    const opened = page.waitForEvent("filechooser");
    await keyboard.press("Enter");
    await (await opened).setFiles(
      ["meadow.zip", "hill.zip"].flatMap((name) => [
        join(folder, name),
        join(folder, `${name}.satchel.json`),
      ]),
    );
    await upload(page).getByRole("status").getByText("All 2 Added").waitFor();
    await untilFocused(choose, "the button that was pressed");
    await tabTo(page, upload(page).getByRole("button", { name: "Close", exact: true }));
    await keyboard.press("Space");
    await untilFocused(choose, "the button to go on with");
    await site.output.waitForCount(/^Imported → /, 2);

    // Find.
    await tabTo(page, page.getByRole("searchbox"), "Shift+Tab");
    await keyboard.type("oak");
    // The library was empty when it was opened, so the packs are offered.
    const changes = button(page, "Show Changes");
    await changes.waitFor();
    await untilFocused(page.getByRole("searchbox"), "the search");
    await tabTo(page, changes);
    await keyboard.press("Enter");
    await waitForPacks(page, ["Meadow"]);
    await untilFocused(main, "the library");
    await tabTo(page, page.getByRole("searchbox"), "Shift+Tab");
    for (let letter = 0; letter < 3; letter += 1) await keyboard.press("Backspace");
    const cells = shelfOf(page, "Meadow").locator("[data-asset]");
    await waitForPacks(page, ["Hill", "Meadow"]);
    await tabTo(page, cells.first());
    await keyboard.press("ArrowRight");
    const oak = page.getByRole("link", { name: "Oak", exact: true });
    await untilFocused(oak, "the next asset");
    const oakId = await focusedCell(page);

    // Open.
    await keyboard.press("Enter");
    await panelOf(page).getByRole("heading", { name: "Oak" }).waitFor();
    await untilFocused(panelOf(page), "the open asset");
    await keyboard.press("Tab");
    await until(
      async () => (await panelOf(page).locator(":focus").count()) === 1,
      "the focus on something in the panel",
    );
    await keyboard.press("Escape");
    await panelOf(page).waitFor({ state: "detached" });
    await until(async () => (await focusedCell(page)) === oakId, "the focus back on the asset");
    await tabTo(page, page.getByRole("link", { name: "Meadow", exact: true }), "Shift+Tab");
    await keyboard.press("Enter");
    await untilAlone(page, "Meadow");
    await untilFocused(main, "the library with this pack alone");

    // Confirm.
    const inbox = page.getByRole("navigation").getByRole("link", { name: /^Inbox/ });
    await passUntil(page, POLL_MS, inbox.getByText("1", { exact: true }));
    await tabTo(page, inbox, "Shift+Tab");
    await keyboard.press("Enter");
    const item = todo(page, "License Not Confirmed", "Field License");
    await item.getByText("2 Packs", { exact: true }).waitFor();
    await untilFocused(main, "the Inbox");
    await tabTo(page, item.getByRole("link", { name: "Review" }));
    await keyboard.press("Enter");
    await heading(page, "Field License").waitFor();
    await untilFocused(main, "the page of the license");
    // Only its sidecar says that it has this license, so the person has to choose it.
    await tabTo(page, pack(page, "Hill"));
    await keyboard.press("Space");
    const confirm = button(page, "Confirm for 2 Packs");
    await tabTo(page, confirm);
    await keyboard.press("Enter");
    const bar = section(page, "Save and Confirm");
    await bar.getByText("Confirmed for 2 Packs").waitFor();
    await untilFocused(bar, "the bar, whose button is gone");
    await keyboard.press("Tab");
    const licenseId = await licenseIdOf(site.ctx, "field-license");
    assert.deepEqual(await statesOf(site, licenseId), { Hill: "confirmed", Meadow: "confirmed" });
    assert.deepEqual(await page.evaluate("window.lostKeys"), []);
  },
);

test(
  "AC-U127 a collection dropped as one folder is found and confirmed by license",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const field = { license: FIELD, collection: "Outside" };
    const river = { license: RIVER, collection: "Water" };
    const folder = await makeCollection(site, [
      { ...field, path: "Assets/land/meadow.zip", pack: "Meadow", assets: ["oak", "well"] },
      { ...field, path: "Assets/land/hill.zip", pack: "Hill", assets: ["rock"] },
      { ...field, path: "Assets/land/far/dune.zip", pack: "Dune", assets: ["cactus"] },
      { ...river, path: "Assets/water/lake.zip", pack: "Lake", assets: ["boat"] },
      { ...river, path: "Assets/water/brook.zip", pack: "Brook", assets: ["bridge"] },
    ]);
    const page = await site.open("/inbox", { viewport: DESKTOP });
    await dropOn(page, [join(folder, "Assets")]);
    await upload(page).getByRole("status").getByText("All 5 Added").waitFor();
    await site.output.waitForCount(/^Imported → /, 5);
    const confirmField = todo(page, "License Not Confirmed", "Field License");
    const confirmRiver = todo(page, "License Not Confirmed", "River License");
    await passUntil(page, POLL_MS, confirmField.getByText("3 Packs", { exact: true }));
    await passUntil(page, POLL_MS, confirmRiver.getByText("2 Packs", { exact: true }));
    assert.equal(await page.getByRole("heading", { name: "License Not Confirmed" }).count(), 2);

    await page.getByRole("link", { name: "Library", exact: true }).click();
    const all = ["Brook", "Dune", "Hill", "Lake", "Meadow"];
    await waitForPacks(page, all);
    for (const [name, license] of [
      ["Meadow", "Field License"],
      ["Lake", "River License"],
    ] as const) {
      await button(page, `Info About ${name}`).click();
      const info = packPanelOf(page);
      await info.getByRole("link", { name: license }).first().waitFor();
      await info.getByText("Not Confirmed", { exact: true }).waitFor();
      await info.getByRole("heading", { name, exact: true }).waitFor();
      await page.goBack();
      await waitForPacks(page, all);
    }
    const filters = page.getByRole("complementary", { name: "Filters" });
    await filters.getByRole("button", { name: /^Water/ }).click();
    await waitForPacks(page, ["Brook", "Lake"]);

    await page.getByRole("link", { name: /^Inbox/ }).click();
    await confirmField.getByRole("link", { name: "Review" }).click();
    await button(page, "Confirm for 3 Packs").click();
    await page.getByText("Confirmed for 3 Packs").waitFor();
    await page.getByRole("link", { name: /^Inbox/ }).click();
    await confirmRiver.waitFor();
    assert.equal(await confirmField.count(), 0);
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await waitForPacks(page, all);
    await filters.getByRole("button", { name: /^Confirmed/ }).click();
    await waitForPacks(page, ["Dune", "Hill", "Meadow"]);
  },
);

/** Counts the cells after each change of the page, and keeps the largest number. */
const COUNT_CELLS = `{
  window.mostCells = 0;
  const count = () => {
    const cells = document.querySelectorAll("[data-asset]").length;
    window.mostCells = Math.max(window.mostCells, cells);
  };
  count();
  new MutationObserver(count).observe(document.body, { childList: true, subtree: true });
}`;

/** Turns the wheel until the end. The parts before it are read on the way. */
async function wheelTo(page: Page, last: Locator): Promise<void> {
  await page.mouse.move(DESKTOP.width / 2, DESKTOP.height / 2);
  await until(async () => {
    await page.mouse.wheel(0, 4000);
    await drawn(page);
    const [id] = await attributesOf(last, "data-asset");
    return typeof id === "string" && (await seen(page)).includes(id);
  }, "the last asset");
}

test(
  "AC-U1 AC-U128 a pack of 5,000 assets has few cells in the page and keeps its place at the end",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Quarry", plainAssets(5000));
    const page = await site.open(`/?packId=${packId}`, { viewport: DESKTOP });
    await page.getByRole("status").getByText("5,000 assets").waitFor();
    await page.evaluate(COUNT_CELLS);
    const size = page.getByRole("slider", { name: "Size" });
    // The smallest cells, of which the most are in the view.
    await size.press("Home");
    await wheelTo(page, page.getByRole("link", { name: /^Stone 4999\b/ }));
    const [top = assert.fail()] = await seen(page, "whole");
    for (const key of ["End", "Home", ...Array.from({ length: 10 }, () => "ArrowRight")]) {
      await size.press(key);
      await until(async () => (await seen(page)).includes(top), `the asset after ${key}`);
    }
    const most = await page.evaluate<number>("window.mostCells");
    assert.ok(most > 0 && most < MOST_CELLS, `${most} cells were in the page.`);
  },
);

test(
  "AC-U21 AC-U129 a restart while a person scrolls through a pack is told once and passes",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Quarry", plainAssets(1000));
    const page = await site.open(`/?packId=${packId}`, {
      viewport: DESKTOP,
      expected: [/ERR_|Failed to load resource/],
    });
    await page.locator("[data-asset]").first().waitFor();
    const line = page.getByText("Satchel cannot be reached.");
    let kept: readonly string[] = [];
    await site.restart(async () => {
      await page.mouse.move(DESKTOP.width / 2, DESKTOP.height / 2);
      // To the end of what was read, where the page asks for more and gets no answer.
      for (let turns = 0; turns < 20; turns += 1) {
        await page.mouse.wheel(0, 1000);
        await drawn(page);
      }
      await passUntil(page, POLL_MS, line);
      kept = await seen(page);
      assert.ok(kept.length > 0, "The cells are still there.");
      await page.clock.fastForward(POLL_MS);
      assert.equal(await line.count(), 1);
    });
    await page.clock.fastForward(POLL_MS);
    await line.waitFor({ state: "detached" });
    assert.ok((await seen(page)).includes(kept[0] ?? ""), "The place is the same.");
    await wheelTo(page, page.getByRole("link", { name: /^Stone 999,/ }));
  },
);
