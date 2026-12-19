import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page, Request } from "playwright-core";

import { writeFields } from "../../src/query/fields.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { openSite, type Site } from "../support/browser.ts";
import { editPackShown } from "../support/edits.ts";
import {
  attributesOf,
  cellsIn,
  drawn,
  hasFocus,
  NO_PREVIEW,
  packNames,
  shelfOf,
  waitForPacks,
} from "../support/library-page.ts";
import { makePng, makeWav } from "../support/media.ts";
import { type AssetSpec, addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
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

async function boxOf(place: Locator) {
  return (await place.boundingBox()) ?? assert.fail("It is in the page.");
}

/** Asks again until it holds, for what no element tells. */
async function until(holds: () => boolean | Promise<boolean>, what: string): Promise<void> {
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
  await status(page, "50 Assets in 3 Packs").waitFor();

  await search(page).fill("wall");
  await waitForPacks(page, ["Zeta", "Alpha"]);
  await status(page, "41 Assets in 2 Packs").waitFor();
  const zeta = shelfOf(page, "Zeta");
  await zeta.getByTitle("40 Assets", { exact: true }).waitFor();
  const names = await attributesOf(cellsIn(zeta), "aria-label");
  assert.ok(names.length > 20 && names.every((name) => name?.startsWith("Wall ")));
  await shelfOf(page, "Alpha").getByTitle("1 Asset", { exact: true }).waitFor();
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

test("a shelf has the facts of its pack and nothing of its license", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const license = "proposed";
  await addPack(site.ctx, "Castle", plain(2), { collection: "Buildings", license });
  await site.ctx.db.updateTable("packs").set({ vendor: "Stone Works" }).execute();
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open("/", { viewport });
    const head = shelfOf(page, "Castle").locator(".head");
    const notices = head.getByTitle(/^\d+ Notices?$/);
    for (const fact of [
      head.getByRole("heading", { name: "Castle" }),
      head.getByText("Stone Works", { exact: true }),
      head.getByText("Buildings", { exact: true }),
      head.getByTitle("2 Assets", { exact: true }),
      notices,
    ]) {
      await fact.waitFor();
    }
    assert.doesNotMatch(await head.innerText(), /license|confirmed/i);
    assert.equal(await head.locator(".mark").count(), 0);
    // Of a finger, on a phone.
    await head.click({ position: { x: 40, y: (await boxOf(head)).height - 4 }, trial: true });
    await page.close();
  }
});

test("AC-U166 a cell has a corner only when its asset has a notice", TEST_TIMEOUT, async (t) => {
  const picture = await makePng(16, 16);
  const site = await openSite(t, {
    archives: { "castle.zip": { "Arch.png": picture, "Gate.png": picture, "Wall.png": picture } },
  });
  // Nobody confirmed a license of this pack, which marks none of them.
  const gate = site.ctx.db.updateTable("files").where("rel_path", "like", "%Gate.png");
  await gate.set({ missing: 1 }).execute();
  const page = await site.open("/");
  const castle = page.locator("[data-shelf]");
  await castle.getByTitle(/Notices?$/).waitFor();
  const names = (await attributesOf(cellsIn(castle), "aria-label")).toSorted();
  assert.deepEqual(names, ["Arch", "Gate, Notice", "Wall"]);
  const corners = page.locator("[data-asset]").filter({ has: page.locator(".corner") });
  assert.deepEqual(await attributesOf(corners, "aria-label"), ["Gate, Notice"]);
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
  assert.ok(await choice("No License 0").isDisabled());
  await choice("Sprites 3").click();
  await waitForPacks(page, ["Castle", "Jewels"]);
  await choice("Treasure 4").click();
  await choice("Confirmed 4").click();
  await waitForPacks(page, ["Jewels"]);

  await page.getByRole("combobox", { name: "Tag" }).fill("Old");
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
  await page.getByRole("button", { name: "Clear Search and Filters" }).click();
  await waitForPacks(page, ["Castle", "Jewels"]);
  assert.equal(new URL(page.url()).search, "");
  await status(page, "7 Assets in 2 Packs").waitFor();

  await page.getByRole("combobox", { name: "Tag" }).fill("Old");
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

test("AC-U170 AC-U171 the filters are a sheet on a phone", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const gems = plain(4, "Gem").map((asset) => ({ ...asset, kind: "icon" as const }));
  await addPack(site.ctx, "Castle", [...plain(1), ...gems]);
  const page = await site.open("/?query=castle", { viewport: PHONE });
  const opener = page.getByRole("banner").getByRole("button", { name: /^Filters/ });
  const sheet = page.getByRole("dialog", { name: "Filters" });
  const inSheet = (name: string | RegExp) => sheet.getByRole("button", { name, exact: true });
  const isClosed = async (): Promise<void> => {
    await sheet.waitFor({ state: "detached" });
    assert.match((await page.evaluate<string>("document.activeElement.ariaLabel")) ?? "", /^Filt/);
  };
  assert.equal(await sheet.count(), 0);

  await opener.click();
  await inSheet("Show 5 Assets").waitFor();
  const { x, y, width, height } = await boxOf(sheet);
  assert.deepEqual([x, width, Math.round(y + height)], [0, PHONE.width, PHONE.height]);
  assert.equal(await inSheet("Clear").count(), 0, "Nothing is set.");
  await inSheet(/^Sprites 1/).click();
  await inSheet("Show 1 Asset").click();
  await isClosed();
  // The button says how many are set, for the eye and for the ear.
  assert.equal(await opener.getAttribute("aria-label"), "Filters, 1 Set");
  assert.equal(await opener.innerText(), "1");

  await opener.click();
  await inSheet(/^Icons 4/).click();
  await page.waitForURL(/kind=sprite&kind=icon$/);
  // It clears what is set here, and not what was typed into the search.
  await inSheet("Clear").click();
  await page.waitForURL(/\/\?query=castle$/);
  await inSheet("Show 5 Assets").waitFor();
  await inSheet("Close").click();
  await isClosed();
  await opener.click();
  await sheet.waitFor();
  await page.keyboard.press("Escape");
  await isClosed();
  await opener.click();
  await sheet.waitFor();
  await page.mouse.click(PHONE.width / 2, 5);
  await isClosed();
});

test(
  "AC-U170 AC-U171 the sheet of the filters after a failed count and a large window",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Castle", plain(3));
    const page = await site.open("/", { viewport: PHONE, expected: [/500 \(Internal/] });
    const sheet = page.getByRole("dialog", { name: "Filters" });
    const opener = page.getByRole("banner").getByRole("button", { name: /^Filters/ });
    await opener.click();
    await sheet.getByRole("button", { name: "Show 3 Assets" }).waitFor();
    const error = { error: { code: "internal", message: "Something went wrong." } };
    await page.route(/\/facets\?.*kind=sprite/, (route) =>
      route.fulfill({ status: 500, json: error }),
    );
    await sheet.getByRole("button", { name: /^Sprites/ }).click();
    await sheet.getByRole("button", { name: "Show Assets", exact: true }).waitFor();

    await page.setViewportSize(DESKTOP);
    await page.getByRole("complementary", { name: "Filters" }).waitFor();
    await page.setViewportSize(PHONE);
    await opener.waitFor();
    await drawn(page);
    assert.equal(await sheet.count(), 0, "Nobody asked for it.");
  },
);

test("AC-U27 AC-U130 a choice that is given up keeps the focus", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const song = { name: "Song", kind: "audio_music", paths: ["song.ogg"], tags: ["loud"] } as const;
  await addPack(site.ctx, "Castle", [...plain(3), song]);
  const page = await site.open("/?kind=sprite&tag=loud");
  const choice = (name: string) =>
    page.getByRole("complementary", { name: "Filters" }).getByRole("button", { name });
  await choice("Sprites 0").focus();
  await page.keyboard.press("Enter");
  await waitForPacks(page, ["Castle"]);
  await choice("Music 1").waitFor();
  await drawn(page);
  assert.equal(await choice("Sprites 0").getAttribute("aria-pressed"), "false");
  assert.ok(await hasFocus(choice("Sprites 0")));
  await page.keyboard.press("Enter");
  await drawn(page);
  assert.equal(new URL(page.url()).search, "?tag=loud", "It leads nowhere.");
});

test("AC-U16 a collection without assets can be taken away", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plain(3), { collection: "Buildings" });
  const { id } = await site.ctx.db.selectFrom("collections").select("id").executeTakeFirstOrThrow();
  await editPackShown(site.ctx, packId, { collection: null });
  for (const viewport of [PHONE, DESKTOP]) {
    const page = await site.open(`/?collectionId=${id}&kind=sprite`, {
      viewport,
      expected: [/404 \(Not Found\)/],
    });
    await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
    if (viewport === PHONE) await page.getByRole("button", { name: "Filters, 2 Set" }).click();
    await page
      .getByRole("group", { name: "Collection" })
      .getByRole("button", { name: "No Assets Remove" })
      .click();
    await page.waitForURL(/\/\?kind=sprite$/);
    if (viewport === PHONE) await page.keyboard.press("Escape");
    await waitForPacks(page, ["Castle"]);
    await page.close();
  }
});

test("AC-U25 AC-U169 the line above the shelves has room for its text", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site, 12);
  const error = { error: { code: "internal", message: "Something went wrong." } };
  for (const isFailed of [false, true]) {
    const page = await site.open("about:blank", {
      viewport: { width: 320, height: 568 },
      expected: [/500 \(Internal/],
    });
    if (isFailed) {
      await page.route(/\/facets\?/, (route) => route.fulfill({ status: 500, json: error }));
    }
    await page.goto("/?query=stone");
    const bar = page.locator(".bar");
    await (isFailed
      ? page.getByRole("button", { name: "Count Again" }).waitFor()
      : status(page, "36 Assets in 12 Packs").waitFor());
    for (const scale of [1, 2]) {
      await page.evaluate(`for (const part of document.querySelectorAll(".bar, .bar *"))
        part.style.fontSize = "${13 * scale}px"`);
      await drawn(page);
      const [line, text] = [await boxOf(bar), await boxOf(bar.getByRole("status"))];
      const told = `at ${scale * 100} %${isFailed ? " after a failed count" : ""}`;
      assert.ok(text.y >= line.y && text.y + text.height <= line.y + line.height, `Inside ${told}`);
      await page.getByRole("main").focus();
      // Above the view, and near enough to be in the page.
      await scrollTo(page, 450);
      await drawn(page);
      const name = shelfOf(page, "Pack 2").getByRole("link", { name: "Pack 2" });
      await name.focus();
      const { y } = await boxOf(name);
      const { y: top, height } = await boxOf(bar);
      assert.ok(y >= top + height, `The name at ${y} is below ${top + height} ${told}`);
    }
    await page.close();
  }
});

test("AC-U169 all that is pressed in the library fits a finger", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const collection = "A Collection With a Name That Takes More Than One Line of a Sheet";
  const packId = await addPack(site.ctx, "Castle", plain(90), { collection, tags: ["old"] });
  const source = { source_url: "https://store.example/castle", vendor: "Stone Works" };
  await site.ctx.db.updateTable("packs").set(source).execute();
  for (const width of [320, 390, 900]) {
    const page = await site.open("about:blank", { viewport: { width, height: 800 } });
    for (const path of ["/?tag=old", `/packs/${packId}?tag=old`]) {
      await page.goto(path);
      await cellsIn(page.getByRole("main")).first().waitFor();
      const low = () =>
        page.evaluate<readonly string[]>(`[
          ...document.querySelectorAll("main, .filters"),
        ].flatMap((part) => [...part.querySelectorAll("a, button, summary, input, label")])
          .filter((one) => one.checkVisibility({ visibilityProperty: true }))
          .filter((one) => !one.matches(".shelf .name, label input, [type=range]"))
          .filter((one) => one.getBoundingClientRect().height < 40)
          .map((one) => one.outerHTML.slice(0, 120))`);
      assert.deepEqual(await low(), [], `${path} at ${width} px`);
      await page.getByRole("button", { name: "Filters, 1 Set" }).click();
      await page.getByRole("button", { name: "Close", exact: true }).waitFor();
      assert.deepEqual(await low(), [], `the filters of ${path} at ${width} px`);
      const fits = `[...document.querySelectorAll("main, .filters")].every(
        (one) => one.scrollWidth <= one.clientWidth)`;
      assert.ok(await page.evaluate(fits), `Nothing is cut off in ${path} at ${width} px.`);
    }
    await page.close();
  }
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
  await status(page, "3 Assets in 1 Pack").waitFor();
});

test("AC-U28 an empty library says how to add the first pack", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/?query=wall");
  await page.getByRole("heading", { name: "Add Your First Pack" }).waitFor();
  await page.getByText(site.root, { exact: false }).waitFor();
  assert.match(await page.locator("main").innerText(), /Downloads Folder .*downloads/);
  assert.equal(await page.getByText("Nothing Matches").count(), 0);
  // Who uses Satchel from another computer cannot reach that folder.
  await page.getByRole("main").getByRole("link", { name: "Upload" }).click();
  await page.getByRole("button", { name: "Choose Files" }).waitFor();

  await addPack(site.ctx, "Castle", plain(3));
  await page.goto("/?query=wall");
  await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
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
      for (const inner of [
        shelf.getByRole("heading"),
        shelf.locator(".total"),
        // A scan finds sooner or later that the files of this test are not there.
        ...(await shelf.locator(".open-notices").all()),
        cellsIn(shelf),
      ]) {
        const box = await boxOf(inner);
        assert.ok(box.x >= outer.x - 1 && box.x + box.width <= outer.x + outer.width + 1);
        assert.ok(box.y >= outer.y - 1 && box.y + box.height <= outer.y + outer.height + 1);
      }
      const label = (await cellsIn(shelf).getAttribute("aria-label")) ?? "";
      assert.equal(label.replace(/, Notice$/, ""), name);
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
      const isFull = known.some(({ y, height }) => y + height >= view.bottom);
      return (
        (isFull || (await packNames(page).allTextContents()).includes("Pack 70")) &&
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
  await scrollTo(page, 6700);
  const place = async () => {
    const box = await boxOf(page.locator("[data-shelf='50']"));
    return Math.round(box.y);
  };
  await page.locator("[data-shelf='50']").waitFor();
  const before = await place();
  const name = (await page.locator("[data-shelf='50'] h2").textContent()) ?? "";

  for (const goBack of [
    () => page.goBack(),
    () => page.getByRole("link", { name: "← Library" }).click(),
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
  await status(page, "210 Assets in 70 Packs").waitFor();
  await until(async () => (await firstInView()) === "0", "the start of the new list");
  await page.reload();
  assert.equal(await page.getByRole("slider", { name: "Size" }).inputValue(), "132");
});

interface Look {
  /** Whether the shelves at both ends of the view are in the page, which follows a scroll later. */
  readonly isDrawn: boolean;
  readonly isEnd: boolean;
  readonly shelves: readonly (readonly [string, string])[];
}

/** How many one request of the page asks for. */
const SHELVES_AT_ONCE = 30;
/** More than there is between two shelves. */
const BETWEEN_SHELVES = 40;

const lookAtShelves = (page: Page) =>
  page.evaluate<Look>(`{
    const main = document.querySelector("main");
    const shelves = [...document.querySelectorAll("[data-shelf]")];
    const view = main.getBoundingClientRect();
    const list = shelves[0]?.parentElement.getBoundingClientRect();
    const from = Math.max(view.top, list?.top) + ${BETWEEN_SHELVES};
    const to = Math.min(view.bottom, list?.bottom) - ${BETWEEN_SHELVES};
    const boxes = shelves.map((shelf) => shelf.getBoundingClientRect());
    ({
      isDrawn: boxes.some((box) => box.top <= from && box.bottom + ${BETWEEN_SHELVES} >= from) &&
        boxes.some((box) => box.top - ${BETWEEN_SHELVES} <= to && box.bottom >= to),
      isEnd: main.scrollTop + main.clientHeight >= main.scrollHeight - 1,
      shelves: shelves.map((shelf) => [
        shelf.dataset.shelf, shelf.querySelector("h2").textContent,
      ]),
    })
  }`);

/**
 * Follows the requests for shelves. "networkidle" cannot tell that they are over, because a page
 * that was idle once counts as idle for ever.
 */
function followShelves(page: Page) {
  const running = new Set<Request>();
  let parts = 0;
  const start = (request: Request): void => {
    if (request.url().includes("/shelves?")) running.add(request);
  };
  const end = (request: Request): void => {
    if (running.delete(request)) parts += 1;
  };
  page.on("request", start).on("requestfinished", end).on("requestfailed", end);
  return {
    isRunning: (): boolean => running.size > 0,
    /** How many ended so far. */
    partsRead: (): number => parts,
    stop: (): void => {
      page.off("request", start).off("requestfinished", end).off("requestfailed", end);
    },
  };
}

/** The names of all shelves by their place, read by scrolling to the end. */
async function readShelves(page: Page): Promise<readonly string[]> {
  const names = new Map<number, string>();
  const reading = followShelves(page);
  let top = 0;
  for (let isEnd = false; !isEnd; top += 500) {
    await scrollTo(page, top);
    let look = await lookAtShelves(page);
    await until(async () => {
      look = await lookAtShelves(page);
      return look.isDrawn && !reading.isRunning();
    }, `the shelves at ${top}`);
    for (const [index, name] of look.shelves) names.set(Number(index), name);
    isEnd = look.isEnd;
  }
  reading.stop();
  return [...names].sort(([a], [b]) => a - b).map(([, name]) => name);
}

/**
 * Does something that scrolls, and waits for the end of it. A key that is pressed before the browser
 * has ended the last scroll can be lost, also when nothing moves any more.
 */
async function scrollBy(page: Page, act: () => Promise<unknown>): Promise<void> {
  await page.evaluate(`{
    const main = document.querySelector("main");
    window.scrolled = new Promise((done) => main.addEventListener("scrollend", done, { once: true }));
    0
  }`);
  await act();
  await page.evaluate("window.scrolled.then(() => 0)");
}

const firstInView = (page: Page) =>
  page.evaluate<string>(`[...document.querySelectorAll("[data-shelf]")].find((shelf) =>
    shelf.getBoundingClientRect().bottom > document.querySelector(".bar").getBoundingClientRect().bottom
  )?.querySelector("h2").textContent ?? ""`);

/** Scrolls until a shelf is right below the bar, and waits until the page has drawn it. */
async function scrollToShelf(page: Page, name: string): Promise<void> {
  // All shelves of this library are equally high, so its place is known before it is drawn.
  const number = Number(name.slice("Pack ".length));
  const isThere = async (): Promise<boolean> => {
    await page.evaluate(`{
      const main = document.querySelector("main");
      const bar = document.querySelector(".bar").getBoundingClientRect();
      const [one, other] = document.querySelectorAll("[data-shelf]");
      const [from, to] = [one, other].map((shelf) => shelf.getBoundingClientRect().top);
      const first = from - Number(one.dataset.shelf) * (to - from);
      main.scrollTop += first + ${number - 1} * (to - from) - bar.bottom + 2;
    }`);
    return (await firstInView(page)) === name;
  };
  await until(isThere, `${name} at the top`);
}

async function rename(site: Site, from: string, to: string): Promise<void> {
  const { id } = await site.ctx.db
    .selectFrom("packs")
    .select("id")
    .where("name", "=", from)
    .executeTakeFirstOrThrow();
  await writeFields(site.ctx, "pack", id, { name: to });
  await refreshPackSearch(site.ctx, id);
}

const showChanges = async (page: Page): Promise<void> => {
  await page.clock.fastForward(5000);
  await page.getByRole("button", { name: "Show Changes" }).click();
};

test(
  "AC-U100 no pack comes twice when the library changes between two parts",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPacks(site, 59);
    const page = await site.open("/?query=stone", { viewport: DESKTOP });
    await status(page, "177 Assets in 59 Packs").waitFor();
    await addPack(site.ctx, "Quarry", plain(30));
    const found = await readShelves(page);
    assert.equal(new Set(found).size, found.length, "Each pack is there once.");
    for (let n = 1; n <= 59; n += 1) assert.ok(found.includes(`Pack ${n}`), `Pack ${n}`);

    await page.goto("/");
    await status(page, "207 Assets in 60 Packs").waitFor();
    // One that was shown moves behind what is read, and one that was not read moves before it.
    await rename(site, "Pack 1", "Zebra");
    await rename(site, "Pack 59", "Amber");
    const shown = await readShelves(page);
    assert.deepEqual(
      shown.filter((name) => ["Pack 1", "Zebra", "Amber", "Pack 59"].includes(name)),
      ["Pack 1"],
    );
    assert.equal(shown.length, 59);
    await showChanges(page);
    await until(async () => (await readShelves(page)).length === 60, "all packs");
  },
);

test("AC-U101 the focus stays on a shelf that is scrolled away", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (let n = 1; n <= 25; n += 1) await addPack(site.ctx, `Pack ${n}`, plain(40));
  const page = await site.open("/", { viewport: PHONE });
  const scrolled = () => page.evaluate<number>('document.querySelector("main").scrollTop');
  const shelf = shelfOf(page, "Pack 1");
  for (const name of ["Pack 1", "Show All 40 of Pack 1"]) {
    if ((await scrolled()) > 0) await scrollBy(page, () => scrollTo(page, 0));
    const link = shelf.getByRole("link", { name, exact: true });
    await link.focus();
    for (let n = 1; n <= 6; n += 1) {
      const before = await scrolled();
      await scrollBy(page, () => page.keyboard.press("PageDown"));
      assert.ok((await scrolled()) > before + 200, `${name}, page ${n}`);
    }
    assert.ok((await scrolled()) > 2000);
    assert.ok(await hasFocus(link), name);
    assert.equal(await page.locator("[data-shelf='3']").count(), 0, "Others are not kept.");
  }
  await page.keyboard.press("Shift+Tab");
  assert.equal(await focused(page), await cellsIn(shelf).first().getAttribute("data-asset"));
});

test(
  "AC-U102 without the shelf at the top, the next one is shown and no more is read",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPacks(site, 100);
    const page = await site.open("/", { viewport: DESKTOP });
    await packNames(page).first().waitFor();
    await scrollTo(page, 1000);
    await until(async () => /^Pack (?!1$)/.test(await firstInView(page)), "the scroll");
    const gone = await firstInView(page);
    const number = Number(gone.slice(5));
    await rename(site, gone, "Zebra");
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/shelves?")) asked.push(request.url());
    });
    await showChanges(page);
    await until(async () => (await firstInView(page)) === `Pack ${number + 1}`, "the next shelf");
    await page.waitForLoadState("networkidle");
    assert.equal(asked.length, 1);
  },
);

test(
  "AC-U103 a window that is wider than the screen gets full shelves",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    for (let n = 1; n <= 40; n += 1) await addPack(site.ctx, `Pack ${n}`, plain(220));
    const screen = { width: 1200, height: 900 };
    const areFull = (page: Page) =>
      page.evaluate<boolean>(`{
      const shelf = [...document.querySelectorAll("[data-shelf]")].find((each) =>
        each.getBoundingClientRect().bottom > 300);
      const cells = [...shelf.querySelectorAll("[data-asset]")].map((cell) => cell.getBoundingClientRect());
      const all = shelf.querySelector(".show-all").getBoundingClientRect();
      const last = cells.filter((cell) => Math.abs(cell.top - all.top) < 2);
      Math.round(all.left - Math.max(...last.map((cell) => cell.right))) === 3;
    }`);
    const wide = await site.open("about:blank", { viewport: { width: 3000, height: 900 }, screen });
    await wide.addInitScript('localStorage.setItem("satchel.cell-size", "52")');
    await wide.goto("/");
    await packNames(wide).first().waitFor();
    const asked = async (page: Page) => page.evaluate<number>("innerWidth / screen.width");
    assert.ok((await asked(wide)) > 2, "The window is wider than the screen.");
    assert.ok(await areFull(wide));
    assert.ok((await shelfOf(wide, "Pack 1").boundingBox())?.height ?? 0 > 180, "It has 3 rows.");

    const page = await site.open("about:blank", { viewport: { width: 1200, height: 900 }, screen });
    await page.addInitScript('localStorage.setItem("satchel.cell-size", "52")');
    await page.goto("/");
    await packNames(page).first().waitFor();
    await scrollTo(page, 3000);
    await until(async () => /^Pack (?!1$)/.test(await firstInView(page)), "the scroll");
    const first = await firstInView(page);
    await page.setViewportSize({ width: 3000, height: 900 });
    await until(async () => (await cellsIn(shelfOf(page, first)).count()) > 100, "a fuller shelf");
    assert.ok(await areFull(page));
    await until(async () => (await firstInView(page)) === first, "the same shelf at the top");
  },
);

const PREVIEWS = /\/api\/v1\/assets\/\w+\/preview/;
const pictures = (count: number): AssetSpec[] =>
  Array.from({ length: count }, (_, n) => ({
    name: `Gem ${n}`,
    kind: "icon",
    paths: [`gem-${n}.png`],
  }));

test(
  "AC-U104 a preview that does not come says what it is, and others go on",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Jewels", pictures(6));
    const page = await site.open("about:blank");
    const asked: string[] = [];
    // Nobody ever answers the first four.
    await page.route(PREVIEWS, async (route) => {
      asked.push(route.request().url());
      if (asked.length > 4) await route.fulfill({ body: await makePng(8, 8) });
    });
    await page.goto("/");
    await until(async () => asked.length === 4, "the first four");
    await page.clock.fastForward(1000);
    await cellsIn(page.locator("main")).getByText("gem-5.png").waitFor();
    assert.equal(await cellsIn(page.locator("main")).getByText("Icon").count(), 6);
    await page.clock.fastForward(45_000);
    await until(async () => (await page.locator("[data-asset] img").count()) === 2, "the others");
    assert.equal(await cellsIn(page.locator("main")).getByText("Icon").count(), 4);
  },
);

test("AC-U105 a cleared search starts at the top", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site, 25);
  const page = await site.open("/", { viewport: DESKTOP });
  await packNames(page).first().waitFor();
  const scrollAway = async () => {
    await scrollTo(page, 2000);
    await until(async () => /^Pack (?!1$)/.test(await firstInView(page)), "the scroll");
  };
  for (const [query, found] of [
    ["stone", "75 Assets in 25 Packs"],
    ["zzz", "0 Assets in 0 Packs"],
  ] as const) {
    await scrollAway();
    await search(page).fill(query);
    await status(page, found).waitFor();
    // The list comes on its own, and one that was never shown leaves the place as it is.
    await until(async () => !/^Pack (?!1$)/.test(await firstInView(page)), `the list for ${query}`);
    await page.getByRole("button", { name: "Clear Search and Filters" }).click();
    await page.waitForURL((url) => url.search === "");
    await until(async () => (await firstInView(page)) === "Pack 1", `the top after ${query}`);
  }
  await page.goBack();
  await page.goBack();
  await until(async () => (await firstInView(page)) !== "", "a list");
});

test(
  "AC-U105 a search without an answer keeps the shelves, and a failed count is told",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Castle", plain(3, "Wall"));
    await addPack(site.ctx, "Forest", plain(4, "Pine"));
    const page = await site.open("/", { expected: [/Failed to load resource/] });
    await waitForPacks(page, ["Castle", "Forest"]);
    const API = /\/api\/v1\//;
    await page.route(API, (route) => route.abort());
    await search(page).fill("wall");
    await page.getByText("Satchel cannot be reached").waitFor();
    await page.waitForURL(/query=wall/);
    await waitForPacks(page, ["Castle", "Forest"]);
    await page.unroute(API);
    await page.clock.fastForward(5000);
    await waitForPacks(page, ["Castle"]);

    const error = { error: { code: "internal", message: "Something went wrong." } };
    await page.route(/\/(facets|shelves)\?.*query=pine/, (route) =>
      route.fulfill({ status: 500, json: error }),
    );
    await search(page).fill("pine");
    await status(page, "The number of matches could not be read.").waitFor();
    await page.getByRole("alert").getByText("Something went wrong.").waitFor();
    await waitForPacks(page, ["Castle"]);
    await page.unrouteAll();
    await page.getByRole("button", { name: "Count Again" }).click();
    await status(page, "4 Assets in 1 Pack").waitFor();
    await page.getByRole("button", { name: "Try Again" }).click();
    await waitForPacks(page, ["Forest"]);
  },
);

test(
  "AC-U107 a status from a link can be removed, and the focus stays near",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Castle", [
      { name: "Gate", paths: ["gate.dat"], tags: ["old", "iron"] },
      { name: "Notes", paths: ["notes.dat"], status: "ignored" },
    ]);
    const page = await site.open("/?status=ignored");
    await status(page, "1 Asset in 1 Pack").waitFor();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const field = page.getByRole("combobox", { name: "Tag" });
    await button("Ignored Remove").click();
    await page.waitForURL((url) => url.search === "");
    assert.equal(await button("Ignored Remove").count(), 0);
    assert.ok(await hasFocus(field));

    await page.goto("/?tag=old&tag=iron");
    await button("old Remove").click();
    await page.waitForURL(/\?tag=iron$/);
    assert.ok(await hasFocus(button("iron Remove")));
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => url.search === "");
    assert.ok(await hasFocus(field));
  },
);

test(
  "AC-U108 after an outage only the previews near the view are asked for",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    for (let n = 1; n <= 25; n += 1) await addPack(site.ctx, `Pack ${n}`, pictures(6));
    const page = await site.open("about:blank", {
      viewport: DESKTOP,
      expected: [/Failed to load resource/],
    });
    let isGone = true;
    const asked: string[] = [];
    await page.route(/\/api\/v1\/activity/, (route) => (isGone ? route.abort() : route.continue()));
    await page.route(PREVIEWS, async (route) => {
      if (isGone) return route.abort();
      asked.push(new URL(route.request().url()).pathname.split("/")[4] ?? "");
      return route.fulfill({ body: await makePng(8, 8) });
    });
    await page.goto("/");
    const inPage = () => attributesOf(page.locator("[data-asset]"), "data-asset");
    const areTold = async () =>
      (await page.locator("[data-asset] .no-preview").count()) ===
      (await page.locator("[data-asset]").count());
    const isDrawn = () =>
      page.evaluate<boolean>(`{
        const view = document.querySelector("main").getBoundingClientRect();
        [...document.querySelectorAll("[data-shelf]")].every((shelf) =>
          shelf.getBoundingClientRect().bottom > view.top - 600);
      }`);
    for (const top of [0, 1000, 2000, 3000]) {
      await scrollTo(page, top);
      await page.locator("[data-asset]").first().waitFor();
      // Until the page has followed the scroll, it has the failed previews of the last place.
      await until(isDrawn, `the shelves at ${top}`);
      await until(areTold, `the failed previews at ${top}`);
    }
    isGone = false;
    await page.clock.fastForward(5000);
    const cells = page.locator("[data-asset]");
    await until(async () => {
      const shown = await cells.locator("img").count();
      return shown > 0 && shown === (await cells.count());
    }, "the previews");
    assert.deepEqual([...asked].sort(), [...(await inPage())].sort());
  },
);

test(
  "AC-U109 the field for a tag offers those that begin with the text",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Castle", [
      { name: "Wall", paths: ["wall.dat"], tags: ["stone"] },
      { name: "Arch", paths: ["arch.dat"], tags: ["stone", "Stone Age"] },
      { name: "Gate", paths: ["gate.dat"], tags: ["steel"] },
    ]);
    await addPack(site.ctx, "Forest", [{ name: "Pine", paths: ["pine.dat"], tags: ["wood"] }]);
    const page = await site.open("/");
    await waitForPacks(page, ["Castle", "Forest"]);
    const field = page.getByRole("combobox", { name: "Tag" });
    const listed = page.getByRole("listbox", { name: "Tags" });
    const options = listed.getByRole("option");
    const marked = listed.getByRole("option", { selected: true });
    await field.pressSequentially("st");
    await options.nth(2).waitFor();
    const offered = () => attributesOf(options, "aria-label");
    assert.deepEqual(await offered(), ["stone, 2 Assets", "Stone Age, 1 Asset", "steel, 1 Asset"]);
    assert.equal(await marked.count(), 0);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.equal(await marked.getAttribute("aria-label"), "Stone Age, 1 Asset");
    assert.equal(
      await field.getAttribute("aria-activedescendant"),
      await marked.getAttribute("id"),
    );
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\?tag=stone$/);
    await status(page, "2 Assets in 1 Pack").waitFor();
    assert.equal(await field.inputValue(), "");

    // What is chosen is not offered again, and Escape closes only the list.
    await field.pressSequentially("stone");
    await options.first().waitFor();
    assert.deepEqual(await offered(), ["Stone Age, 1 Asset"]);
    await page.keyboard.press("Escape");
    await options.first().waitFor({ state: "hidden" });
    assert.equal(await field.inputValue(), "stone");
    await page.keyboard.press("ArrowDown");
    await options.first().click();
    await page.waitForURL(/\?tag=stone&tag=Stone\+Age$/);

    await field.fill("Wood");
    await page.getByRole("button", { name: "Add Tag" }).click();
    // The library has it in another spelling, which the address has from then on (AC-U191).
    await page.waitForURL(/&tag=wood$/);
    await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
  },
);

test(
  "AC-U103 a window that gets wider keeps a place beyond the first part",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPacks(site, 100);
    // The last one of a part can only be at the top once the next part is read.
    for (const number of [2 * SHELVES_AT_ONCE, 2 * SHELVES_AT_ONCE + 15]) {
      const name = `Pack ${number}`;
      const screen = { width: 1200, height: 900 };
      const page = await site.open("/", { viewport: screen, screen });
      await readShelves(page);
      await scrollToShelf(page, name);
      assert.equal(await firstInView(page), name);

      // So that each part is drawn, and scrolled to, before the next one is there.
      await page.route(/\/shelves\?/, async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await route.continue();
      });
      const wider = followShelves(page);
      await page.setViewportSize({ width: 3000, height: 900 });
      // Until then the last list is shown, or the start of the new one.
      const parts = Math.ceil(number / SHELVES_AT_ONCE);
      await until(() => wider.partsRead() >= parts, `${parts} parts`);
      await until(async () => (await firstInView(page)) === name, `${name} at the top`);
      await until(() => !wider.isRunning(), "the end of reading");
      assert.equal(await firstInView(page), name);
    }
  },
);

/** A cell that can be seen whole. */
interface PlacedCell {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const cellsInView = (page: Page) =>
  page.evaluate<readonly PlacedCell[]>(`{
    const isOnTop = (cell, x, y) => cell.contains(document.elementFromPoint(x, y));
    [...document.querySelectorAll("[data-asset]")].flatMap((cell) => {
      const { x, y, width, height, right, bottom } = cell.getBoundingClientRect();
      const isWhole = isOnTop(cell, x + 2, y + 2) && isOnTop(cell, right - 2, bottom - 2);
      return isWhole ? [{ id: cell.dataset.asset, x, y, width, height }] : [];
    });
  }`);

test("AC-U165 an asset opens and closes without a change of any cell", {
  timeout: 120_000,
}, async (t) => {
  const site = await openSite(t);
  for (let n = 1; n <= 14; n += 1) await addPack(site.ctx, `Pack ${n}`, plain(5 + ((n * 7) % 60)));
  const packId = await addPack(site.ctx, "Quarry", plain(700));
  const check = async (path: string): Promise<void> => {
    const page = await site.open(path, { viewport: DESKTOP });
    await cellsIn(page.locator("main")).first().waitFor();
    for (const width of [901, 1120, 1440, 2200]) {
      await page.setViewportSize({ width, height: 800 });
      for (const size of ["52", "84", "132"]) {
        await page.getByRole("slider", { name: "Size" }).fill(size);
        for (const at of ["start", "middle", "end"] as const) {
          const what = `${at} of ${path} at ${width} px with ${size}`;
          const top = { start: 0, middle: 900, end: 1_000_000 }[at];
          let before: readonly PlacedCell[] = [];
          // A part that arrives makes the list longer, so that its end is somewhere else.
          await until(async () => {
            const last = JSON.stringify(before);
            await scrollTo(page, top);
            await drawn(page);
            before = await cellsInView(page);
            return before.length > 0 && JSON.stringify(before) === last;
          }, `cells, ${what}`);
          // The one at the right edge is where the panel will be.
          const right = Math.max(...before.map((cell) => cell.x));
          const clicked = before.findLast((cell) => cell.x === right) ?? assert.fail(what);
          const cell = page.locator(`[data-asset="${clicked.id}"]`);
          // A locator would scroll first, and a person does not.
          await page.mouse.click(clicked.x + clicked.width / 2, clicked.y + clicked.height / 2);
          const panel = page.locator(".side-panel");
          const heading = panel.getByRole("heading", { level: 1 });
          await until(() => heading.isVisible(), `the panel, ${what}`);
          await drawn(page);

          const open = await boxOf(cell);
          assert.ok(Math.abs(open.y - clicked.y) <= 1, `${open.y} for ${clicked.y}, ${what}`);
          for (const { width: w, height: h } of await cellsInView(page)) {
            assert.ok(Math.abs(w - clicked.width) < 0.1, `The width of a cell, ${what}`);
            assert.ok(Math.abs(h - clicked.height) < 0.1, `The height of a cell, ${what}`);
          }
          const side = await boxOf(panel);
          assert.ok(side.width >= 300, `The panel has ${side.width} px, ${what}`);
          const list = await boxOf(page.locator(path === "/" ? ".shelves" : ".found .cells"));
          const edge = list.x + list.width;
          assert.ok(edge <= side.x && side.x - edge < 20, `${edge} beside ${side.x}, ${what}`);

          await page.keyboard.press("Escape");
          await panel.waitFor({ state: "detached" });
          await drawn(page);
          const closed = await boxOf(cell);
          assert.ok(Math.abs(closed.y - clicked.y) <= 1, `${closed.y}, closed ${what}`);
          assert.ok(Math.abs(closed.x - clicked.x) <= 1, `${closed.x}, closed ${what}`);
          assert.equal(await focused(page), clicked.id);
        }
      }
    }
    await page.close();
  };
  await Promise.all(["/", `/packs/${packId}`].map(check));
});

test("AC-U165 the line above the cells begins and ends where they do", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plain(60));
  for (const path of ["/", `/packs/${packId}`]) {
    const page = await site.open(path);
    await page.locator("[data-asset]").first().waitFor();
    for (const viewport of [PHONE, { width: 1024, height: 768 }, DESKTOP]) {
      await page.setViewportSize(viewport);
      await drawn(page);
      const [line, list] = [await boxOf(page.locator(".bar")), await boxOf(page.locator(".found"))];
      assert.deepEqual([line.x, line.width], [list.x, list.width], `${path} ${viewport.width}`);
    }
    await page.close();
  }
});
