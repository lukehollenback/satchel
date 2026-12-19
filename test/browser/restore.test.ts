import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { type ForetoldRestores, foretoldRestoresSchema } from "../../src/api/contract.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { openSite, type Site } from "../support/browser.ts";
import { editPackShown } from "../support/edits.ts";
import {
  button,
  clickTwice,
  countChanges,
  drop,
  hold,
  itemOf,
  poll,
  told,
} from "../support/inbox-page.ts";
import { NO_PREVIEW, openInfo, packPanelOf, untilFocused } from "../support/library-page.ts";
import { sidecarJson } from "../support/sidecars.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const FORETOLD = "**/api/v1/restore/foretold";
const RESTORE = "**/api/v1/restore";
const TITLE = "Sidecar Not Trusted";
const SHOW = "Show What Changes";

type Json = Record<string, unknown>;

/** Imports a pack beside a sidecar that claims what only a person can say. */
async function addClaimed(
  site: Site,
  name: string,
  pack: Json = {},
  assets: readonly Json[] = [],
): Promise<string> {
  const archive = `${name.toLowerCase()}.zip`;
  const sidecar = sidecarJson({ name, status: "reviewed", ...pack }, assets);
  await drop(site, `${archive}.satchel.json`, JSON.stringify(sidecar));
  await site.add(archive, { "oak.dat": `${name} oak`, "elm.dat": `${name} elm` });
  const row = await site.ctx.db
    .selectFrom("packs")
    .select("id")
    .where("name", "=", name)
    .executeTakeFirstOrThrow();
  return row.id;
}

async function statuses({ ctx }: Site): Promise<Record<string, string>> {
  const rows = await ctx.db.selectFrom("packs").select(["name", "status"]).execute();
  return Object.fromEntries(rows.map((row) => [row.name, row.status]));
}

/** What is shown for a pack has its name too. */
const box = (item: Locator, name: string) => item.getByRole("checkbox", { name, exact: true });

const preview = (page: Page, name: string) =>
  page.getByRole("region", { name: "What Changes" }).getByRole("region", { name, exact: true });

/** Changes what the page is told, as far as a library for it would take too long to build. */
async function answerWith(
  page: Page,
  change: (pack: ForetoldRestores["packs"][number]) => ForetoldRestores["packs"][number],
): Promise<void> {
  await page.route(FORETOLD, async (route) => {
    const response = await route.fetch();
    const { packs } = foretoldRestoresSchema.parse(await response.json());
    await route.fulfill({ json: { packs: packs.map(change) } });
  });
}

test(
  "AC-U184 AC-U183 nothing is restored before it was shown for exactly those packs",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    for (const name of ["Castle", "Cave", "Desert"]) await addClaimed(site, name);
    const page = await site.open("/inbox");
    const changes = countChanges(page);
    const item = itemOf(page, TITLE);
    await item.getByText("3 Packs", { exact: true }).waitFor();
    await button(item, "Restore").click();
    const restore = button(item, /^Restore \d/);
    await button(item, SHOW).waitFor();
    assert.equal(await restore.count(), 0);
    assert.deepEqual(changes, []);

    await button(item, SHOW).click();
    await button(item, "Restore 3 Packs").waitFor();
    await preview(page, "Cave").getByText("Analyzed → Becomes Reviewed").first().waitFor();
    // Another selection is another question.
    await box(item, "Cave").uncheck();
    await button(item, SHOW).waitFor();
    assert.equal(await restore.count(), 0);
    assert.equal(await preview(page, "Castle").count(), 0);

    await button(item, SHOW).click();
    await button(item, "Restore 2 Packs").waitFor();
    assert.equal(await preview(page, "Cave").count(), 0);
    // One that comes later was not shown, and neither was it selected.
    await addClaimed(site, "Dungeon");
    await poll(page);
    await item.getByText("4 Packs", { exact: true }).waitFor();
    assert.equal(await box(item, "Dungeon").isChecked(), false);
    await clickTwice(button(item, "Restore 2 Packs"));
    await told(page, "2 packs will be restored.").waitFor();
    assert.equal(changes.filter((path) => path === "/api/v1/restore").length, 1);
    await site.output.waitForCount(/^Restored → /, 2);
    assert.deepEqual(await statuses(site), {
      Castle: "reviewed",
      Cave: "analyzed",
      Desert: "reviewed",
      Dungeon: "analyzed",
    });
    await poll(page);
    await item.getByText("2 Packs", { exact: true }).waitFor();
  },
);

test("AC-U205 a late answer for another selection shows nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const name of ["Castle", "Cave"]) await addClaimed(site, name);
  const page = await site.open("/inbox");
  const item = itemOf(page, TITLE);
  await button(item, "Restore").click();
  const late = await hold(page, FORETOLD);
  await button(item, SHOW).click();
  await late.arrived;
  await button(item, "Looking for Changes…").waitFor();
  const answered = page.waitForResponse(FORETOLD);
  await box(item, "Cave").uncheck();
  await button(item, SHOW).waitFor();
  late.release();
  await answered;
  // Another round trip, after which the late answer would be on the page.
  await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
  assert.equal(await preview(page, "Castle").count(), 0);
  await button(item, SHOW).click();
  await button(item, "Restore 1 Pack").waitFor();
  await button(item, "Cancel").click();
  await button(item, "Dismiss").click();
  await told(page, "The notice was dismissed.").waitFor();
});

test("AC-U205 a pack that changed has to be shown again", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addClaimed(site, "Castle");
  await addClaimed(site, "Cave");
  const page = await site.open("/inbox");
  const item = itemOf(page, TITLE);
  await button(item, "Restore").click();
  await button(item, SHOW).click();
  await button(item, "Restore 2 Packs").waitFor();
  await editPackShown(site.ctx, castle, { vendor: "Example Vendor" });
  await button(item, "Restore 2 Packs").click();
  await told(page, "Cave will be restored.").waitFor();
  await item
    .getByRole("alert")
    .getByText("1 pack changed meanwhile, so nothing was done there.")
    .waitFor();
  await site.output.waitFor(/^Restored → /);
  assert.deepEqual(await statuses(site), { Castle: "analyzed", Cave: "reviewed" });
  await poll(page);
  // It is the only one that is left, and is selected, but nothing is shown for it.
  await button(item, SHOW).waitFor();
  assert.equal(await button(item, /^Restore \d/).count(), 0);
  await button(item, SHOW).click();
  await button(item, "Restore 1 Pack").click();
  await told(page, "Castle will be restored.").waitFor();
  await site.output.waitForCount(/^Restored → /, 2);
  assert.equal((await statuses(site)).Castle, "reviewed");
});

test("AC-U204 what a restore does is shown before the button", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const terms = {
    commercial_use: { value: "yes", note: "In any game.", source_quote: "Use it in games." },
    resale_as_asset: { value: "no" },
  };
  const license = { name: "House License", state: "confirmed", terms };
  const lost = { name: "Gone", files: ["gone.dat"] };
  const castle = await addClaimed(site, "Castle", { license, vendor: "Old Vendor" }, [lost]);
  await addClaimed(site, "Cave");
  await editPackShown(site.ctx, castle, { vendor: "New Vendor", description: "Mine." });
  const page = await site.open("/inbox");
  await answerWith(page, (pack) =>
    pack.packName === "Cave"
      ? { ...pack, sidecar: null, revision: null, problem: "There is no sidecar.", changes: [] }
      : { ...pack, otherPacks: 2, isOtherArchive: true, moreChanges: 1200, moreLeftOut: 7 },
  );
  const item = itemOf(page, TITLE);
  await button(item, "Restore").click();
  await button(item, SHOW).click();
  const shown = preview(page, "Castle");
  await shown.getByRole("heading", { name: "License Becomes Confirmed" }).waitFor();
  // All of them, also those that the license does not state.
  const listed = shown.locator(".all-terms dt");
  assert.deepEqual(
    await listed.allTextContents(),
    LICENSE_TERMS.map((term) => term.label),
  );
  await shown.locator(".all-terms").getByText("In any game.").waitFor();
  await shown.locator(".all-terms").getByText("Use it in games.").waitFor();

  const personal = shown.locator("section").filter({
    has: page.getByRole("heading", { name: "Set by a Person" }),
  });
  await personal.getByText("New Vendor → Becomes Old Vendor").waitFor();
  await shown.getByText("gone.dat").waitFor();
  await shown.getByText("No File", { exact: true }).waitFor();
  await shown.getByText("7 More", { exact: true }).waitFor();
  await shown.getByText("1,200 More Changes").waitFor();
  await shown.getByText("2 other packs have a license that changes.").waitFor();
  await shown.getByText("The sidecar was made for an archive with other content.").waitFor();
  await preview(page, "Cave").getByText("There is no sidecar.").waitFor();
  // Only one of the two can be restored, and what that costs a person stands right before it.
  await item.getByText(/^\d+ values? that a person set or accepted (is|are) replaced\.$/).waitFor();
  await button(item, "Restore 1 Pack").waitFor();
});

test(
  "AC-U204 a restore whose answer is lost says so and is not sent again",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addClaimed(site, "Castle");
    const page = await site.open("/inbox", { expected: [/ERR_FAILED/] });
    const changes = countChanges(page);
    const item = itemOf(page, TITLE);
    // The only pack needs no question of its own.
    await button(item, "Restore").click();
    await page.route(RESTORE, (route) => route.abort());
    await button(item, "Restore 1 Pack").click();
    await item
      .getByRole("alert")
      .getByText(/the restore may have begun/)
      .waitFor();
    await page.unroute(RESTORE);
    await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
    assert.equal(await button(item, /^Restore \d/).count(), 0);
    assert.equal(changes.filter((path) => path === "/api/v1/restore").length, 1);
    await button(item, SHOW).click();
    await button(item, "Restore 1 Pack").waitFor();
  },
);

test("AC-U205 at most 20 packs are selected at once", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addClaimed(site, "Castle");
  const page = await site.open("about:blank");
  const id = (n: number) => `01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`;
  const packs = Array.from({ length: 25 }, (_, n) => ({ id: id(n), name: `Pack ${n}` }));
  await page.route("**/api/v1/inbox", async (route) => {
    const response = await route.fetch();
    const { items } = (await response.json()) as { items: { type: string }[] };
    const changed = items.map((entry) =>
      entry.type === "sidecar-claims"
        ? { ...entry, subject: null, packs, packCount: packs.length }
        : entry,
    );
    await route.fulfill({ json: { items: changed } });
  });
  await page.goto(`${site.address}/inbox`);
  const item = itemOf(page, TITLE);
  await button(item, "Restore").click();
  const checked = item.getByRole("checkbox", { checked: true });
  assert.equal(await checked.count(), 20);
  assert.equal(await box(item, "Pack 22").isDisabled(), true);
  await box(item, "Pack 3").uncheck();
  await box(item, "Pack 22").check();
  assert.equal(await box(item, "Pack 24").isDisabled(), true);
  await button(item, "Select None").click();
  assert.equal(await button(item, SHOW).isDisabled(), true);
  await button(item, "Select 20").click();
  assert.equal(await checked.count(), 20);
});

test("AC-U206 a pack is restored from its own page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addClaimed(site, "Castle");
  await addClaimed(site, "Cave");
  const page = await site.open(`/packs/${castle}`, { expected: [NO_PREVIEW] });
  const notice = itemOf(page, TITLE);
  await notice.waitFor();
  assert.deepEqual(await notice.locator(".notice-acts > *").allTextContents(), ["Restore"]);
  assert.equal(await notice.locator(".fact").count(), 0);
  await openInfo(page);
  assert.equal(await button(page, "Restore from Sidecar").count(), 0);
  await button(notice, "Restore").click();
  await button(notice, "Restore 1 Pack").click();
  await told(page, "Castle will be restored.").waitFor();
  await site.output.waitFor(/^Restored → /);
  assert.deepEqual(await statuses(site), { Castle: "reviewed", Cave: "analyzed" });

  // Nothing is left to trust, so there is no notice. A person can have changed it since.
  await editPackShown(site.ctx, castle, { description: "Mine." });
  await page.reload();
  await packPanelOf(page).waitFor();
  assert.equal(await notice.count(), 0);
  await button(page, "Restore from Sidecar").click();
  await button(page, "Restore 1 Pack").click();
  // It is said where it was asked for.
  const said = packPanelOf(page).getByRole("status");
  await said.getByText("Castle will be restored.").waitFor();
  await site.output.waitForCount(/^Restored → /, 2);
  await button(page, "Restore from Sidecar").and(page.locator('[aria-expanded="false"]')).waitFor();
});

test(
  "AC-U204 a long name does not push what changes out of the window",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const castle = await addClaimed(site, "Castle");
    // The preview names its packs when there is more than one.
    await addClaimed(site, "Cave");
    const name = `${"A Very Long Name ".repeat(6)}${"without_any_room_".repeat(6)}`;
    await editPackShown(site.ctx, castle, { name });
    const page = await site.open("/inbox", { viewport: { width: 320, height: 800 } });
    const item = itemOf(page, TITLE);
    await button(item, "Restore").click();
    await button(item, SHOW).click();
    await button(item, "Restore 2 Packs").waitFor();
    const rightOf = async (locator: Locator): Promise<number> => {
      const { x, width } = (await locator.boundingBox()) ?? assert.fail("It is not on the page.");
      return x + width;
    };
    // The notice would grow with what is in it, so the window is what counts.
    const end = await rightOf(page.locator("body"));
    const parts = item.getByRole("region", { name: "What Changes" }).locator("*:visible");
    for (const part of await parts.all()) assert.ok((await rightOf(part)) <= end);
  },
);

test("AC-U130 the focus goes to what a restore shows", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addClaimed(site, "Castle");
  await addClaimed(site, "Cave");
  const page = await site.open("/inbox");
  const item = itemOf(page, TITLE);
  await button(item, "Restore").click();
  await button(item, SHOW).focus();
  await page.keyboard.press("Enter");
  await button(item, "Restore 2 Packs").waitFor();
  const shown = item.locator(".restore-shown");
  await untilFocused(shown, "what changes");

  await editPackShown(site.ctx, castle, { vendor: "Example Vendor" });
  await button(item, "Restore 2 Packs").focus();
  await page.keyboard.press("Enter");
  await item.getByRole("alert").getByText("1 pack changed meanwhile").waitFor();
  await untilFocused(shown, "why a pack was left");
});

test("AC-U204 no word of a license is wider than the window", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const word = `https://example.com/${"license_terms_".repeat(12)}`;
  const license = {
    name: `House License ${"of_a_vendor_".repeat(12)}`,
    state: "confirmed",
    terms: { commercial_use: { value: "yes", note: word, source_quote: word } },
  };
  await addClaimed(site, "Castle", { license });
  const page = await site.open("/inbox", { viewport: { width: 320, height: 800 } });
  const item = itemOf(page, TITLE);
  await button(item, "Restore").click();
  await button(item, "Restore 1 Pack").waitFor();
  const widths = await page.evaluate<readonly string[]>(`(() =>
    [document.querySelector("main"), ...document.querySelectorAll("main *")]
      .filter((e) => e.scrollWidth > e.clientWidth && e.clientWidth > 0)
      .filter((e) => e.matches("main") || e.closest(".restore-preview"))
      .filter((e) => getComputedStyle(e).display !== "inline" && !e.matches(".unseen"))
      .map((e) => e.tagName + "." + e.className)
  )()`);
  assert.deepEqual(widths, []);
});

test("AC-U204 a license of several packs is shown once", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const licenseWith = (note: string) => ({
    name: "House License",
    state: "confirmed",
    terms: { commercial_use: { value: "yes", note } },
  });
  for (const name of ["Castle", "Cave"]) {
    await addClaimed(site, name, { license: licenseWith("In any game.") });
  }
  await addClaimed(site, "Desert");
  const page = await site.open("/inbox");
  const item = itemOf(page, TITLE);
  await button(item, "Restore").click();
  await button(item, SHOW).click();
  await button(item, "Restore 3 Packs").waitFor();
  const license = page.getByRole("region", { name: "House License", exact: true });
  await license.getByText("In any game.").waitFor();
  assert.deepEqual(await license.getByRole("listitem").allTextContents(), ["Castle", "Cave"]);
  assert.equal(await item.locator(".all-terms").count(), 1);
  await preview(page, "Castle").getByText("Analyzed → Becomes Reviewed").first().waitFor();

  // One other word is enough to show both.
  await answerWith(page, (pack) =>
    pack.packName === "Cave"
      ? {
          ...pack,
          confirmed: pack.confirmed.map((one) => ({
            ...one,
            terms: one.terms.map((term) => ({ ...term, note: term.note && "In one game." })),
          })),
        }
      : pack,
  );
  await box(item, "Desert").uncheck();
  await button(item, SHOW).click();
  await button(item, "Restore 2 Packs").waitFor();
  assert.equal(await license.count(), 0);
  await preview(page, "Castle").getByText("In any game.").waitFor();
  await preview(page, "Cave").getByText("In one game.").waitFor();
});

test("AC-U205 Enter that is held down asks once", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addClaimed(site, "Castle");
  const page = await site.open("/inbox");
  const changes = countChanges(page);
  const item = itemOf(page, TITLE);
  await button(item, "Restore").focus();
  for (let n = 0; n < 8; n += 1) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await button(item, "Restore 1 Pack").waitFor();
  assert.deepEqual(changes, ["/api/v1/restore/foretold"]);
});
