import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import type { Context } from "../../src/context.ts";
import { createPolicy, deletePolicy, getPolicy, listPolicies } from "../../src/query/policies.ts";
import { openSite } from "../support/browser.ts";
import {
  attributesOf,
  boxOf,
  cellOf,
  cellsIn,
  drawn,
  focusedCell,
  openInfo,
  panelOf,
  plainAssets,
  scrollTo,
  seen,
  shelfOf,
  until,
  untilAlone,
  untilFocused,
  waitForPacks,
} from "../support/library-page.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
const DEFAULT = "Commercial Game";
/** How often a page asks for the activity. */
const POLL_MS = 5000;

const button = (place: Locator | Page, name: string | RegExp): Locator =>
  place.getByRole("button", { name, exact: true });
const switcherOf = (place: Locator | Page): Locator =>
  place.getByRole("combobox", { name: "Policy", exact: true });
/** The policy that is chosen, as a person reads it. */
const chosenIn = (place: Locator | Page): Promise<string | null> =>
  switcherOf(place).locator("option:checked").textContent();
/** What the policy says about a pack or an asset. A marked term has the same word as its tooltip. */
const resultIn = (place: Locator, result: "Allowed" | "Blocked"): Locator =>
  place.locator(".facts .state").getByText(result, { exact: true });
const blockedIn = (place: Locator): Locator => place.locator('[aria-label$=", Blocked"]');

/**
 * To be called before another list is asked for. What it gives waits until that one took the place
 * of the list on the page, because each look before that is one at the old list.
 */
async function noteList(page: Page): Promise<() => Promise<void>> {
  const old = await page.locator("[data-asset]").first().elementHandle();
  // The tests do not have the types of a page.
  const isThere = (cell: unknown) => (cell as { readonly isConnected: boolean }).isConnected;
  return () => until(async () => (await old?.evaluate(isThere)) === false, "the list");
}

async function policyNamed(ctx: Context, name: string): Promise<string> {
  const policy = (await listPolicies(ctx)).find((one) => one.name === name);
  return policy?.id ?? assert.fail(`There is no policy ${name}.`);
}

/** Two allowed assets and one blocked one in "Castle", and two blocked ones in "Forest". */
async function addPacks(ctx: Context): Promise<{ readonly castle: string }> {
  const castle = await addPack(
    ctx,
    "Castle",
    [...plainAssets(2), { name: "Gate", paths: ["gate.dat"], license: "proposed" }],
    { license: "confirmed" },
  );
  await addPack(ctx, "Forest", plainAssets(2, "Tree"), { license: "proposed" });
  return { castle };
}

test(
  "AC-U4, AC-U180 the switcher, the marks, the counts and the panel agree",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { castle } = await addPacks(site.ctx);
    const policyId = await policyNamed(site.ctx, DEFAULT);
    const page = await site.open("/", { viewport: DESKTOP });
    await waitForPacks(page, ["Castle", "Forest"]);
    assert.equal(await chosenIn(page), "No Policy");
    assert.deepEqual(await switcherOf(page).locator("option").allTextContents(), [
      "No Policy",
      "AI Training",
      DEFAULT,
      "Commercial, No Attribution",
      "Open-Source Repo",
    ]);
    const list = page.getByRole("list", { name: "Packs" });
    assert.equal(await blockedIn(list).count(), 0);
    assert.equal(await button(page, /^Allowed/).count(), 0);

    await switcherOf(page).selectOption(DEFAULT);
    const agree = async (): Promise<void> => {
      await shelfOf(page, "Castle").getByText("2 Allowed").waitFor();
      await shelfOf(page, "Forest").getByText("0 Allowed").waitFor();
      await button(page, "Allowed 2").waitFor();
      await button(page, "Blocked 3").waitFor();
      assert.equal(await chosenIn(page), DEFAULT);
      assert.equal(await cellsIn(list).count(), 5);
      const labels = await attributesOf(blockedIn(list), "aria-label");
      // None of the files is on the disk.
      assert.deepEqual(
        labels.map((label) => label?.replace(", Notice", "")),
        ["Gate, Blocked", "Tree 0, Blocked", "Tree 1, Blocked"],
      );
    };
    await agree();
    await page.reload();
    await agree();

    await cellOf(list, "Gate").click();
    const panel = panelOf(page);
    await resultIn(panel, "Blocked").waitFor();
    await panel.getByText("Not Confirmed", { exact: true }).waitFor();
    assert.equal(
      await panel.getByRole("link", { name: DEFAULT }).getAttribute("href"),
      `/policies/${policyId}`,
    );
    await cellOf(list, "Stone 0").click();
    await resultIn(panel, "Allowed").waitFor();

    // It narrows the list, and the counts of both stay.
    await button(page, "Blocked 3").click();
    await cellOf(list, "Stone 0").waitFor({ state: "detached" });
    assert.equal(await cellsIn(list).count(), 3);
    await shelfOf(page, "Castle").getByText("2 Allowed").waitFor();
    await button(page, "Allowed 2").waitFor();

    // It goes along to a pack and back.
    await page.getByRole("link", { name: "Castle", exact: true }).first().click();
    const line = await untilAlone(page, "Castle");
    await line.getByText("2 Allowed").waitFor();
    assert.equal(await chosenIn(page), DEFAULT);
    const assets = page.getByRole("list", { name: "Assets of Castle" });
    await cellOf(assets, "Gate").waitFor();
    assert.equal(await cellsIn(assets).count(), 1);
    await button(page, "Blocked 1").click();
    await cellOf(assets, "Stone 0").waitFor();
    assert.equal(await blockedIn(assets).count(), 1);
    await page.goBack();
    await cellOf(assets, "Stone 0").waitFor({ state: "detached" });
    // "Clear" leaves the policy.
    await button(page, "Clear Search and Filters").click();
    await agree();
    assert.deepEqual([...new URL(page.url()).searchParams.keys()], ["policy", "asset"]);
    await page.goBack();
    await untilAlone(page, "Castle");
    assert.equal(new URL(page.url()).searchParams.get("packId"), castle);
    assert.equal(await chosenIn(page), DEFAULT);
  },
);

test("AC-U180 the terms that block are marked in the list of terms", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { castle } = await addPacks(site.ctx);
  const policy = await policyNamed(site.ctx, "Commercial, No Attribution");
  const page = await site.open(`/?packId=${castle}&policy=${policy}`, { viewport: DESKTOP });
  const info = await openInfo(page);
  await resultIn(info, "Blocked").waitFor();
  const marked = (place: Locator): Locator =>
    place.locator("dl > div").filter({ has: page.getByRole("img", { name: "Blocked" }) });
  assert.match((await marked(info).textContent()) ?? "", /^Attribution Required/);
  const assets = page.getByRole("list", { name: "Assets of Castle" });
  // The tooltip says why, also where the license is not shown.
  assert.match(
    (await cellOf(assets, "Gate").getAttribute("title")) ?? "",
    /Blocked: Not Confirmed, Attribution Required/,
  );
  await cellOf(assets, "Stone 0").click();
  await resultIn(panelOf(page), "Blocked").waitFor();
  assert.match((await marked(panelOf(page)).textContent()) ?? "", /^Attribution Required/);
  // Without one, nobody judges.
  await switcherOf(page).selectOption("No Policy");
  await marked(panelOf(page)).waitFor({ state: "detached" });
  await openInfo(page);
  assert.equal(await resultIn(info, "Blocked").count(), 0);
  await info.locator("dl > div").first().waitFor();
  assert.equal(await marked(info).count(), 0);
  // It follows the switcher while it is open too.
  await switcherOf(page).selectOption({ value: policy });
  await marked(info).waitFor();
  await switcherOf(page).selectOption("No Policy");
  await marked(info).waitFor({ state: "detached" });
});

test("AC-U192 a policy that was deleted is left out of the address", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { castle } = await addPacks(site.ctx);
  const gone = await createPolicy(site.ctx, { name: "Gone", rules: {}, allowUnconfirmed: true });
  await deletePolicy(site.ctx, gone, (await getPolicy(site.ctx, gone)).revision);
  for (const path of ["/?", `/?packId=${castle}&`]) {
    const page = await site.open(`${path}kind=sprite&policy=${gone}&policyResult=blocked`, {
      viewport: DESKTOP,
      expected: [/404 \(Not Found\)/],
    });
    await cellOf(page, "Stone 0").waitFor();
    await until(async () => !new URL(page.url()).searchParams.has("policy"), "the address");
    assert.equal(new URL(page.url()).searchParams.get("kind"), "sprite");
    assert.equal(new URL(page.url()).searchParams.has("policyResult"), false);
    assert.equal(await chosenIn(page), "No Policy");
    assert.equal(await page.getByRole("alert").getByText("policy").count(), 0);
  }
});

test("AC-U192 only the picture of a blocked cell is dimmed", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site.ctx);
  const policy = await policyNamed(site.ctx, DEFAULT);
  const page = await site.open(`/?policy=${policy}`, { viewport: DESKTOP });
  await cellOf(page, "Gate").waitFor();
  // None of them has a picture, so each shows its kind and its name.
  const dimmed = await page.evaluate(`[...document.querySelectorAll(".blocked, .blocked *")]
    .filter((one) => getComputedStyle(one).opacity !== "1").length`);
  assert.equal(dimmed, 0);
});

test("AC-U192 another policy keeps the place in a long list", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(900), { license: "confirmed" });
  const page = await site.open(`/?packId=${packId}`, { viewport: DESKTOP });
  await cellOf(page, "Stone 0").waitFor();
  await scrollTo(page, 3000);
  const [first] = await seen(page, "whole");
  for (const name of [DEFAULT, "AI Training", "No Policy"]) {
    const untilReplaced = await noteList(page);
    await switcherOf(page).selectOption(name);
    await untilReplaced();
    const isMarked = name === "AI Training";
    await until(
      async () =>
        (await seen(page, "whole"))[0] === first &&
        (await blockedIn(page.locator("main")).count()) > 0 === isMarked,
      `the same place with ${name}`,
    );
  }
});

test("AC-U193 the numbers of the policies follow the library", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(2));
  const page = await site.open("/");
  await waitForPacks(page, ["Castle"]);
  await addPack(site.ctx, "Forest", plainAssets(3));
  await page.clock.fastForward(POLL_MS);
  await button(page, "Show Changes").waitFor();
  // The library has read the policies before the change, and this page shows them too.
  await page.getByRole("link", { name: "Licenses" }).click();
  const policies = page.getByRole("list", { name: "Policies" });
  await policies.getByText("0 of 5 Assets Allowed").first().waitFor();
  assert.equal(await button(page, "Show Changes").count(), 0);
  await addPack(site.ctx, "Harbor", plainAssets(1));
  await page.clock.fastForward(POLL_MS);
  await policies.getByText("0 of 6 Assets Allowed").first().waitFor();
});

test("AC-U4 a policy is chosen on a small window", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site.ctx);
  const page = await site.open("/", { viewport: PHONE });
  await button(page, "Filters").click();
  const sheet = page.getByRole("dialog", { name: "Filters" });
  await switcherOf(sheet).selectOption(DEFAULT);
  await button(sheet, "Allowed 2").click();
  await button(sheet, "Show 2 Assets").waitFor();
  await button(sheet, "Clear").click();
  await button(sheet, "Show 5 Assets").click();
  await button(page, "Filters, 1 Set").waitFor();
  await shelfOf(page, "Castle").getByText("2 Allowed").waitFor();
  await cellOf(page, "Gate").waitFor();
});

test("AC-U192 the focus stays on its cell when the policy is deleted", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  // The policy blocks the first one, so the list without it begins with another cell.
  const gate = { name: "Gate", paths: ["gate.dat"], license: "proposed" } as const;
  const castle = await addPack(ctx, "Castle", [gate, ...plainAssets(600)], {
    license: "confirmed",
  });
  for (const [path, name, result] of [
    ["/?", "Stone 1", ""],
    [`/?packId=${castle}&`, "Stone 1", ""],
    // Far down, where its cell is not drawn at first.
    [`/?packId=${castle}&`, "Stone 450", ""],
    ["/?", "Stone 1", "&policyResult=allowed"],
    [`/?packId=${castle}&`, "Stone 450", "&policyResult=allowed"],
  ] as const) {
    const gone = await createPolicy(ctx, { name: "Gone", rules: {}, allowUnconfirmed: false });
    const page = await site.open(`${path}policy=${gone}${result}`, {
      viewport: DESKTOP,
      expected: [/404 \(Not Found\)/],
    });
    const cell = cellOf(page, name);
    await cellOf(page, "Stone 0").waitFor();
    await until(async () => {
      if ((await cell.count()) > 0) return true;
      await page.evaluate(`document.querySelector("main").scrollTop += 300`);
      // The cells there come with the next frames.
      for (let frames = 0; frames < 3; frames += 1) await drawn(page);
      return false;
    }, name);
    await cell.focus();
    await drawn(page);
    // From the bars over the page, because the line that offers the change pushes all down.
    const place = async (): Promise<number> =>
      (await boxOf(cell)).y -
      (await page.evaluate<number>(
        `parseFloat(getComputedStyle(document.querySelector("main")).scrollPaddingTop)`,
      ));
    const [id, before] = [await focusedCell(page), await place()];
    assert.notEqual(id, null);
    const untilReplaced = await noteList(page);
    await deletePolicy(ctx, gone, (await getPolicy(ctx, gone)).revision);
    await page.clock.fastForward(POLL_MS);
    await until(async () => !new URL(page.url()).searchParams.has("policy"), "the address");
    await untilReplaced();
    await until(
      async () => (await focusedCell(page)) === id,
      `the focus on ${name} on ${path} ${result}`,
    );
    for (let frames = 0; frames < 3; frames += 1) await drawn(page);
    assert.equal(await focusedCell(page), id);
    const after = await place();
    assert.ok(
      Math.abs(after - before) <= 1,
      `${name} on ${path} ${result} from ${before} to ${after}`,
    );
    await page.close();
  }
});

test("AC-U192 a cell out of view does not get the focus back", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addPack(ctx, "Castle", plainAssets(600), { license: "confirmed" });
  const gone = await createPolicy(ctx, { name: "Gone", rules: {}, allowUnconfirmed: false });
  const page = await site.open(`/?packId=${castle}&policy=${gone}`, {
    viewport: DESKTOP,
    expected: [/404 \(Not Found\)/],
  });
  await cellOf(page, "Stone 0").focus();
  await scrollTo(page, 2000);
  const [first] = await seen(page, "whole");
  const untilReplaced = await noteList(page);
  await deletePolicy(ctx, gone, (await getPolicy(ctx, gone)).revision);
  await page.clock.fastForward(POLL_MS);
  await until(async () => !new URL(page.url()).searchParams.has("policy"), "the address");
  await untilReplaced();
  await until(async () => (await seen(page, "whole"))[0] === first, "the same place");
  await untilFocused(page.locator("main"), "the page");
  for (let frames = 0; frames < 3; frames += 1) await drawn(page);
  assert.equal(await focusedCell(page), null);
});
