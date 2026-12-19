import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { PageRefusedError } from "../../src/licenses/read-page.ts";
import { getLicense } from "../../src/query/license-admin.ts";
import { ensureLicense } from "../../src/query/licenses.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { openSite } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import {
  boxOf,
  cellOf,
  drawn,
  hasFocus,
  packPanelOf,
  panelOf,
  plainAssets,
  shelfOf,
  until,
  untilFocused,
} from "../support/library-page.ts";
import {
  ADDRESS,
  addEvidence,
  button,
  dismissNews,
  heading,
  news,
  section,
  termAt,
  textField,
} from "../support/license-page.ts";
import {
  addPack as addLicensedPack,
  confirmShown,
  insertCopy,
  licenseIdOf,
  propose,
} from "../support/licenses.ts";
import { addPack } from "../support/searchable-packs.ts";

// The focus after a button that goes away when it is used (AC-U130).

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
const POLL_MS = 5000;
const FAILED = /500 \(Internal Server Error\)/;
const CONFLICT = /409 \(Conflict\)/;
const UNAUTHORIZED = /401 \(Unauthorized\)/;
const BROKEN = { status: 500, json: { error: { code: "internal", message: "It broke." } } };

const main = (page: Page) => page.getByRole("main");
const topOf = (page: Page) =>
  page.evaluate<number>('Math.round(document.querySelector("main").scrollTop)');

/** Holds back each answer until the page is drawn, when a disabled button loses the focus. */
const answerLate = (page: Page, url: string | RegExp) =>
  page.route(url, async (route) => {
    await drawn(page);
    await drawn(page);
    await route.continue();
  });

/** Whether a person can see all of it, below the bars at the top and above those at the bottom. */
async function assertInView(page: Page, place: Locator, what: string): Promise<void> {
  const { y, height } = await boxOf(place);
  const { height: end } = page.viewportSize() ?? DESKTOP;
  assert.ok(y > 50 && y + height < end, `${what} is at ${y} of ${end} px.`);
}

test(
  "AC-U194 the focus in the filters goes on when the window gets small",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Castle", plainAssets(3));
    const page = await site.open("/", { viewport: DESKTOP });
    await button(page, /^Sprites/).focus();
    await page.setViewportSize(PHONE);
    const opener = button(page, "Filters");
    await untilFocused(opener, "the button that opens the filters");
    await page.setViewportSize(DESKTOP);
    await button(page, /^Sprites/).waitFor();
    // Who is somewhere else stays there.
    await cellOf(page, "Stone 1").focus();
    await page.setViewportSize(PHONE);
    await opener.waitFor();
    await untilFocused(cellOf(page, "Stone 1"), "the cell");
  },
);

test("AC-U194 Edit shows its first field wherever the list is", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(900), { collection: "Rocks" });
  for (let n = 1; n <= 12; n += 1) {
    await addPack(site.ctx, `Pack ${n}`, plainAssets(60), { collection: "Rocks" });
  }
  const { collection } = await getPack(site.ctx, packId);
  for (const [path, around] of [
    [`/packs/${packId}`, ".pack-head"],
    [`/?collectionId=${collection?.id}`, ".group-head"],
  ] as const) {
    for (const viewport of [DESKTOP, PHONE]) {
      const page = await site.open(path, { viewport });
      const head = page.locator(around);
      const isPack = around === ".pack-head";
      const form = isPack ? packPanelOf(page).getByRole("form") : head.getByRole("form");
      const name = form.getByLabel("Name", { exact: true });
      const edit = head.getByRole("button", { name: "Edit", exact: true });
      await edit.click();
      await name.fill(`${viewport.width} ${around}`);
      const held = deferred();
      await page.route(/\/api\/v1\/(packs|collections)\/[^/]+$/, async (route) => {
        if (route.request().method() === "PATCH") await held.promise;
        await route.continue();
      });
      await page.keyboard.press("Enter");
      await until(async () => {
        await page.evaluate('document.querySelector("main").scrollTop = 1500');
        await drawn(page);
        return (await topOf(page)) === 1500;
      }, "the scroll");
      held.resolve();
      await form.waitFor({ state: "detached" });
      // The form of a pack was beside the list, and its "Edit" cannot be seen here.
      await untilFocused(isPack ? main(page) : edit, "Edit, or the page");
      await drawn(page);
      assert.ok((await boxOf(edit)).y < 0, "The list stays where it is.");
      // Nobody would see why the list moved to the button here, so nothing but the key moves it.
      const button = `document.querySelector("${around} [data-edit]")`;
      await page.evaluate(`${button}.focus({ preventScroll: true })`);
      await page.keyboard.press("Enter");
      await untilFocused(name, "the name");
      for (let frames = 0; frames < 3; frames += 1) await drawn(page);
      await assertInView(page, name, `The name on ${path} at ${viewport.width} px`);
      await page.close();
    }
  }
});

/**
 * From where the first line has its name in view, over where the bar cuts the name, to where it cuts
 * the next line. In the browser of another system each of these is at another pixel.
 */
const OFFSETS = [-12, -6, 0, 3, 6, 9, 14, 24];

test("AC-U194 the terms of a license stay when their fields go away", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const id = await addEvidence(site);
  for (const viewport of [{ width: 1440, height: 600 }, PHONE]) {
    const page = await site.open(`/licenses/${id}`, { viewport });
    for (const way of ["Save", "Enter", "Cancel"]) {
      for (const offset of OFFSETS) {
        await button(page, "Edit").click();
        const note = page.getByLabel("Note on AI Training");
        await note.fill(`${way} at ${viewport.width} and ${offset}`);
        // The heading of the terms is above the view.
        await page.evaluate(`(() => {
          document.querySelector("#term-attribution_required").scrollIntoView();
          document.querySelector("main").scrollTop += ${offset};
        })()`);
        for (let frames = 0; frames < 2; frames += 1) await drawn(page);
        const before = await termAt(page);
        // The buttons are in view already, so to reach them scrolls nothing either.
        const press = button(page, way === "Cancel" ? "Cancel" : "Save");
        if (way === "Enter") await press.press("Enter");
        else await press.click();
        await note.waitFor({ state: "detached" });
        for (let frames = 0; frames < 3; frames += 1) await drawn(page);
        const { y } = await termAt(page, before.id);
        const told = `${way} at ${viewport.width} px and ${offset}: ${before.id} from ${before.y} to ${y}`;
        assert.ok(Math.abs(y - before.y) <= 1, told);
      }
    }
    await page.close();
  }
});

test("AC-U130 after Show Changes the keyboard goes on in the list", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (let n = 10; n < 40; n += 1) await addPack(site.ctx, `Pack ${n}`, plainAssets(3));
  const page = await site.open("/", {
    viewport: DESKTOP,
    expected: [/ERR_INTERNET_DISCONNECTED/],
  });
  await shelfOf(page, "Pack 10").waitFor();
  await page.mouse.move(700, 600);
  await page.mouse.wheel(0, 1000);
  await until(async () => (await topOf(page)) === 1000, "the scroll");
  const show = button(page, "Show Changes");
  const change = async () => {
    await addPack(site.ctx, "Zebra", plainAssets(1));
    await page.clock.fastForward(POLL_MS);
    await show.waitFor();
  };
  await change();
  await show.press("Enter");
  await untilFocused(main(page), "the list");
  await show.waitFor({ state: "detached" });
  await drawn(page);
  assert.equal(await topOf(page), 1000);

  // It also goes when Satchel is gone, and then nobody is called away from what they do.
  await change();
  const search = page.getByRole("searchbox");
  await search.focus();
  await page.context().setOffline(true);
  await page.clock.fastForward(POLL_MS);
  await show.waitFor({ state: "detached" });
  assert.ok(await hasFocus(search));
});

test("AC-U130 after Confirm the keyboard goes on at the bar", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  for (const name of ["Castle", "Cave"]) {
    await propose(ctx, await addLicensedPack(ctx, name), mit);
  }
  const page = await site.open(`/licenses/${mit}`, { expected: [FAILED] });
  await button(page, "Select All: No Evidence").press("Enter");
  const confirm = button(page, "Confirm for 2 Packs");
  const url = "**/confirmations";
  await page.route(url, (route) => route.fulfill(BROKEN));
  await confirm.press("Enter");
  await page.getByText("It broke.").waitFor();
  assert.ok(await hasFocus(button(page, /^Confirm for /)), "It can be needed again.");

  await page.unroute(url);
  // So the page is drawn with the new state of the packs before it says what came of it.
  await answerLate(page, "**/api/v1/session");
  await button(page, "Select All: No Evidence").press("Enter");
  await confirm.press("Enter");
  await page.keyboard.press("Enter");
  const bar = section(page, "Save and Confirm");
  await bar.getByText("Confirmed for 2 Packs", { exact: true }).waitFor();
  await untilFocused(bar, "the bar");
});

test("AC-U130 a license is edited and saved with the keyboard", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const { licenseId: id } = await ensureLicense(ctx, { name: "Example License", url: ADDRESS });
  await propose(ctx, await addLicensedPack(ctx, "Castle"), id);
  const page = await site.open(`/licenses/${id}`);
  const bar = section(page, "Save and Confirm");
  for (const name of ["Cancel", "Save"]) {
    await button(page, "Edit").press("Enter");
    await untilFocused(page.getByLabel("Name"), "the first field");
    await page.keyboard.type("My ");
    await button(page, name).press("Enter");
    await untilFocused(bar, `the bar after "${name}"`);
  }
  await bar.getByText("Saved", { exact: true }).waitFor();

  // Enter in a field saves too, also when there is nothing to save.
  for (const typed of [" 2", ""]) {
    await button(page, "Edit").press("Enter");
    await untilFocused(page.getByLabel("Name"), "the first field");
    await page.keyboard.type(typed);
    await page.keyboard.press("Enter");
    await button(page, "Save").waitFor({ state: "hidden" });
    await untilFocused(bar, `the bar after Enter with "${typed}"`);
  }
  assert.equal((await getLicense(ctx, id)).name, "Example LicenseMy 2");
});

test("AC-U130 after news are dismissed the keyboard goes on", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  const packId = await addLicensedPack(ctx, "Castle");
  await propose(ctx, packId, mit);
  const page = await site.open(`/licenses/${mit}`, { viewport: DESKTOP });
  await heading(page, "MIT License").waitFor();
  await confirmShown(ctx, mit, [packId]);
  await page.clock.fastForward(POLL_MS);
  await button(page, "Show Changes").press("Enter");
  await news(page).waitFor();
  await dismissNews(page).press("Enter");
  await news(page).waitFor({ state: "detached" });
  await untilFocused(main(page), "the page");
});

test("AC-U130 the fields for a license give the focus back", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/licenses", { expected: [CONFLICT] });
  const add = button(page, "Add License");
  await add.press("Enter");
  await untilFocused(page.getByLabel("Name"), "the first field");
  await button(page, "Cancel").press("Enter");
  await untilFocused(add, "the button that opens them");
  await add.press("Enter");
  await page.getByLabel("Name").fill("MIT License");
  await answerLate(page, "**/api/v1/licenses");
  await add.press("Enter");
  await page.getByRole("alert").getByText(/./).waitFor();
  assert.ok(await hasFocus(add), "It can be needed again.");
});

test("AC-U130 a text that is added keeps the keyboard at the copy", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    readPage: () => Promise.reject(new PageRefusedError("It is gone.")),
  });
  const named = { name: "Example License", url: ADDRESS };
  const { licenseId: id } = await ensureLicense(site.ctx, named);
  await propose(site.ctx, await addLicensedPack(site.ctx, "Castle"), id);
  await insertCopy(site.ctx, id, { text: "Old.", takenAt: "2026-01-01T00:00:00.000Z" });
  const page = await site.open(`/licenses/${id}`);
  const copy = section(page, "Copy");
  await button(page, "Add Copy").press("Enter");
  const field = textField(page);
  await untilFocused(field, "the field");
  await page.keyboard.type("New.");
  await button(page, "Save Copy").press("Enter");
  await copy.getByText("Copy Saved").waitFor();
  await untilFocused(copy, "the copy");

  const check = button(page, "Check for Changes");
  await answerLate(page, "**/check");
  await Promise.all([page.waitForResponse("**/check"), check.press("Enter")]);
  assert.ok(await hasFocus(check));
});

test("AC-U130 the keyboard goes on after Try Again", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("about:blank", { expected: [FAILED] });
  const url = "**/api/v1/licenses";
  await page.route(url, (route) => route.fulfill(BROKEN));
  await page.goto("/licenses");
  const again = button(page, "Try Again");
  await again.waitFor();
  await page.unroute(url);
  await again.press("Enter");
  await heading(page, "Licenses").waitFor();
  await page.getByText("MIT License", { exact: true }).waitFor();
  await untilFocused(main(page), "the page");
});

test("AC-U130 a wrong password keeps the focus in the login", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: "correct horse" } });
  const page = await site.open("/", { expected: [UNAUTHORIZED] });
  const login = page.getByRole("dialog", { name: "Log In" });
  await login.getByLabel("Password").fill("wrong");
  const send = login.getByRole("button", { name: "Log In" });
  await answerLate(page, "**/login");
  await send.press("Enter");
  await login.getByText("The password is wrong.").waitFor();
  assert.ok(await hasFocus(send));
});

test(
  "AC-U130 all files and all assets of a form keep the keyboard there",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const paths = Array.from({ length: 60 }, (_, n) => `gate-${n}.dat`);
    const packId = await addPack(site.ctx, "Castle", [{ name: "Gate", paths }, ...plainAssets(60)]);
    const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
    await cellOf(page, "Gate").click();
    const panel = panelOf(page);
    const all = button(page, "Show All 60 Files");
    await all.press("Enter");
    await panel.getByText("gate-59.dat").waitFor();
    await untilFocused(panel, "the panel");

    await button(page, "Split Asset").press("Enter");
    const split = panel.getByRole("form", { name: "Split Asset" });
    await split.getByRole("button", { name: "Show All 60 Files" }).press("Enter");
    await split.getByText("gate-59.dat").waitFor();
    await untilFocused(split, "the form");
    await button(page, "Cancel").press("Enter");

    await button(page, "Merge").press("Enter");
    const merge = panel.getByRole("form", { name: "Merge" });
    const more = merge.getByRole("button", { name: "Show More Assets" });
    await answerLate(page, /\/assets\?.*cursor=/);
    await more.press("Enter");
    await more.waitFor({ state: "detached" });
    await untilFocused(merge, "the form");
    await merge.getByRole("checkbox", { name: /^Stone 7\b/ }).press("Space");
    await button(page, "Leave Out Stone 7").press("Enter");
    await button(page, "Leave Out Stone 7").waitFor({ state: "detached" });
    await untilFocused(merge, "the form");
  },
);

test("AC-U130 the keyboard goes on after a count and more of a list", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Pack 10", plainAssets(450));
  for (let n = 11; n < 60; n += 1) await addPack(site.ctx, `Pack ${n}`, plainAssets(1));
  for (const path of ["/", `/packs/${packId}`]) {
    const page = await site.open("about:blank", { viewport: DESKTOP, expected: [FAILED] });
    const answers = /\/(facets\?.*query=stone|(shelves|assets)\?.*cursor=)/;
    await page.route(answers, (route) => route.fulfill(BROKEN));
    await page.goto(path);
    await page.locator("[data-asset]").first().waitFor();
    const again = page.getByRole("alert").getByRole("button", { name: "Try Again" });
    await until(async () => {
      await page.evaluate('document.querySelector("main").scrollTop = 1e6');
      return (await again.count()) > 0;
    }, "the end of the first part");
    await page.unroute(answers);
    await again.press("Enter");
    await page
      .getByText(/^The next (packs|assets) could not be read/)
      .waitFor({ state: "detached" });
    await untilFocused(main(page), "the list");

    await page.route(answers, (route) => route.fulfill(BROKEN));
    await page.getByRole("searchbox").fill("stone");
    const count = button(page, "Count Again");
    await count.waitFor();
    await page.unroute(answers);
    await count.press("Enter");
    await count.waitFor({ state: "detached" });
    await untilFocused(main(page), "the page");
    await page.close();
  }
});

test("AC-U130 the last tag that can be added keeps the keyboard there", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(3));
  const tags = Array.from({ length: 19 }, (_, n) => `tag=t${n}`).join("&");
  const page = await site.open(`/?${tags}`, {
    viewport: DESKTOP,
    // Nothing has these tags, so the page asks whether one of them got another name.
    expected: [/404 \(Not Found\)/],
  });
  const field = page.getByRole("combobox", { name: "Tag" });
  await field.fill("last");
  await field.press("Enter");
  await button(page, /^last/).waitFor();
  assert.equal(await field.count(), 0);
  await untilFocused(page.getByRole("group", { name: "Tags" }), "the tags");
});
