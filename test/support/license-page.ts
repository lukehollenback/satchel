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
/** The text of a license that a person pastes, or reads from a file. */
export const textField = (page: Page) => page.getByLabel("License Text");
/** Where a copy that is added came from. The license has a "Source" of its own while it is edited. */
export const sourceField = (page: Page) =>
  section(page, "Copy").getByLabel("Source", { exact: true });
export const news = (page: Page) => section(page, "What Changed");
/** Only that of the news, because a notice can have one too. */
export const dismissNews = (page: Page) => news(page).getByRole("button", { name: "Dismiss" });
/** What the news says about one thing. */
export const newsOf = (page: Page, label: string) =>
  news(page)
    .locator(".kv")
    .filter({ has: page.getByRole("term").getByText(label, { exact: true }) })
    .getByRole("definition");

/** Every line of the news, as "Changes: Yes \u2192 No". */
export async function newsLines(page: Page): Promise<readonly string[]> {
  const rows = await news(page).locator(".kv").all();
  return Promise.all(
    rows.map(async (row) =>
      [await row.getByRole("term").innerText(), await row.getByRole("definition").innerText()].join(
        ": ",
      ),
    ),
  );
}

/** What was said about the last thing that the person did. */
export const said = (page: Page, text: string) =>
  page.getByRole("status").getByText(text, { exact: true });

/** The page of a license is only read until then (AC-U176). */
export async function startEditing(page: Page): Promise<void> {
  await button(page, "Edit").click();
  await button(page, "Save").waitFor();
}

/** The line of a term while it is only read. */
export const term = (page: Page, name: string) =>
  section(page, "Terms")
    .getByRole("listitem")
    .filter({ has: page.getByText(name, { exact: true }) });
export const waitForAnswer = (page: Page, name: string, value: string) =>
  term(page, name).getByText(value, { exact: true }).waitFor();

/** The line of a license in the list, which is one link. */
export const licenseRow = (page: Page, name: string) =>
  page
    .getByRole("list", { name: "Licenses" })
    .getByRole("link")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });

/** Goes from the page of a license to the list. */
export async function goToList(page: Page): Promise<void> {
  await page.getByRole("main").getByRole("link", { name: "Licenses" }).click();
  await heading(page, "Licenses").waitFor();
}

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

/**
 * The first term whose line a person can see whole below the bars, or that with this id, and where
 * its name is. Also on the page of a policy.
 */
export const termAt = (page: Page, id?: string) =>
  page.evaluate<{ readonly id: string; readonly y: number }>(`(() => {
    const main = document.querySelector("main");
    const covered = main.getBoundingClientRect().top +
      parseFloat(getComputedStyle(main).scrollPaddingTop);
    const terms = [...document.querySelectorAll(".term-name > [id^=term-]")];
    const found = terms.find((one) => ${JSON.stringify(id ?? null)} === null
      ? one.closest("li").getBoundingClientRect().top >= covered
      : one.id === ${JSON.stringify(id ?? null)});
    return { id: found.id, y: found.getBoundingClientRect().top };
  })()`);
