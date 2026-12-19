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

/** The panel of the open asset. */
export const panelOf = (page: Page): Locator => page.getByRole("complementary", { name: "Asset" });

/** The id of the asset whose cell has the focus. */
export const focusedCell = (page: Page): Promise<string | null> =>
  page.evaluate<string | null>("document.activeElement?.dataset.asset ?? null");

/** Assets that need no picture, so nothing is asked for that is not on the disk. */
export const plainAssets = (count: number, name = "Stone"): AssetSpec[] =>
  Array.from({ length: count }, (_, n) => ({ name: `${name} ${n}`, paths: [`${name}-${n}.dat`] }));

export async function boxOf(place: Locator) {
  return (await place.boundingBox()) ?? assert.fail("It is in the page.");
}

/** Asks again until it holds, for what no element tells. */
export async function until(holds: () => Promise<boolean>, what: string): Promise<void> {
  const end = performance.now() + 10_000;
  while (!(await holds())) {
    if (performance.now() > end) assert.fail(`Waited too long: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
