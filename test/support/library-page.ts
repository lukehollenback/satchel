import assert from "node:assert/strict";

import type { Locator, Page } from "playwright-core";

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
