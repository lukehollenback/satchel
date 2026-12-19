import assert from "node:assert/strict";
import { join } from "node:path";

import type { Locator, Page } from "playwright-core";

import { getLicense } from "../../src/query/license-admin.ts";
import type { Site } from "./browser.ts";
import { addPack, licenseIdOf, propose } from "./licenses.ts";
import { sidecarJson, writeSidecar } from "./sidecars.ts";

// What the browser tests of the license pages share.

export const ADDRESS = "https://license.example/terms";
export const TERMS = "Example License\n\nYou may use it in any game.\nDo not sell the files.";
const LICENSE = {
  name: "Example License",
  url: ADDRESS,
  terms: {
    commercial_use: {
      value: "yes",
      note: "Section 1.",
      source_quote: "You may use it in any game.",
    },
    resale_as_asset: { value: "no" },
  },
};

export const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: true });
export const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });
export const section = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });
export const pack = (page: Page, name: string) => page.getByRole("checkbox", { name, exact: true });
export const answer = (page: Page, term: string, value: string) =>
  page.getByRole("radiogroup", { name: term, exact: true }).getByLabel(value, { exact: true });
export const news = (page: Page) => section(page, "What Changed");

/** Imports a pack whose sidecar names a license, as an index of a library does. */
export async function addLicensed(
  site: Site,
  name: string,
  files: Record<string, string>,
  license: Record<string, unknown> = LICENSE,
): Promise<void> {
  const inDownloads = async (path: string) => join(site.root, "library", "downloads", path);
  await writeSidecar({ inDownloads }, `${name}.zip`, sidecarJson({ name, license }));
  // Archives with the same content would be one pack.
  await site.add(`${name}.zip`, { "oak.dat": name, ...files });
}

/** One pack of each evidence, and a second one with the same license file. */
export async function addEvidence(site: Site): Promise<string> {
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  await addLicensed(site, "Forest", { "docs/LICENSE.txt": TERMS, "readme.txt": "Have fun." });
  await addLicensed(site, "Harbor", { "readme.txt": `The license is at ${ADDRESS}.` });
  await addLicensed(site, "Island", { "LICENSE.txt": "You may look at it." });
  const id = await licenseIdOf(site.ctx, "example-license");
  // Without a sidecar that names the address.
  await propose(site.ctx, await addPack(site.ctx, "Jungle"), id);
  return id;
}

export async function packIdOf({ ctx }: Site, name: string): Promise<string> {
  const row = await ctx.db
    .selectFrom("packs")
    .select("id")
    .where("name", "=", name)
    .executeTakeFirstOrThrow();
  return row.id;
}

/** Notes every request that changes something, by its path after the API. */
export function noteChanges(page: Page): string[] {
  const changes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "GET") return;
    changes.push(`${request.method()} ${new URL(request.url()).pathname.replace("/api/v1", "")}`);
  });
  return changes;
}

export async function assertChecked(
  locator: Locator,
  isChecked: boolean,
  what: string,
): Promise<void> {
  assert.equal(await locator.isChecked(), isChecked, what);
}

export async function statesOf(site: Site, licenseId: string): Promise<Record<string, string>> {
  const { uses } = await getLicense(site.ctx, licenseId);
  return Object.fromEntries(uses.map((use) => [use.name, use.state]));
}

/** Where a person clicks to press it. */
export async function placeOf(locator: Locator): Promise<readonly [number, number]> {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert.ok(box !== null, "It is on the page.");
  return [box.x + box.width / 2, box.y + box.height / 2];
}

/** Waits until everything that the page sent before has been noted. */
export async function settle(page: Page): Promise<void> {
  await page.evaluate("fetch('/api/v1/activity').then((answer) => answer.text())");
}

/** Waits until a person can press it, without pressing it. */
export async function waitUntilActive(locator: Locator): Promise<void> {
  await locator.click({ trial: true });
}
