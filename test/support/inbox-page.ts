import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Locator, Page } from "playwright-core";

import type { Site } from "./browser.ts";
import { deferred } from "./deferred.ts";

// What the browser tests of the notices share.

/** How often a page asks for the activity. */
export const POLL_MS = 5000;

export const heading = (page: Page, name: string, level = 2) =>
  page.getByRole("heading", { level, name, exact: true });
/** The notice with this title. Give it what else it says when there can be several of them. */
export const itemOf = (page: Page, title: string, text: string | RegExp = ""): Locator =>
  page
    .getByRole("listitem")
    .filter({ has: heading(page, title) })
    .filter({ hasText: text });
export const button = (within: Page | Locator, name: string | RegExp) =>
  within.getByRole("button", { name });
export const told = (page: Page, text: string | RegExp) =>
  page.getByRole("main").getByRole("status").getByText(text);
export const poll = (page: Page) => page.clock.fastForward(POLL_MS);

/** Lets a request wait until the test says how it ends. */
export async function hold(page: Page, url: string) {
  const arrived = deferred();
  const released = deferred();
  await page.route(url, async (route) => {
    arrived.resolve();
    await released.promise;
    await route.fallback();
  });
  return { arrived: arrived.promise, release: released.resolve };
}

/** Two clicks before the page can render anything. */
export const clickTwice = (target: Locator) =>
  target.evaluate((element: unknown) => {
    const clicked = element as { click: () => void };
    clicked.click();
    clicked.click();
  });

/** Counts what the page sends to change something. */
export function countChanges(page: Page): string[] {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") sent.push(new URL(request.url()).pathname);
  });
  return sent;
}

/** Puts a file into `downloads/` as a whole, so that no scan finds half of it. */
export async function drop(site: Site, name: string, content: string): Promise<void> {
  await writeFile(join(site.root, name), content);
  await rename(join(site.root, name), join(site.root, "library", "downloads", name));
}
