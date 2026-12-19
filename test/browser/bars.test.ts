import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { listPolicies } from "../../src/query/policies.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { GLYPHS } from "../../web/src/glyphs.ts";
import { openSite } from "../support/browser.ts";
import { boxOf, NO_PREVIEW, until, untilFocused, waitForPacks } from "../support/library-page.ts";
import { addEvidence } from "../support/license-page.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const PHONE = { width: 390, height: 844 };
const NARROW = { width: 320, height: 640 };
const SIDEWAYS = { width: 800, height: 360 };
const DESKTOP = { width: 1440, height: 900 };
const PAGES = ["Library", "Inbox", "Licenses", "Settings"];
/** What a finger can hit (AC-U169). */
const FINGER = 40;

const tabs = (page: Page) => page.getByRole("navigation", { name: "Main" });
const search = (page: Page) => page.getByRole("searchbox");
const closeSearch = (page: Page) => page.getByRole("button", { name: "Close Search" });
const clearSearch = (page: Page) => page.getByRole("button", { name: "Clear Search", exact: true });
const plain = (name: string) => [{ name, paths: [`${name}.dat`] }];

async function assertInside(page: Page, place: Locator, what: string): Promise<void> {
  const size = page.viewportSize() ?? assert.fail("The window has a size.");
  const { x, y, width, height } = await boxOf(place);
  assert.ok(x >= 0 && x + width <= size.width, `${what} is in the window from left to right.`);
  assert.ok(y >= 0 && y + height <= size.height, `${what} is in the window from top to bottom.`);
}

test("AC-U169 the pages and the search are at the bottom for a hand", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plain("Wall"));
  for (const viewport of [PHONE, NARROW, SIDEWAYS]) {
    const where = `in ${viewport.width} × ${viewport.height}`;
    const page = await site.open("/", { viewport, expected: [NO_PREVIEW] });
    for (const name of PAGES) {
      const link = tabs(page).getByRole("link", { name });
      await assertInside(page, link, `${name} ${where}`);
      const { y, height } = await boxOf(link);
      assert.ok(y > viewport.height - 90, `${name} is at the bottom ${where}.`);
      assert.ok(height >= FINGER, `${name} is ${height} high ${where}.`);
    }
    await assertInside(page, search(page), `The search ${where}`);
    const filters = page.getByRole("button", { name: "Filters", exact: true });
    await assertInside(page, filters, `The filters ${where}`);
    assert.ok((await boxOf(filters)).y < 60, `The filters are at the top ${where}.`);
    await page.close();
  }
});

test("AC-U169 no page is wider than a small window", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const license = await addEvidence(site);
  const pack = await site.ctx.db.selectFrom("packs").select("id").executeTakeFirstOrThrow();
  const page = await site.open("/", { viewport: NARROW, expected: [NO_PREVIEW] });
  const [policy] = await listPolicies(site.ctx);
  const paths = ["/", `/?packId=${pack.id}`, "/inbox", "/licenses", `/licenses/${license}`];
  const policies = [`/?policy=${policy?.id}`, `/policies/${policy?.id}`, "/policies/new"];
  for (const path of [...paths, ...policies, "/settings", "/icons"]) {
    await page.goto(path, { waitUntil: "networkidle" });
    await page.getByRole("heading", { level: 1 }).waitFor({ state: "attached" });
    const widths = await page.evaluate<readonly number[]>(
      `[document.documentElement, document.querySelector("main")].map((one) => one.scrollWidth)`,
    );
    assert.ok(Math.max(...widths) <= NARROW.width, `${path} is ${widths.join()} wide.`);
  }
});

test("AC-U169 the end of a page can be scrolled above the bar", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (let n = 1; n <= 8; n += 1) await addPack(site.ctx, `Pack ${n}`, plain(`Wall ${n}`));
  const page = await site.open("/", { viewport: PHONE, expected: [NO_PREVIEW] });
  // Only the shelves near the view are in the page, so the last one there need not be the last pack.
  for (const [path, end] of [
    ["/", '[data-shelf="7"] [data-asset]'],
    ["/icons", "section:last-of-type li:last-child"],
  ] as const) {
    await page.goto(path);
    await page.locator("main li").first().waitFor();
    const toEnd = `document.querySelector("main").scrollTop = 1e6`;
    await page.evaluate(toEnd);
    await page.locator(end).last().waitFor();
    // The font can come after the first scroll and make the page longer, so both are in one step.
    const [bottom, bar] = await page.evaluate<readonly [number, number]>(`(() => {
      ${toEnd};
      const end = [...document.querySelectorAll(${JSON.stringify(end)})].at(-1);
      const bar = document.querySelector('nav[aria-label="Main"]');
      return [end.getBoundingClientRect().bottom, bar.getBoundingClientRect().top];
    })()`);
    assert.ok(bottom <= bar, `The end of ${path} is at ${bottom}, and the bar at ${bar}.`);
  }
});

test("AC-U169 AC-U174 the search opens in place of the pages", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plain("Wall"));
  await addPack(site.ctx, "Forest", plain("Pine"));
  const page = await site.open("/", { viewport: PHONE });
  await waitForPacks(page, ["Castle", "Forest"]);
  const small = await boxOf(search(page));
  await search(page).click();
  await closeSearch(page).waitFor();
  await tabs(page).waitFor({ state: "hidden" });
  await page.getByPlaceholder("Search").fill("wall");
  // It grows over a moment.
  const isWide = async () => (await boxOf(search(page))).width > small.width * 2;
  await until(isWide, "room for the words");
  await waitForPacks(page, ["Castle"]);
  await page.waitForURL("**/?query=wall");

  // What it narrows is told as long as it does.
  await page.getByRole("link", { name: "Satchel" }).focus();
  assert.ok(await closeSearch(page).isVisible());
  await closeSearch(page).click();
  await waitForPacks(page, ["Castle", "Forest"]);
  await tabs(page).waitFor();
  await page.waitForURL((url) => url.search === "");
});

test("AC-U174 Escape and Enter in the search do only what is meant", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plain("Wall"));
  await addPack(site.ctx, "Forest", plain("Pine"));
  const page = await site.open("/", { viewport: PHONE, expected: [NO_PREVIEW] });
  await waitForPacks(page, ["Castle", "Forest"]);
  await search(page).click();
  await page.getByPlaceholder("Search").fill("wall");
  // This one only ends the choice of a letter, in Japanese for example.
  await search(page).dispatchEvent("keydown", { key: "Escape", isComposing: true });
  assert.ok(await closeSearch(page).isVisible());
  assert.equal(await search(page).inputValue(), "wall");
  // The keyboard of a phone goes away with the focus, and what was found is seen.
  await search(page).press("Enter");
  await page.locator("main:focus").waitFor();
  await waitForPacks(page, ["Castle"]);
  assert.equal(await search(page).inputValue(), "wall");
});

test("AC-U174 the search has one cross of our own in every window", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plain("Wall"));
  await addPack(site.ctx, "Forest", plain("Pine"));
  for (const viewport of [DESKTOP, PHONE]) {
    const where = `At ${viewport.width} px.`;
    const page = await site.open("/", { viewport, expected: [NO_PREVIEW] });
    await waitForPacks(page, ["Castle", "Forest"]);
    const crosses = page.locator("search").getByRole("button");
    assert.equal(await crosses.count(), 0, where);
    await search(page).click();
    await page.getByPlaceholder("Search").fill("wall");
    await waitForPacks(page, ["Castle"]);
    const cross = viewport === PHONE ? closeSearch(page) : clearSearch(page);
    await cross.waitFor();
    assert.equal(await crosses.count(), 1, where);
    // The end of the field, where a browser has its own, only takes the focus.
    const { x, y, width, height } = await boxOf(search(page));
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.click(x + width - 6, y + height / 2);
    assert.equal(await search(page).inputValue(), "wall", where);

    await cross.click();
    await waitForPacks(page, ["Castle", "Forest"]);
    assert.equal(await search(page).inputValue(), "", where);
    await cross.waitFor({ state: "detached" });
    if (viewport === DESKTOP) await untilFocused(search(page), "the search, for other words");
    await page.close();
  }
});

/** The texts on `--raised` that no panel lies below, also what gets it from the pointer. */
const RAISED_ON_GROUND = `(() => {
  const rulesOf = (rules) => [...rules].flatMap((rule) =>
    rule instanceof CSSMediaRule
      ? matchMedia(rule.conditionText).matches ? rulesOf(rule.cssRules) : []
      : rule instanceof CSSStyleRule && rule.style.getPropertyValue("background") === "var(--raised)"
        ? [rule.selectorText.replaceAll(":hover", "")]
        : []);
  const selectors = [...document.styleSheets].flatMap((sheet) => rulesOf(sheet.cssRules));
  const hasGround = (one) => [null, "::before"].some((part) => {
    const { backgroundColor, backgroundImage, content } = getComputedStyle(one, part);
    if (part !== null && content === "none") return false;
    return backgroundColor !== "rgba(0, 0, 0, 0)" || backgroundImage !== "none";
  });
  const isOnPanel = (one) => {
    for (let up = one.parentElement; up !== null && !up.matches("main, #root"); up = up.parentElement) {
      if (hasGround(up)) return true;
    }
    return false;
  };
  const found = selectors.flatMap((one) => [...document.querySelectorAll(one)]);
  return {
    count: found.length,
    onGround: found.filter((one) => one.textContent !== "" && !isOnPanel(one))
      .map((one) => one.className + ": " + one.textContent),
  };
})()`;

test("AC-U120 no text stands on a raised part right on the ground", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const license = await addEvidence(site);
  const asset = await site.ctx.db
    .selectFrom("assets")
    .select(["id", "pack_id"])
    .executeTakeFirstOrThrow();
  const pack = `/?packId=${asset.pack_id}`;
  const [policy] = await listPolicies(site.ctx);
  const paths = ["/", pack, `${pack}&asset=${asset.id}`, "/inbox", "/licenses", "/policies/new"];
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open("/", { viewport, expected: [NO_PREVIEW] });
    let count = 0;
    const policies = [`${pack}?asset=${asset.id}&policy=${policy?.id}`, `/policies/${policy?.id}`];
    for (const path of [...paths, ...policies, `/licenses/${license}`, "/settings", "/icons"]) {
      await page.goto(path, { waitUntil: "networkidle" });
      await page.getByRole("heading", { level: 1 }).first().waitFor({ state: "attached" });
      type Found = { readonly count: number; readonly onGround: readonly string[] };
      const found = await page.evaluate<Found>(RAISED_ON_GROUND);
      assert.deepEqual(found.onGround, [], `${path} at ${viewport.width} px.`);
      count += found.count;
    }
    assert.ok(count > 0, "Something is raised.");
    await page.close();
  }
});

test("AC-U174 the bars work with the keyboard alone", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plain("Wall"));
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open("/licenses", { viewport });
    await page.getByRole("heading", { level: 1, name: "Licenses" }).waitFor();
    await page.getByRole("link", { name: "Satchel" }).focus();
    for (const name of PAGES) {
      await page.keyboard.press("Tab");
      await untilFocused(tabs(page).getByRole("link", { name }), name);
    }
    await page.keyboard.press("Tab");
    await untilFocused(search(page), "the search");
    if (viewport === PHONE) {
      // It opened with the focus, and the button that closes it is right before the field.
      await page.keyboard.press("Shift+Tab");
      await untilFocused(closeSearch(page), "the button that closes the search");
      await page.keyboard.press("Enter");
      await untilFocused(tabs(page).getByRole("link", { name: "Licenses" }), "the open page");
      await search(page).focus();
      await page.keyboard.press("Escape");
      await untilFocused(tabs(page).getByRole("link", { name: "Licenses" }), "the open page");
    }
    await page.close();
  }
});

test("AC-U173 Icon Key has every glyph once with its meaning", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/settings");
  await page.getByRole("link", { name: "Icon Key" }).click();
  await page.waitForURL("**/icons");
  const lines = page.getByRole("main").getByRole("listitem");
  await lines.first().waitFor();
  const shown = await lines.allInnerTexts();
  const meanings = shown.map((text) => text.split("\n")[0]?.trim());
  assert.deepEqual(
    [...meanings].sort(),
    Object.values(GLYPHS)
      .map(({ meaning }) => meaning)
      .sort(),
  );
  assert.equal(await lines.locator("svg.glyph").count(), shown.length);
  for (const { label, question } of LICENSE_TERMS) {
    const line = shown.find((text) => text.startsWith(label) && text.includes(question));
    assert.ok(line !== undefined, `${label} has its question.`);
  }
  await page.getByRole("link", { name: "Settings" }).last().click();
  await page.waitForURL("**/settings");
});

test("AC-U164 a glyph is as large as its drawing or a multiple of it", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open("/settings", { viewport });
    await page.getByRole("heading", { name: "Tools" }).waitFor();
    const sides = await page.evaluate<readonly number[]>(
      `[...document.querySelectorAll("svg.glyph")].flatMap((one) => {
        const { width, height } = one.getBoundingClientRect();
        return [width, height];
      })`,
    );
    assert.ok(sides.length > 0);
    for (const side of sides) assert.ok([12, 24, 48].includes(side), `One is ${side} px large.`);
    await page.close();
  }
});

test("AC-U167 the font comes from Satchel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/settings");
  await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
  const loaded = await page.evaluate<readonly string[]>(
    `document.fonts.ready.then((fonts) =>
      [...fonts].filter(({ status }) => status === "loaded").map(({ family }) => family))`,
  );
  // Only the letters that the page has are asked for.
  assert.deepEqual(
    loaded.map((family) => family.replaceAll('"', "")),
    ["Recursive"],
  );
  const license = await page.request.get(`${site.address}/font-license.txt`);
  assert.match(await license.text(), /SIL Open Font License/i);
});

test("AC-U172 nothing moves by itself for somebody who asks for that", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/", { viewport: PHONE });
  const moves = (): Promise<string> =>
    page.evaluate(`getComputedStyle(document.querySelector(".search")).transitionDuration`);
  assert.notEqual(await moves(), "0s");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await moves(), "0s");
});
