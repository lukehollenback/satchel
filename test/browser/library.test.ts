import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { openSite, type Site } from "../support/browser.ts";
import { cellsIn, packNames, shelfOf, waitForPacks } from "../support/library-page.ts";
import { makePng, makeWav } from "../support/media.ts";
import { type AssetSpec, addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const NO_PREVIEW = /404 \(Not Found\).*\/preview/;
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
/** How far around the view something may be in the page. */
const MARGIN = 400;

const search = (page: Page) => page.getByRole("searchbox");
const status = (page: Page, text: string) =>
  page.getByRole("main").getByRole("status").filter({ hasText: text });
const scrollTo = (page: Page, top: number) =>
  page.evaluate(`document.querySelector("main").scrollTop = ${top}`);
const topOfView = (page: Page) =>
  page.evaluate<number>('document.querySelector("main").getBoundingClientRect().top');
const focused = (page: Page) =>
  page.evaluate<string | null>("document.activeElement?.dataset.asset ?? null");

/** Assets that need no picture, so nothing is asked for that is not on the disk. */
const plain = (count: number, name = "Stone"): AssetSpec[] =>
  Array.from({ length: count }, (_, n) => ({ name: `${name} ${n}`, paths: [`${name}-${n}.dat`] }));

async function addPacks(site: Site, count: number): Promise<void> {
  for (let n = 1; n <= count; n += 1) await addPack(site.ctx, `Pack ${n}`, plain(3));
}

async function attributesOf(places: Locator, name: string): Promise<readonly (string | null)[]> {
  // In one step, because an element can leave the page between two.
  // The tests do not have the types of a page.
  type Named = { getAttribute(name: string): string | null };
  return places.evaluateAll(
    (all, name) => (all as unknown as Named[]).map((one) => one.getAttribute(name)),
    name,
  );
}

async function boxOf(place: Locator) {
  return (await place.boundingBox()) ?? assert.fail("It is in the page.");
}

/** Asks again until it holds, for what no element tells. */
async function until(holds: () => Promise<boolean>, what: string): Promise<void> {
  const end = performance.now() + 10_000;
  while (!(await holds())) {
    if (performance.now() > end) assert.fail(`Waited too long: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("AC-U5 a search shows the packs with a match, the best first", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Alpha", [{ name: "Plank", paths: ["wall/plank.dat"] }, ...plain(2)]);
  await addPack(site.ctx, "Beta", plain(2));
  await addPack(site.ctx, "Zeta", [...plain(40, "Wall"), ...plain(5)]);
  const page = await site.open("/", { viewport: DESKTOP });
  await waitForPacks(page, ["Alpha", "Beta", "Zeta"]);
  await status(page, "50 assets in 3 packs").waitFor();

  await search(page).fill("wall");
  await waitForPacks(page, ["Zeta", "Alpha"]);
  await status(page, "41 assets in 2 packs").waitFor();
  const zeta = shelfOf(page, "Zeta");
  await zeta.getByText("40 assets", { exact: true }).waitFor();
  const names = await attributesOf(cellsIn(zeta), "aria-label");
  assert.ok(names.length > 20 && names.every((name) => name?.startsWith("Wall ")));
  await shelfOf(page, "Alpha").getByText("1 asset", { exact: true }).waitFor();
  assert.equal(await cellsIn(shelfOf(page, "Alpha")).count(), 1);

  await zeta.getByRole("link", { name: "Show All 40" }).click();
  await page.waitForURL(/\/packs\/\w{26}\?query=wall$/);
});

test("AC-Q7 an animation plays on hover and on focus", TEST_TIMEOUT, async (t) => {
  const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffff00"];
  const frames = await Promise.all(
    colors.map(async (color, n) => [`walk_0${n}.png`, await makePng(16, 16, color)] as const),
  );
  const site = await openSite(t, { archives: { "knight.zip": Object.fromEntries(frames) } });
  const open = async (reducedMotion: "reduce" | "no-preference") => {
    const page = await site.open("/", { reducedMotion });
    const cell = cellsIn(page.locator("main"));
    await cell.locator("canvas").waitFor();
    return { page, cell };
  };
  /** The colors that are seen in the middle of the cell until all of them were there. */
  const seeAll = async (cell: Locator): Promise<void> => {
    const seen = new Set<string>();
    await until(async () => {
      seen.add((await cell.screenshot()).toString("base64"));
      return seen.size >= 3;
    }, "the frames of the animation");
  };
  const { page, cell } = await open("no-preference");
  const firstFrame =
    'document.querySelector("canvas").getContext("2d").getImageData(8, 8, 1, 1).data.join()';
  await until(async () => (await page.evaluate(firstFrame)) === "255,0,0,255", "the first frame");
  assert.equal(await cell.locator("img").count(), 0);

  await cell.hover();
  await seeAll(cell);
  await search(page).hover();
  await cell.locator("canvas").waitFor();
  await cell.locator("img").waitFor({ state: "detached" });
  await cell.focus();
  await seeAll(cell);
  await search(page).focus();
  await cell.locator("img").waitFor({ state: "detached" });

  const calm = await open("reduce");
  await calm.cell.hover();
  await calm.cell.focus();
  assert.equal(await calm.cell.locator("img").count(), 0);
  assert.ok(await calm.cell.locator("canvas").isVisible());
});

test("AC-Q6 without a preview a cell shows its kind and file name", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: {
      "mixed.zip": {
        "Broken.png": "This is no picture.",
        "Good.png": await makePng(16, 16),
        "sounds/Door Slam.wav": makeWav(1),
      },
    },
  });
  const page = await site.open("/", { expected: [NO_PREVIEW] });
  const cell = (name: string) => page.locator("[data-asset]").and(page.getByLabel(name));
  await cell("Broken").getByText("Broken.png").waitFor();
  await cell("Broken").getByText("Sprite", { exact: true }).waitFor();
  await cell("Door Slam").getByText("Door Slam.wav").waitFor();
  await cell("Door Slam").getByText("Sound", { exact: true }).waitFor();
  await cell("Good").locator("img").waitFor();
  assert.equal(await cell("Good").textContent(), "");
});

test(
  "AC-U25 the arrow keys reach every cell of a shelf and the next shelf",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "First", plain(100));
    await addPack(site.ctx, "Second", plain(100));
    for (let n = 3; n <= 9; n += 1) await addPack(site.ctx, `Third ${n}`, plain(40));
    const page = await site.open("/", { viewport: PHONE });
    await packNames(page).nth(1).waitFor();
    const idsOf = (name: string) => attributesOf(cellsIn(shelfOf(page, name)), "data-asset");
    const first = await idsOf("First");
    await shelfOf(page, "First").getByRole("link", { name: "First", exact: true }).focus();
    await page.keyboard.press("Tab");
    assert.equal(await focused(page), first[0]);
    // The whole shelf is one stop.
    const content = () => page.evaluate("document.activeElement.textContent");
    await page.keyboard.press("Tab");
    assert.equal(await content(), "Show All 100");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(page), first[0]);

    // Along each row and down at its end. The last two places belong to "Show All".
    const reached = new Set([await focused(page)]);
    for (const key of ["ArrowRight", "ArrowLeft", "ArrowRight"]) {
      for (let last: string | null = null; last !== (await focused(page)); ) {
        last = await focused(page);
        await page.keyboard.press(key);
        reached.add(await focused(page));
      }
      if (reached.size < first.length) await page.keyboard.press("ArrowDown");
      reached.add(await focused(page));
    }
    assert.deepEqual([...reached].sort(), [...first].sort());

    await page.keyboard.press("ArrowDown");
    const below = (await focused(page)) ?? "";
    assert.ok((await idsOf("Second")).includes(below));
    const { y, height } = await boxOf(page.locator(`[data-asset="${below}"]`));
    assert.ok(y > (await topOfView(page)) && y + height <= PHONE.height, "It can be seen.");
    await page.keyboard.press("ArrowUp");
    assert.ok(first.includes(await focused(page)));
    // Far below what was in the page at the start, the focus can still be seen.
    for (let n = 0; n < 20; n += 1) {
      await page.keyboard.press("ArrowDown");
      const box = await boxOf(page.locator("[data-asset]:focus"));
      assert.ok(box.y > (await topOfView(page)) && box.y + box.height <= PHONE.height, `step ${n}`);
    }
    // Tab comes back to the cell that was left.
    const last = await focused(page);
    await page.keyboard.press("Tab");
    assert.equal(await content(), "Show All 40");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(page), last);
  },
);

test("AC-U25 / goes to the search and Escape closes the open asset", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plain(3));
  const page = await site.open("/");
  const cell = cellsIn(shelfOf(page, "Castle")).first();
  await cell.focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(/\?asset=\w{26}$/);
  await page.locator('[data-asset][aria-current="true"]').waitFor();
  await page.keyboard.press("Escape");
  await page.waitForURL((url) => url.search === "");
  assert.equal(await page.locator("[aria-current=true]").count(), 0);

  await page.keyboard.press("/");
  await page.locator("input[type=search]:focus").waitFor();
  assert.equal(await search(page).inputValue(), "");
  await page.keyboard.type("a/b");
  assert.equal(await search(page).inputValue(), "a/b");
});

test("an unconfirmed license is marked on the shelf and on each cell", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const [one = assert.fail(), two = assert.fail()] = plain(2);
  await addPack(site.ctx, "Asked", [one, two], { license: "proposed" });
  await addPack(site.ctx, "Bare", [one]);
  await addPack(site.ctx, "Clear", [one, { ...two, license: "proposed" }], {
    license: "confirmed",
  });
  const page = await site.open("/");
  const look = async (name: string) => {
    const shelf = shelfOf(page, name);
    await shelf.waitFor();
    const cells = await cellsIn(shelf).all();
    return {
      line: await shelf.locator(".license-state").innerText(),
      cells: await Promise.all(cells.map((cell) => cell.getAttribute("aria-label"))),
      corners: await page.evaluate<boolean[]>(
        `[...document.querySelectorAll('[aria-label="Assets of ${name}"] a')].map(
          (cell) => getComputedStyle(cell, "::after").content !== "none")`,
      ),
    };
  };
  const asked = await look("Asked");
  assert.match(asked.line, /Not confirmed\s+Copy missing/);
  assert.deepEqual(asked.cells, [
    "Stone 0, license not confirmed, license copy missing",
    "Stone 1, license not confirmed, license copy missing",
  ]);
  assert.deepEqual(asked.corners, [true, true]);
  const bare = await look("Bare");
  assert.equal(bare.line, "No license found");
  assert.deepEqual([bare.cells, bare.corners], [["Stone 0, no license found"], [true]]);
  const clear = await look("Clear");
  assert.match(clear.line, /^Confirmed\s+Copy missing$/);
  assert.deepEqual(clear.cells, [
    "Stone 0, license copy missing",
    "Stone 1, license not confirmed, license copy missing",
  ]);
  assert.deepEqual(clear.corners, [false, true]);
});

test("AC-U27 clearing search and filters shows all again", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const icons = plain(4, "Gem").map((asset) => ({ ...asset, kind: "icon" as const }));
  await addPack(site.ctx, "Castle", plain(3), { collection: "Buildings", tags: ["old"] });
  await addPack(site.ctx, "Jewels", icons, { collection: "Treasure", license: "confirmed" });
  const page = await site.open("/");
  const choice = (name: string) =>
    page.getByRole("complementary", { name: "Filters" }).getByRole("button", { name });
  await waitForPacks(page, ["Castle", "Jewels"]);
  await choice("Sprites 3").waitFor();

  await choice("Icons 4").click();
  await waitForPacks(page, ["Jewels"]);
  assert.equal(await choice("Icons 4").getAttribute("aria-pressed"), "true");
  // What has no match now is still there, and dimmed. Its own list still says what it would give.
  assert.ok(await choice("Sprites 3").isEnabled());
  await choice("Buildings 0").waitFor();
  assert.ok(await choice("Buildings 0").isDisabled());
  assert.ok(await choice("No license found 0").isDisabled());
  await choice("Sprites 3").click();
  await waitForPacks(page, ["Castle", "Jewels"]);
  await choice("Treasure 4").click();
  await choice("Confirmed 4").click();
  await waitForPacks(page, ["Jewels"]);

  await page.getByRole("textbox", { name: "Tag" }).fill("Old");
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
  await page.getByRole("button", { name: "Clear Search and Filters" }).click();
  await waitForPacks(page, ["Castle", "Jewels"]);
  assert.equal(new URL(page.url()).search, "");
  await status(page, "7 assets in 2 packs").waitFor();

  await page.getByRole("textbox", { name: "Tag" }).fill("Old");
  await page.keyboard.press("Enter");
  await waitForPacks(page, ["Castle"]);
  await page.getByRole("button", { name: "Old Remove" }).click();
  await waitForPacks(page, ["Castle", "Jewels"]);
  await search(page).fill("gem");
  await waitForPacks(page, ["Jewels"]);
  await choice("Sprites 0").waitFor();
  assert.ok(await choice("Sprites 0").isDisabled());
  await page.getByRole("button", { name: "Clear Search and Filters" }).click();
  await waitForPacks(page, ["Castle", "Jewels"]);
  assert.equal(await search(page).inputValue(), "");
});

test("AC-U27 an old answer never replaces a newer one", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plain(3, "Wall"));
  await addPack(site.ctx, "Forest", plain(3, "Pine"));
  const page = await site.open("/");
  await waitForPacks(page, ["Castle", "Forest"]);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const old: Promise<void>[] = [];
  await page.route(/\/(shelves|facets)\?.*query=wall/, (route) => {
    // The page may have given it up by then.
    const answer = async () => {
      await held;
      await route.continue().catch(() => {});
    };
    old.push(answer());
  });
  const asked = page.waitForRequest(/shelves\?.*query=wall/);
  await search(page).fill("wall");
  await asked;
  await waitForPacks(page, ["Castle", "Forest"]);
  await search(page).fill("pine");
  await waitForPacks(page, ["Forest"]);
  release();
  await Promise.all(old);
  // A request that is sent and answered after the old ones.
  await page.evaluate('fetch("/api/v1/session").then((response) => response.text())');
  await waitForPacks(page, ["Forest"]);
  await status(page, "3 assets in 1 pack").waitFor();
});

test("AC-U28 an empty library says how to add the first pack", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/?query=wall");
  await page.getByRole("heading", { name: "Add Your First Pack" }).waitFor();
  await page.getByText(site.root, { exact: false }).waitFor();
  assert.match(await page.locator("main").innerText(), /downloads folder is .*downloads/);
  assert.equal(await page.getByText("Nothing Matches").count(), 0);

  await addPack(site.ctx, "Castle", plain(3));
  await page.reload();
  await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
  await page.getByText("to see all 3 assets").waitFor();
  assert.equal(await page.getByText("Add Your First Pack").count(), 0);
});

test("AC-U29 a hostile name is text and stays inside its box", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const names = [
    "W".repeat(300),
    '<img src=x onerror="document.title=1"><b>bold</b>',
    `${"קסם עתיק ".repeat(30)}!`,
  ];
  for (const name of names)
    await addPack(site.ctx, name, [{ name, paths: [`${name.replaceAll("/", "")}.dat`] }]);
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open("/", { viewport });
    await packNames(page).nth(2).waitFor();
    assert.deepEqual((await packNames(page).allTextContents()).sort(), [...names].sort());
    assert.equal(await page.locator("main img, main b:has-text('bold')").count(), 0);
    for (const name of names) {
      const shelf = page.locator("[data-shelf]").filter({ hasText: name });
      const outer = await boxOf(shelf);
      const state = shelf.getByText("No license found", { exact: true });
      for (const inner of [
        shelf.getByRole("heading"),
        shelf.locator(".total"),
        state,
        cellsIn(shelf),
      ]) {
        const box = await boxOf(inner);
        assert.ok(box.x >= outer.x - 1 && box.x + box.width <= outer.x + outer.width + 1);
        assert.ok(box.y >= outer.y - 1 && box.y + box.height <= outer.y + outer.height + 1);
      }
      assert.equal(await cellsIn(shelf).getAttribute("aria-label"), `${name}, no license found`);
    }
    const main = 'document.querySelector("main")';
    assert.ok(await page.evaluate(`${main}.scrollWidth <= ${main}.clientWidth`));
  }
});

test("AC-U1 only shelves near the view are in the page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site, 70);
  const page = await site.open("about:blank", { viewport: DESKTOP });
  const asked: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/shelves")) asked.push(url);
  });
  await page.goto("/");
  await packNames(page).first().waitFor();
  assert.equal(asked.length, 1, "The next ones are read when a person comes near the end.");
  assert.equal(asked[0]?.searchParams.get("limit"), "30");
  const seen = new Set<string>();
  for (let top = 0; !seen.has("Pack 70"); top += 600) {
    assert.ok(top < 70 * 300, "The end is reached.");
    await scrollTo(page, top);
    const view = { top: await topOfView(page), bottom: DESKTOP.height };
    await until(async () => {
      // In one step, because a shelf can leave the page between two.
      const known = await page.evaluate<readonly { y: number; height: number }[]>(
        `[...document.querySelectorAll("[data-shelf]")].map((shelf) => shelf.getBoundingClientRect().toJSON())`,
      );
      const isFull = known.some(({ y, height }) => y + height >= view.bottom) || top > 69 * 150;
      return (
        isFull &&
        known.every(({ y, height }) => y < view.bottom + MARGIN && y + height > view.top - MARGIN)
      );
    }, `the shelves at ${top}`);
    for (const name of await packNames(page).allTextContents()) seen.add(name);
  }
  assert.equal(seen.size, 70);
  assert.equal(asked.length, 3);
});

test("AC-U26 back from a pack, the library is at the same place", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site, 70);
  const page = await site.open("/", { viewport: DESKTOP });
  await packNames(page).first().waitFor();
  await until(async () => {
    await scrollTo(page, 1_000_000);
    return (await packNames(page).allTextContents()).includes("Pack 70");
  }, "the last shelf");
  await scrollTo(page, 8000);
  const place = async () => {
    const box = await boxOf(page.locator("[data-shelf='50']"));
    return Math.round(box.y);
  };
  await page.locator("[data-shelf='50']").waitFor();
  const before = await place();
  const name = (await page.locator("[data-shelf='50'] h2").textContent()) ?? "";

  for (const goBack of [
    () => page.goBack(),
    () => page.getByRole("link", { name: "Back to Library" }).click(),
  ]) {
    await page.getByRole("link", { name, exact: true }).click();
    await page.getByRole("heading", { level: 1, name }).waitFor();
    await goBack();
    await until(async () => Math.abs((await place()) - before) <= 1, "the same place");
  }

  // Larger cells make the shelves above higher, and the one at the top stays at the top.
  const firstInView = () =>
    page.evaluate<string>(`[...document.querySelectorAll("[data-shelf]")].find((shelf) =>
      shelf.getBoundingClientRect().bottom > document.querySelector("main").getBoundingClientRect().top
    ).dataset.shelf`);
  const first = await firstInView();
  await page.getByRole("slider", { name: "Size" }).fill("132");
  await until(async () => (await firstInView()) === first, "the same shelf at the top");
  assert.ok((await boxOf(cellsIn(page.locator("main")).first())).height > 120);

  await search(page).fill("stone");
  await status(page, "210 assets in 70 packs").waitFor();
  await until(async () => (await firstInView()) === "0", "the start of the new list");
  await page.reload();
  assert.equal(await page.getByRole("slider", { name: "Size" }).inputValue(), "132");
});
