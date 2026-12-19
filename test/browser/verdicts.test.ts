import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import type { AssetDetailsView, FacetsView, PackAssets, Shelves } from "../../src/api/contract.ts";
import type { Context } from "../../src/context.ts";
import { ensureLicense } from "../../src/query/licenses.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { createPolicy, editPolicy, getPolicy, listPolicies } from "../../src/query/policies.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { assetNamed, editAssetShown } from "../support/edits.ts";
import {
  cellOf,
  cellsIn,
  drawn,
  packPanelOf,
  panelOf,
  plainAssets,
  shelfOf,
  until,
} from "../support/library-page.ts";
import { answer, button, heading, startEditing, waitForAnswer } from "../support/license-page.ts";
import { editShown, licenseIdOf } from "../support/licenses.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const FIRST = "Commercial Game";
const OTHER = "Commercial, No Attribution";
const THIRD = "AI Training";
const POLL_MS = 5000;
const FAILURE = "Satchel could not do it.";

const switcherOf = (page: Page): Locator =>
  page.getByRole("combobox", { name: "Policy", exact: true });

async function policyNamed(ctx: Context, name: string): Promise<string> {
  const policy = (await listPolicies(ctx)).find((one) => one.name === name);
  return policy?.id ?? assert.fail(`There is no policy ${name}.`);
}

/** Whether something is asked of the API about this policy. */
const isAbout = (policyId: string) => (url: URL) =>
  url.pathname.startsWith("/api/") && url.searchParams.get("policy") === policyId;

/** All that the page says about what a policy allows or blocks, also in labels and tooltips. */
const verdictsOn = (page: Page) =>
  page.evaluate<readonly string[]>(`(() => {
    const about = /\\b(Allowed|Blocked)\\b/;
    const said = [];
    for (const one of document.querySelectorAll("main, main *")) {
      // Without a number, this is only what can be chosen, or what is.
      const choice = one.closest(".choice, .set-chips");
      if (choice !== null && !/\\d/.test(choice.textContent)) continue;
      const texts = [...one.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE);
      const own = [
        texts.map((node) => node.data).join(""),
        one.getAttribute("aria-label"),
        one.getAttribute("title"),
      ];
      said.push(...own.filter((text) => text !== null && about.test(text)));
      if (one.matches(".blocked")) said.push("A dimmed cell");
    }
    return said;
  })()`);

/** Two assets with the license of their pack, and one with another state of it. */
async function addCastle(ctx: Context): Promise<{ readonly packId: string; readonly id: string }> {
  const packId = await addPack(
    ctx,
    "Castle",
    [...plainAssets(2), { name: "Gate", paths: ["gate.dat"], license: "proposed" }],
    { license: "confirmed" },
  );
  // Only an imported pack can get a license.
  await refreshPackStatus(ctx, packId);
  return { packId, id: await assetNamed(ctx, "Stone 0") };
}

interface Place {
  readonly name: string;
  readonly path: (ids: { readonly packId: string; readonly id: string }) => string;
  /** Where the results of the policies are told. */
  readonly parts: (page: Page) => readonly Locator[];
  /** Whether the part says itself that it is read or could not be. Otherwise the list does. */
  readonly tellsItself: boolean;
  /** What is there with the first policy and with the other one. */
  readonly results: readonly [string, string];
  /** What the API is asked for. */
  readonly asks: readonly RegExp[];
}

const PLACES: readonly Place[] = [
  {
    name: "the library",
    path: () => "/",
    parts: (page) => [shelfOf(page, "Castle")],
    tellsItself: false,
    results: ["2 Allowed", "0 Allowed"],
    asks: [/\/shelves$/, /\/facets$/],
  },
  {
    name: "a pack",
    path: ({ packId }) => `/?packId=${packId}`,
    parts: (page) => [page.locator(".shelf-line")],
    tellsItself: false,
    results: ["2 Allowed", "0 Allowed"],
    asks: [/\/facets$/, /\/assets$/],
  },
  {
    name: "the info of a pack",
    path: ({ packId }) => `/?packId=${packId}&info=pack:${packId}`,
    parts: (page) => [packPanelOf(page)],
    tellsItself: true,
    results: ["Allowed", "Blocked"],
    asks: [/\/packs\/[^/]+$/, /\/facets$/, /\/assets$/],
  },
  {
    name: "an asset",
    path: ({ packId, id }) => `/?packId=${packId}&asset=${id}`,
    parts: (page) => [panelOf(page)],
    tellsItself: true,
    results: ["Allowed", "Blocked"],
    asks: [/\/facets$/, /\/assets$/, /\/assets\/[^/]+$/],
  },
];

/** Waits until each of these parts has this result. The mark of a term has no text. */
async function untilTold(parts: readonly Locator[], result: string): Promise<void> {
  for (const part of parts) {
    await part.locator(".allowed, .facts .state").getByText(result, { exact: true }).waitFor();
  }
}

/** No result is on the page, and none comes a moment later either. */
async function assertSilent(page: Page, when: string): Promise<void> {
  await until(async () => (await verdictsOn(page)).length === 0, `no result ${when}`);
  for (let frames = 0; frames < 3; frames += 1) await drawn(page);
  assert.deepEqual(await verdictsOn(page), [], when);
}

/** Lets everything fail that is asked about this policy. */
const failAbout = (page: Page, policyId: string) =>
  page.route(isAbout(policyId), (route) =>
    route.fulfill({ status: 500, json: { error: { code: "internal", message: FAILURE } } }),
  );

for (const { name, path, parts, tellsItself, results, asks } of PLACES) {
  test(`AC-U211 only the chosen policy is heard for ${name}`, TEST_TIMEOUT, async (t) => {
    const site = await openSite(t);
    const ids = await addCastle(site.ctx);
    const other = await policyNamed(site.ctx, OTHER);
    const page = await site.open(path(ids), {
      viewport: DESKTOP,
      expected: [/500 \(Internal Server Error\)/],
    });
    const all = parts(page);
    const told = (result: string): Promise<void> => untilTold(all, result);
    // Once for all shelves or cells, in the line above them.
    const reading = [page.locator(".bar"), ...(tellsItself ? all : [])];
    await switcherOf(page).selectOption(FIRST);
    await told(results[0]);
    await cellOf(page, "Gate").waitFor();

    const held = deferred();
    const asked: string[] = [];
    await page.route(isAbout(other), async (route) => {
      asked.push(new URL(route.request().url()).pathname);
      await held.promise;
      await route.continue();
    });
    await switcherOf(page).selectOption(OTHER);
    await until(
      async () => asks.every((ask) => asked.some((one) => ask.test(one))),
      "all that has a result to be asked for",
    );
    await assertSilent(page, "while it is read");
    for (const part of reading) await part.getByText("Loading…", { exact: true }).waitFor();
    assert.equal(await page.getByText("Loading…").count(), reading.length);
    // What no policy changes is still there.
    assert.equal(await cellsIn(page.locator("main")).count(), 3);
    held.resolve();
    await told(results[1]);
    await button(page, "Blocked 3").waitFor();
    await until(
      async () => (await page.locator("main").getByText("Loading…").count()) === 0,
      "nothing to be read any more",
    );

    const third = await policyNamed(site.ctx, THIRD);
    await failAbout(page, third);
    await switcherOf(page).selectOption(THIRD);
    const failures = page.getByRole("alert").filter({ hasText: FAILURE });
    // The counts have words of their own, and the list and each part say why.
    await until(
      async () => (await failures.count()) === 1 + (tellsItself ? all.length : 0),
      "the failures to be told",
    );
    await page.getByText("The number of matches could not be read.").waitFor();
    for (const part of all) {
      if (tellsItself) await part.getByRole("alert").getByText(FAILURE).waitFor();
    }
    await assertSilent(page, "after a failure");
    assert.equal(await page.locator("main").getByText("Loading…").count(), 0);
    assert.equal(await cellsIn(page.locator("main")).count(), 3);

    await page.unrouteAll();
    // Back to one that can be read.
    await switcherOf(page).selectOption(FIRST);
    await told(results[0]);
    await until(async () => (await failures.count()) === 0, "no failure any more");
  });
}

for (const { name, path, parts, results } of PLACES) {
  test(
    `AC-U211 an old result does not stay beside a failure for ${name}`,
    TEST_TIMEOUT,
    async (t) => {
      const site = await openSite(t);
      const { ctx } = site;
      const ids = await addCastle(ctx);
      const policyId = await policyNamed(ctx, FIRST);
      for (const result of ["", "allowed"]) {
        const address = new URL(path(ids), site.address);
        address.searchParams.set("policy", policyId);
        if (result !== "") address.searchParams.set("policyResult", result);
        const page = await site.open(address.href.slice(address.origin.length), {
          viewport: DESKTOP,
          expected: [/500 \(Internal Server Error\)/],
        });
        await untilTold(parts(page), results[0]);
        const policy = await getPolicy(ctx, policyId);
        const rules = { ...policy.rules, attribution_required: ["no"] } as const;
        const save = { id: policyId, name: FIRST, allowUnconfirmed: policy.allowUnconfirmed };
        await editPolicy(ctx, { ...save, rules, revision: policy.revision });
        await failAbout(page, policyId);
        await page.clock.fastForward(POLL_MS);
        await button(page, "Show Changes").click();
        await page.getByRole("alert").getByText(FAILURE).first().waitFor();
        await page.getByText("The number of matches could not be read.").waitFor();
        await assertSilent(page, `after a failure with "${result}"`);
        // A list that has only what it allowed says the same without a word.
        assert.equal(await cellsIn(page.locator("main")).count(), result === "" ? 3 : 0);

        await page.unrouteAll();
        await page.reload();
        if (result === "") await untilTold(parts(page), results[1]);
        await page.close();
        const { revision } = await getPolicy(ctx, policyId);
        await editPolicy(ctx, { ...save, rules: policy.rules, revision });
      }
    },
  );
}

test("AC-U211 what another policy blocks is not shown as its own", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addCastle(site.ctx);
  const open = await createPolicy(site.ctx, { name: "Open", rules: {}, allowUnconfirmed: true });
  const first = await policyNamed(site.ctx, FIRST);
  const page = await site.open(`/?policy=${first}&policyResult=blocked`, { viewport: DESKTOP });
  await cellOf(page, "Gate").waitFor();
  const held = deferred();
  await page.route(isAbout(open), async (route) => {
    await held.promise;
    await route.continue();
  });
  await switcherOf(page).selectOption("Open");
  await cellOf(page, "Gate").waitFor({ state: "detached" });
  await page.locator("main").getByText("Loading…").first().waitFor();
  assert.deepEqual(await verdictsOn(page), []);
  held.resolve();
  // It blocks nothing.
  await button(page, "Allowed 3").waitFor();
  assert.equal(await cellsIn(page.locator("main")).count(), 0);
});

interface Judgement {
  /** What was blocked, by the names of the assets. */
  readonly cells: readonly string[];
  readonly counts: readonly string[];
  /** Of the shelf, or of the pack on its page. */
  readonly whole: string;
  readonly asset: string;
  readonly terms: readonly string[];
}

const NUMBERS = { allowed: "Allowed", blocked: "Blocked" } as const;
const resultOf = (blockedBy: readonly string[]): string =>
  blockedBy.length > 0 ? "Blocked" : "Allowed";

/** What the API says with this policy, in the words of the page. */
async function askApi(site: Site, where: "library" | "pack", ids: Ids): Promise<Judgement> {
  const { packId, id, policyId } = ids;
  const read = async <T>(path: string): Promise<T> => {
    const mark = path.includes("?") ? "&" : "?";
    const response = await fetch(`${site.address}/api/v1${path}${mark}policy=${policyId}`);
    assert.equal(response.status, 200, path);
    return (await response.json()) as T;
  };
  const isLibrary = where === "library";
  const ofPack = isLibrary ? "" : `?packId=${packId}`;
  const [shelves, list, facets, asset] = await Promise.all([
    read<Shelves>("/shelves"),
    read<PackAssets>(`/packs/${packId}/assets`),
    read<FacetsView>(`/facets${ofPack}`),
    read<AssetDetailsView>(`/assets/${id}`),
  ]);
  const shelf = shelves.items[0] ?? assert.fail("There is no shelf.");
  const cards = isLibrary ? shelf.assets : list.items;
  const blockedBy: readonly string[] = asset.policy?.blockedBy ?? assert.fail("Nobody judges.");
  return {
    cells: cards
      .filter((card) => (card.blockedBy ?? []).length > 0)
      .map((card) => card.name)
      .sort(),
    counts: [
      `${NUMBERS.allowed} ${facets.policy?.allowed}`,
      `${NUMBERS.blocked} ${facets.policy?.blocked}`,
    ],
    whole: `${isLibrary ? shelf.allowed : facets.policy?.allowed} Allowed`,
    asset: resultOf(blockedBy),
    terms: (asset.license?.terms ?? [])
      .filter(({ key }) => blockedBy.includes(key))
      .map(({ label }) => label),
  };
}

/** What the page says, while the panel of the asset is open. */
const readPage = (page: Page) =>
  page.evaluate<Judgement>(`(() => {
    const text = (one) => one?.textContent.trim() ?? "";
    const all = (selector) => [...document.querySelectorAll(selector)];
    const panel = [...document.querySelectorAll("main ~ *, main *")]
      .find((one) => one.getAttribute("aria-label") === "Asset");
    return {
      cells: all("main [data-asset]")
        .map((cell) => cell.getAttribute("aria-label"))
        .filter((label) => label.endsWith(", Blocked"))
        .map((label) => label.split(",")[0])
        .sort(),
      counts: all(".choice").map(text).filter((label) => /^(Allowed|Blocked) \\d/.test(label)),
      whole: text(document.querySelector(".shelf-line .allowed")),
      asset: text(panel?.querySelector(".license-card .facts .state")),
      terms: [...(panel?.querySelectorAll(".all-terms dt:has(.no)") ?? [])]
        // Without the name of the mark.
        .map((term) => [...term.childNodes].find((node) => node.nodeType === Node.TEXT_NODE).data),
    };
  })()`);

interface Ids {
  readonly packId: string;
  readonly id: string;
  readonly policyId: string;
}

/** Waits until the library or the pack says the same as the API, and gives what that is. */
async function agree(
  site: Site,
  page: Page,
  where: "library" | "pack",
  ids: Ids,
): Promise<Judgement> {
  const expected = await askApi(site, where, ids);
  let found: Judgement | null = null;
  await until(async () => {
    found = await readPage(page);
    return JSON.stringify(found) === JSON.stringify(expected);
  }, `the ${where} to agree`).catch(() => assert.deepEqual(found, expected));
  return expected;
}

const pathOf = (where: "library" | "pack", { packId, id, policyId }: Ids): string =>
  `/?${where === "library" ? "" : `packId=${packId}&`}policy=${policyId}&asset=${id}`;

test("AC-U211 the pages agree with the API after edits on them", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addCastle(site.ctx);
  await ensureLicense(site.ctx, { name: "Zero License" });
  const ids = { ...castle, policyId: await policyNamed(site.ctx, FIRST) };
  for (const where of ["library", "pack"] as const) {
    const page = await site.open(pathOf(where, ids), { viewport: DESKTOP });
    const before = await agree(site, page, where, ids);

    // An answer of the license, on its own page and back.
    const value = where === "library" ? "No" : "Yes";
    await panelOf(page).locator('.license-card [data-info^="license:"]').click();
    await page.getByRole("link", { name: "Open License" }).click();
    await heading(page, "MIT License").waitFor();
    await startEditing(page);
    await answer(page, "Commercial Use", value).check();
    await button(page, "Save").click();
    await waitForAnswer(page, "Commercial Use", value);
    await page.goBack();
    await page.getByRole("link", { name: "Open License" }).waitFor();
    await page.goBack();
    const changed = await agree(site, page, where, ids);
    assert.notDeepEqual(changed, before);

    // The license of the asset alone, in its panel.
    const panel = panelOf(page);
    const form = panel.getByRole("form", { name: "Edit Asset" });
    const license = form.getByLabel("License", { exact: true });
    await panel.getByRole("button", { name: "Edit", exact: true }).click();
    await form.getByRole("option", { name: "Zero License" }).waitFor({ state: "attached" });
    await license.selectOption({ label: "Zero License" });
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await form.waitFor({ state: "detached" });
    const own = await agree(site, page, where, ids);
    assert.notDeepEqual(own, changed);
    await page.close();
    // The next page begins with the license of the pack again.
    await editAssetShown(site.ctx, ids.id, { licenseId: null });
  }
});

test("AC-U211 the pages agree with the API after edits elsewhere", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addCastle(ctx);
  const zero = (await ensureLicense(ctx, { name: "Zero License" })).licenseId;
  // The first edit of a license that Satchel brings gives the pack one of its own.
  let license = await licenseIdOf(ctx, "mit");
  const allowSales = async (value: "yes" | "no"): Promise<void> => {
    license = await editShown(ctx, license, { commercial_use: { value } });
  };
  const ids = { ...castle, policyId: await policyNamed(ctx, FIRST) };
  const pages = {
    library: await site.open(pathOf("library", ids), { viewport: DESKTOP }),
    pack: await site.open(pathOf("pack", ids), { viewport: DESKTOP }),
  };
  const agreeAll = async () => [
    await agree(site, pages.library, "library", ids),
    await agree(site, pages.pack, "pack", ids),
  ];
  let last = await agreeAll();
  for (const edit of [
    () => allowSales("no"),
    () => editAssetShown(ctx, ids.id, { licenseId: zero }),
    () => editAssetShown(ctx, ids.id, { licenseId: null }),
    () => allowSales("yes"),
  ]) {
    await edit();
    for (const page of Object.values(pages)) {
      await page.clock.fastForward(POLL_MS);
      await button(page, "Show Changes").click();
    }
    const now = await agreeAll();
    assert.notDeepEqual(now, last);
    last = now;
  }
});
