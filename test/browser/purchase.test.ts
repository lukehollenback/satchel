import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import type { Context } from "../../src/context.ts";
import { savePackEntitlement } from "../../src/query/entitlements.ts";
import { assignLicense } from "../../src/query/license-admin.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { openSite } from "../support/browser.ts";
import {
  drawn,
  NO_PREVIEW,
  scrollTo,
  seen,
  tabTo,
  until,
  untilFocused,
} from "../support/library-page.ts";
import { addPack, licenseIdOf, PAGES_ALLOWED, propose } from "../support/licenses.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };

const button = (place: Locator, name: string): Locator =>
  place.getByRole("button", { name, exact: true });
const partOf = (page: Page): Locator => page.locator(".purchase-part");
const formOf = (page: Page): Locator => page.getByRole("form", { name: "Purchase" });
const field = (page: Page, name: string): Locator => formOf(page).getByLabel(name, { exact: true });

const entitlementOf = async (ctx: Context, packId: string) =>
  (await getPack(ctx, packId)).entitlement;

async function bought(ctx: Context, packId: string, store: string): Promise<void> {
  const revision = (await entitlementOf(ctx, packId))?.revision ?? null;
  await savePackEntitlement(ctx, { packId, revision, entitlement: { store } });
}

test(
  "AC-U182 a purchase is added, changed and removed with the keyboard",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const packId = await addPack(ctx, "Castle");
    await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
    const page = await site.open(`/packs/${packId}`, {
      viewport: DESKTOP,
      expected: [NO_PREVIEW],
    });
    const part = partOf(page);
    await page.getByText("About This Pack").waitFor();
    await tabTo(page, page.locator("summary"));
    await page.keyboard.press("Enter");
    await tabTo(page, button(part, "Add Purchase"));
    await page.keyboard.press("Enter");
    await untilFocused(field(page, "Seller"), "the first field");
    await page.keyboard.type("Example Shop");
    await tabTo(page, field(page, "Seats"));
    await page.keyboard.type("3");
    assert.equal(await button(part, "Remove Purchase").count(), 0);
    await page.keyboard.press("Enter");
    await formOf(page).waitFor({ state: "detached" });
    await untilFocused(button(part, "Edit"), "Edit");
    await part.getByRole("definition").getByText("Example Shop").waitFor();
    // It is for the license of the pack, so there is nothing to say about that.
    assert.equal(await part.getByText("License", { exact: true }).count(), 0);
    const added = await entitlementOf(ctx, packId);
    assert.deepEqual([added?.store, added?.seats, added?.notes], ["Example Shop", 3, null]);

    await page.keyboard.press("Enter");
    await untilFocused(field(page, "Seller"), "the first field");
    await tabTo(page, button(part, "Remove Purchase"));
    await page.keyboard.press("Enter");
    await untilFocused(button(part, "Remove Purchase of Castle"), "the second question");
    assert.notEqual(await entitlementOf(ctx, packId), null);
    await page.keyboard.press("Enter");
    await formOf(page).waitFor({ state: "detached" });
    await untilFocused(button(part, "Add Purchase"), "Add Purchase");
    assert.equal(await entitlementOf(ctx, packId), null);
    assert.equal(await part.getByRole("definition").count(), 0);
  },
);

test("AC-L37, AC-U182 a purchase moves only when the person says so", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const packId = await addPack(ctx, "Castle");
  const [mit, cc0] = [await licenseIdOf(ctx, "mit"), await licenseIdOf(ctx, "cc0-1.0")];
  await propose(ctx, packId, mit);
  await bought(ctx, packId, "Example Shop");
  await assignLicense(ctx, [packId], cc0, PAGES_ALLOWED, mit);
  const page = await site.open(`/packs/${packId}`, {
    viewport: DESKTOP,
    expected: [NO_PREVIEW],
  });
  const part = partOf(page);
  await page.getByText("About This Pack").click();
  const link = part.getByRole("link", { name: "MIT License" });
  assert.equal(await link.getAttribute("href"), `/licenses/${mit}`);
  await button(part, "Edit").click();
  assert.equal(await field(page, "License").inputValue(), mit);
  await field(page, "Account").fill("team");
  await button(part, "Save").click();
  await formOf(page).waitFor({ state: "detached" });
  await link.waitFor();
  const kept = await entitlementOf(ctx, packId);
  assert.deepEqual([kept?.licenseId, kept?.account], [mit, "team"]);

  await button(part, "Edit").click();
  await field(page, "License").selectOption(cc0);
  await button(part, "Save").click();
  await formOf(page).waitFor({ state: "detached" });
  await link.waitFor({ state: "detached" });
  assert.equal((await entitlementOf(ctx, packId))?.licenseId, cc0);
});

test("AC-U182 what was typed about a purchase stays after a refusal", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const packId = await addPack(ctx, "Castle");
  const without = await addPack(ctx, "Forest");
  await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
  const page = await site.open(`/packs/${packId}`, {
    viewport: DESKTOP,
    expected: [NO_PREVIEW, /409 \(Conflict\)/, /400 \(Bad Request\)/],
  });
  const part = partOf(page);
  await page.getByText("About This Pack").click();
  await button(part, "Add Purchase").click();
  await field(page, "Account").fill("team");
  await field(page, "Seats").fill("0");
  await button(part, "Save").click();
  await part.getByRole("alert").getByText("Expected 1 or more.").waitFor();
  assert.equal(await field(page, "Account").inputValue(), "team");
  await field(page, "Seats").fill("2");

  // Somebody else adds one, and it is shown and not overwritten.
  await bought(ctx, packId, "Other Shop");
  await button(part, "Save").click();
  await part.getByRole("alert").getByText("The purchase changed").waitFor();
  // The reason is there before the page was read again.
  await until(
    async () => (await field(page, "Seller").inputValue()) === "Other Shop",
    "what somebody else saved",
  );
  // A look at another page loses nothing, and the form is in view again.
  await page.getByRole("link", { name: "← Library" }).click();
  await page.getByRole("link", { name: "Castle", exact: true }).first().click();
  await field(page, "Account").waitFor();
  assert.equal(await field(page, "Account").inputValue(), "team");
  await button(part, "Save").click();
  await formOf(page).waitFor({ state: "detached" });
  const saved = await entitlementOf(ctx, packId);
  assert.deepEqual([saved?.store, saved?.account, saved?.seats], ["Other Shop", "team", 2]);

  await page.goto(`/packs/${without}`);
  await page.getByText("About This Pack").click();
  assert.equal(await part.count(), 0);
});

test("AC-L37, AC-U182 a new purchase is for the license on the page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const packId = await addPack(ctx, "Castle");
  const [mit, cc0] = [await licenseIdOf(ctx, "mit"), await licenseIdOf(ctx, "cc0-1.0")];
  await propose(ctx, packId, mit);
  const page = await site.open(`/packs/${packId}`, {
    viewport: DESKTOP,
    expected: [NO_PREVIEW, /409 \(Conflict\)/],
  });
  const part = partOf(page);
  await page.getByText("About This Pack").click();
  await button(part, "Add Purchase").click();
  await field(page, "Account").fill("team");
  // The page still shows the other license.
  await assignLicense(ctx, [packId], cc0, PAGES_ALLOWED, mit);
  await button(part, "Save").click();
  await part.getByRole("alert").getByText("The pack has another license by now").waitFor();
  assert.equal(await entitlementOf(ctx, packId), null);
  assert.equal(await field(page, "Account").inputValue(), "team");
  await page.locator(".pack-head .facts").getByText(/^CC0/).first().waitFor();
  await button(part, "Save").click();
  await formOf(page).waitFor({ state: "detached" });
  const saved = await entitlementOf(ctx, packId);
  assert.deepEqual([saved?.licenseId, saved?.account], [cc0, "team"]);
});

test("AC-U182 a removal that was refused is told in the form", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const packId = await addPack(ctx, "Castle");
  await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
  await bought(ctx, packId, "Example Shop");
  const page = await site.open(`/packs/${packId}`, {
    viewport: DESKTOP,
    expected: [NO_PREVIEW, /409 \(Conflict\)/],
  });
  const part = partOf(page);
  const sure = button(part, "Remove Purchase of Castle");
  await page.getByText("About This Pack").click();
  await button(part, "Edit").click();
  await button(part, "Remove Purchase").press("Enter");
  await untilFocused(sure, "the second question");
  // Somebody else changes it.
  await bought(ctx, packId, "Other Shop");
  await page.keyboard.press("Enter");
  await part.getByRole("alert").getByText("The purchase changed").waitFor();
  await untilFocused(button(part, "Remove Purchase"), "the first question");
  assert.equal((await entitlementOf(ctx, packId))?.store, "Other Shop");

  // Somebody else removes it, as the person wants too.
  await page.keyboard.press("Enter");
  await untilFocused(sure, "the second question");
  const revision = (await entitlementOf(ctx, packId))?.revision ?? null;
  await savePackEntitlement(ctx, { packId, revision, entitlement: null });
  await page.keyboard.press("Enter");
  await formOf(page).waitFor({ state: "detached" });
  await untilFocused(button(part, "Add Purchase"), "Add Purchase");
  assert.equal(await part.getByRole("alert").count(), 0);
});

test("AC-U182 what was typed stays when the purchase is gone", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const removeElsewhere = async (packId: string): Promise<void> => {
    const revision = (await entitlementOf(ctx, packId))?.revision ?? null;
    await savePackEntitlement(ctx, { packId, revision, entitlement: null });
  };
  for (const isChangedFirst of [false, true]) {
    const packId = await addPack(ctx, isChangedFirst ? "Forest" : "Castle");
    await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
    await bought(ctx, packId, "Example Shop");
    const page = await site.open(`/packs/${packId}`, {
      viewport: DESKTOP,
      expected: [NO_PREVIEW, /409 \(Conflict\)/],
    });
    const part = partOf(page);
    const told = part.getByRole("alert").getByText("The purchase changed");
    await page.getByText("About This Pack").click();
    await button(part, "Edit").click();
    const type = () => field(page, "Notes").fill("Paid by the team.");
    if (!isChangedFirst) await type();
    await button(part, "Remove Purchase").press("Enter");
    await (isChangedFirst ? bought(ctx, packId, "Other Shop") : removeElsewhere(packId));
    await page.keyboard.press("Enter");
    await told.waitFor();
    if (isChangedFirst) {
      await untilFocused(button(part, "Remove Purchase"), "the first question");
      // The page has the newer one by now, so the refusal is over.
      await type();
      await removeElsewhere(packId);
      await page.clock.fastForward(5000);
      await page.getByRole("button", { name: "Show Changes", exact: true }).click();
    } else {
      await untilFocused(told, "why it was refused");
    }
    await until(
      async () => (await field(page, "Seller").inputValue()) === "",
      "the page without a purchase",
    );
    assert.equal(await field(page, "Notes").inputValue(), "Paid by the team.");
    await button(part, "Save").click();
    await formOf(page).waitFor({ state: "detached" });
    const saved = await entitlementOf(ctx, packId);
    assert.deepEqual([saved?.store, saved?.notes], [null, "Paid by the team."]);
    await page.close();
  }
});

test("AC-U194 a removed purchase does not move the page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const names = Array.from({ length: 600 }, (_, n) => `Oak ${n}`);
  const packId = await addPack(ctx, "Castle", names);
  await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
  await bought(ctx, packId, "Example Shop");
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP, expected: [NO_PREVIEW] });
  const part = partOf(page);
  await page.getByText("About This Pack").click();
  await button(part, "Edit").click();
  await button(part, "Remove Purchase").press("Enter");
  await untilFocused(button(part, "Remove Purchase of Castle"), "the second question");
  await scrollTo(page, 2000);
  const [first] = await seen(page, "whole");
  await page.keyboard.press("Enter");
  await formOf(page).waitFor({ state: "detached" });
  await untilFocused(button(part, "Add Purchase"), "Add Purchase");
  for (let frames = 0; frames < 3; frames += 1) await drawn(page);
  assert.equal((await seen(page, "whole"))[0], first);
});
