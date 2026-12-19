import assert from "node:assert/strict";

import type { Locator, Page } from "playwright-core";

import type { AssetSpec } from "./searchable-packs.ts";

/** What a browser says about an asset without a preview, for tests whose files are made up. */
export const NO_PREVIEW = /404 \(Not Found\).*\/preview/;

/** The names of the packs on the library page that are in the page, from the top. */
export function packNames(page: Page): Locator {
  return page.getByRole("list", { name: "Packs" }).getByRole("heading", { level: 2 });
}

/** Waits until the library shows exactly these packs, in this order. */
export async function waitForPacks(page: Page, names: readonly string[]): Promise<void> {
  const shown = packNames(page);
  if (names.length > 0) await shown.nth(names.length - 1).waitFor();
  await shown.nth(names.length).waitFor({ state: "detached" });
  for (const name of names) await shown.getByText(name, { exact: true }).waitFor();
  assert.deepEqual(await shown.allTextContents(), names);
}

/** The shelf of a pack. */
export function shelfOf(page: Page, name: string): Locator {
  return page
    .locator("[data-shelf]")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
}

export const cellsIn = (place: Locator): Locator => place.locator("[data-asset]");

/** The cell of an asset, also with a notice (AC-U166) or blocked by a policy (AC-U180). */
export const cellOf = (place: Locator | Page, name: string): Locator => {
  const labels = [name, `${name}, Notice`, `${name}, Blocked`, `${name}, Notice, Blocked`];
  return place.locator(
    `[data-asset]:is(${labels.map((label) => `[aria-label="${label}"]`).join(", ")})`,
  );
};

/**
 * Ends the session when the page next asks for `url`, so that this request is what finds out. After
 * a session that just ends, the look for news every 5 seconds can be first, and the login is then
 * over what the test wants to click.
 */
export async function endSessionAt(page: Page, url: string | RegExp): Promise<void> {
  const ended = { error: { code: "login_required", message: "Log in to use Satchel." } };
  await page.route(
    url,
    async (route) => {
      await page.context().clearCookies();
      await route.fulfill({ status: 401, json: ended });
    },
    { times: 1 },
  );
}

/** The panel beside the library, or the sheet over it on a small window. */
export const panelNamed = (page: Page, name: string): Locator =>
  page
    .getByRole("complementary", { name, exact: true })
    .or(page.getByRole("dialog", { name, exact: true }));

/** The panel of the open asset. */
export const panelOf = (page: Page): Locator => panelNamed(page, "Asset");

export const packPanelOf = (page: Page): Locator => panelNamed(page, "Pack");

/** What opens and closes the panel of something in the library, such as "pack:<id>". */
export const openerOf = (page: Page, info: string): Locator =>
  page.getByRole("main").locator(`[data-info="${info}"]`).first();

/** "Info" on the line of a pack in the library, or of the first one. */
export const infoOf = (page: Page, name?: string): Locator =>
  page
    .locator(".shelf-line")
    .getByRole("button", { name: name === undefined ? /^Info About / : `Info About ${name}` })
    .first();

/** The library with one pack alone, and its info beside it. */
export const pathOfInfo = (packId: string): string => `/?packId=${packId}&info=pack:${packId}`;

/** Waits until the library shows one pack alone, and gives the line of it. */
export async function untilAlone(page: Page, name: string): Promise<Locator> {
  await page.getByRole("list", { name: "Packs" }).waitFor({ state: "detached" });
  const line = page.locator(".shelf-line");
  await line.getByRole("heading", { level: 2, name, exact: true }).waitFor();
  return line;
}

/** Whether an address is that of the library with one pack alone, and with this in its panel. */
export const isAlone =
  (packId?: string, panel?: string) =>
  ({ pathname, searchParams: params }: URL): boolean => {
    const packs = params.getAll("packId");
    const isPack = packs.length === 1 && (packId === undefined || packs[0] === packId);
    const asked = params.has("asset") ? `asset:${params.get("asset")}` : params.get("info");
    const info = panel ?? (asked === null ? null : `pack:${packs[0]}`);
    return pathname === "/" && isPack && asked === info;
  };

/** Opens the info of a pack that is in the library, with what is known about it. */
export async function openInfo(page: Page, name?: string): Promise<Locator> {
  await infoOf(page, name).click();
  const panel = packPanelOf(page);
  await panel.getByRole("heading", { level: 1 }).waitFor();
  return panel;
}

/** The id of the asset whose cell has the focus. */
export const focusedCell = (page: Page): Promise<string | null> =>
  page.evaluate<string | null>("document.activeElement?.dataset.asset ?? null");

/** Whether the keyboard is at this element itself. */
export const hasFocus = async (place: Locator): Promise<boolean> =>
  (await place.and(place.page().locator(":focus")).count()) === 1;

/** Goes on with the Tab key alone, as a person without a mouse does. */
export async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let n = 0; n < 60; n += 1) {
    if ((await target.and(page.locator(":focus")).count()) === 1) return;
    await page.keyboard.press("Tab");
  }
  assert.fail(`The keyboard does not reach ${target}.`);
}

/** Waits until something has the focus, without giving it. */
export const untilFocused = (place: Locator, what: string): Promise<void> =>
  until(() => hasFocus(place), `the focus on ${what}`);

/** Assets that need no picture, so nothing is asked for that is not on the disk. */
export const plainAssets = (count: number, name = "Stone"): AssetSpec[] =>
  Array.from({ length: count }, (_, n) => ({ name: `${name} ${n}`, paths: [`${name}-${n}.dat`] }));

/** The assets that a person can see a part of, or all of, in the order of the page. */
export const seen = (page: Page, how: "part" | "whole" = "part") =>
  page.evaluate<readonly string[]>(`(() => {
    const view = document.querySelector("main").getBoundingClientRect();
    // It stays over the first cells. Before the pack is there, it is not either.
    const bar = document.querySelector(".bar")?.getBoundingClientRect().bottom ?? Infinity;
    return [...document.querySelectorAll("[data-asset]")]
      .filter((cell) => {
        const { top, bottom } = cell.getBoundingClientRect();
        return ${how === "part" ? "bottom > bar && top < view.bottom" : "top >= bar && bottom <= view.bottom"};
      })
      .map((cell) => cell.dataset.asset);
  })()`);

/**
 * Waits until the browser has drawn what was done last, and has told the page of a scroll. The clock
 * of the tests replaces `requestAnimationFrame` by a timer, and this is called in a real frame.
 */
export const drawn = (page: Page) =>
  page.evaluate(`new Promise((done) => new ResizeObserver((_, observer) => {
    observer.disconnect();
    done();
  }).observe(document.body))`);

/** An attribute of each of these elements that is in the page now. */
export async function attributesOf(
  places: Locator,
  name: string,
): Promise<readonly (string | null)[]> {
  // In one step, because an element can leave the page between two.
  // The tests do not have the types of a page.
  type Named = { getAttribute(name: string): string | null };
  return places.evaluateAll(
    (all, name) => (all as unknown as Named[]).map((one) => one.getAttribute(name)),
    name,
  );
}

export async function boxOf(place: Locator) {
  return (await place.boundingBox()) ?? assert.fail("It is in the page.");
}

/**
 * How far below the top of the window the cell of an asset is. Without one, that is the first that
 * can be seen whole.
 */
export async function placeOf(page: Page, assetId?: string) {
  const id = assetId ?? (await seen(page, "whole"))[0] ?? assert.fail("There are cells in view.");
  return { id, y: (await boxOf(page.locator(`[data-asset="${id}"]`))).y };
}

/** Asks again until it holds, for what no element tells. */
export async function until(holds: () => Promise<boolean>, what: string): Promise<void> {
  const end = performance.now() + 10_000;
  while (!(await holds())) {
    if (performance.now() > end) assert.fail(`Waited too long: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Moves the clock of the page on, a step at a time, until something is there. */
export async function passUntil(page: Page, stepMs: number, found: Locator): Promise<number> {
  for (let passed = 0; ; passed += stepMs) {
    if ((await found.count()) > 0) return passed;
    await page.clock.fastForward(stepMs);
    await new Promise((done) => setTimeout(done, 50));
  }
}

/** Ends the session as a person does, from any page. */
export async function logOut(page: Page): Promise<void> {
  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Log Out" }).click();
}

/** Scrolls by a script, and waits until the page has heard of it and shows the cells there. */
export async function scrollTo(page: Page, top: number): Promise<void> {
  await until(async () => {
    await page.evaluate(`document.querySelector("main").scrollTop = ${top}`);
    await drawn(page);
    await drawn(page);
    return page.evaluate<boolean>(`document.querySelector("main").scrollTop === ${top}`);
  }, `the scroll to ${top}`);
  await until(async () => (await seen(page)).length > 5, "the cells there");
}
