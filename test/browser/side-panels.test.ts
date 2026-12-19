import assert from "node:assert/strict";
import { test } from "node:test";

import type { Page } from "playwright-core";

import { savePackEntitlement } from "../../src/query/entitlements.ts";
import { getTagNamed, renameTag } from "../../src/query/tag-edits.ts";
import { openSite } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { editDetailsShown, editPackShown } from "../support/edits.ts";
import {
  cellOf,
  drawn,
  endSessionAt,
  NO_PREVIEW,
  openerOf,
  panelOf,
  placeOf,
  plainAssets,
  scrollTo,
  tabTo,
  until,
  untilFocused,
} from "../support/library-page.ts";
import { addPack } from "../support/searchable-packs.ts";
import {
  addCastle,
  begin,
  button,
  closePanel,
  DESKTOP,
  editOf,
  FORM_KINDS,
  FORMS,
  field,
  formIn,
  formOf,
  gone,
  INFO_KINDS,
  type InfoKind,
  infoPanelOf,
  keyOf,
  kindOf,
  NAMES,
  openPanel,
  openStone,
  PHONE,
  pathOf,
  purchaseForm,
  question,
  typedIn,
  untilInfo,
  valuesOf,
  WINDOWS,
} from "../support/side-panels.ts";

// What holds for the panel of every kind (spec §11, "The side panels").

const TEST_TIMEOUT = { timeout: 120_000 };
const PASSWORD = "correct horse";

/** A press beside a sheet, where the page is seen above it. */
const pressBeside = (page: Page): Promise<void> => page.mouse.click(PHONE.width / 2, 6);

const openSettings = async (page: Page): Promise<void> => {
  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
};

test("AC-U212 AC-U214 Info opens the panel of each kind and closes it", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  for (const viewport of WINDOWS) {
    const page = await site.open(pathOf(values), { viewport, expected: [NO_PREVIEW] });
    for (const kind of INFO_KINDS) {
      const panel = infoPanelOf(page, kind);
      const opener = openerOf(page, keyOf(values, kind));
      await opener.waitFor();
      assert.equal(await opener.getAttribute("aria-expanded"), "false", kind);
      await opener.focus();
      await page.keyboard.press("Enter");
      await panel.getByRole("heading", { level: 1, name: NAMES[kind] }).waitFor();
      await untilFocused(panel, `the panel of the ${kind}`);
      assert.equal(await opener.getAttribute("aria-expanded"), "true", kind);
      await untilInfo(page, keyOf(values, kind));

      await page.reload();
      await panel.getByRole("heading", { level: 1, name: NAMES[kind] }).waitFor();
      await opener.waitFor();
      await closePanel(panel);
      await untilInfo(page, null);
      await untilFocused(opener, `what opens the ${kind}`);
      await page.goBack();
      await panel.waitFor();
      await page.keyboard.press("Escape");
      await gone(panel);
      await untilFocused(opener, `what opens the ${kind}, after Escape`);

      await page.keyboard.press("Enter");
      await untilFocused(panel, `the panel of the ${kind}`);
      await page.goBack();
      await gone(panel);
      await openPanel(page, values, kind);
      if (viewport === PHONE) await pressBeside(page);
      else await opener.click();
      await gone(panel);
      await untilFocused(opener, `what opens the ${kind}, after a second press`);
    }
    await page.close();
  }
});

test("AC-U212 only one panel is beside the library", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  const page = await site.open(pathOf(values), { viewport: DESKTOP, expected: [NO_PREVIEW] });
  for (const kind of INFO_KINDS) {
    await openPanel(page, values, kind);
    await openStone(page, 3);
    await panelOf(page).getByRole("heading", { level: 1, name: "Stone 3" }).waitFor();
    await untilFocused(panelOf(page), "the panel of the asset");
    assert.equal(await infoPanelOf(page, kind).count(), 0, kind);
    const opener = openerOf(page, keyOf(values, kind));
    assert.equal(await opener.getAttribute("aria-expanded"), "false", kind);
    const asset = new URL(page.url()).searchParams.get("asset") ?? "";
    await openPanel(page, values, kind);
    await untilFocused(infoPanelOf(page, kind), `the panel of the ${kind}`);
    assert.equal(await panelOf(page).count(), 0, kind);
    assert.equal(new URL(page.url()).searchParams.get("asset"), null, kind);

    await page.goto(pathOf(values, { info: keyOf(values, kind), asset }));
    await panelOf(page).getByRole("heading", { level: 1, name: "Stone 3" }).waitFor();
    assert.equal(await infoPanelOf(page, kind).count(), 0, kind);
    // Closing the asset brings no other panel.
    await closePanel(panelOf(page));
    await drawn(page);
    assert.equal(await infoPanelOf(page, kind).count(), 0, kind);
  }

  // From one panel to the next, and back.
  await openStone(page, 3);
  await panelOf(page)
    .locator(`[data-info="${keyOf(values, "pack")}"]`)
    .click();
  const pack = infoPanelOf(page, "pack");
  for (const kind of ["vendor", "collection", "license"] as const) {
    await pack.locator(`[data-info="${keyOf(values, kind)}"]`).click();
    await infoPanelOf(page, kind).getByRole("heading", { level: 1, name: NAMES[kind] }).waitFor();
    await untilFocused(infoPanelOf(page, kind), `the panel of the ${kind}`);
    assert.equal(await pack.count(), 0);
    await page.goBack();
    await pack.waitFor();
  }
  // What opened it was in the panel of the asset, so another button for the same gets the focus.
  await closePanel(pack);
  await untilFocused(openerOf(page, keyOf(values, "pack")), "Info in the library");
});

test("AC-U213 AC-U214 Edit shows the form in the panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  for (const viewport of WINDOWS) {
    const page = await site.open(pathOf(values), { viewport, expected: [NO_PREVIEW] });
    for (const kind of FORM_KINDS) {
      const panel = await openPanel(page, values, kind);
      const entries = await page.evaluate("history.length");
      const saved = `Save ${kind} at ${viewport.width}`;
      for (const way of ["Save", "Cancel"]) {
        await editOf(page, kind).click();
        await untilFocused(field(formIn(page, kind), "Name"), "the first field");
        await typedIn(page, kind).fill(way === "Save" ? saved : "Never saved");
        await button(formIn(page, kind), way).click();
        await gone(formIn(page, kind));
        await untilFocused(editOf(page, kind), `Edit of the ${kind}`);
        await panel.getByText(saved).first().waitFor();
        assert.equal(await panel.getByText("Never saved").count(), 0);
      }
      assert.equal(await page.evaluate("history.length"), entries, `No step for the ${kind}.`);
      await closePanel(panel);
      const now = kind === "tag" ? { ...values, tag: saved } : values;
      await untilFocused(openerOf(page, keyOf(now, kind)), `what opened the ${kind}`);
      // The other windows ask for the tag by its name.
      if (kind === "tag") {
        await renameTag(site.ctx, { ...(await getTagNamed(site.ctx, saved)), name: values.tag });
      }
    }
    await page.close();
  }
});

test("AC-U213 nothing closes a form by mistake", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  for (const viewport of WINDOWS) {
    const page = await site.open(pathOf(values), { viewport, expected: [NO_PREVIEW] });
    for (const about of FORMS) {
      const panel = infoPanelOf(page, kindOf(about));
      await begin(page, values, about);
      await page.keyboard.press("Escape");
      if (viewport === PHONE) await pressBeside(page);
      // Not in a field, which has Escape for itself.
      await button(panel, "Close").focus();
      await page.keyboard.press("Escape");
      await drawn(page);
      assert.equal(await formOf(page, about).count(), 1, about);
      await button(formOf(page, about), "Cancel").click();
      await gone(formOf(page, about));
      await closePanel(panel);
    }
    await page.close();
  }
});

test("AC-U213 an asset waits for what was typed in any other panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  for (const about of FORMS) {
    const kind = kindOf(about);
    const page = await site.open(pathOf(values), { viewport: DESKTOP, expected: [NO_PREVIEW] });
    const form = formOf(page, about);
    const typed = typedIn(page, about);
    const panel = infoPanelOf(page, kind);
    const openedStone = panelOf(page).getByRole("heading", { level: 1, name: "Stone 3" });
    const assertTyped = async (when: string): Promise<void> => {
      await typed.waitFor();
      assert.equal(await typed.inputValue(), "Team", `${about}, ${when}`);
    };

    // Without a change there is nothing to ask, and the form is gone.
    await begin(page, values, about);
    await openStone(page, 3);
    await openedStone.waitFor();
    await openPanel(page, values, kind);
    assert.equal(await form.count(), 0, about);
    await closePanel(panel);

    await begin(page, values, about);
    await typed.fill("Team");
    await openStone(page, 3);
    await button(question(page), "Keep Editing").click();
    await gone(question(page));
    await untilFocused(typed, "the field");
    await assertTyped("after the question");
    await untilInfo(page, keyOf(values, kind));

    await closePanel(panel);
    await openerOf(page, keyOf(values, kind)).click();
    await assertTyped("after it was closed");
    await openSettings(page);
    await page.goBack();
    await assertTyped("after another page");
    await page.goBack();
    await gone(panel);
    await page.goForward();
    await assertTyped("after back and forward");

    await openStone(page, 3);
    await button(question(page), "Discard Changes").click();
    await openedStone.waitFor();
    await untilFocused(panelOf(page), "the panel of the asset");
    await openPanel(page, values, kind);
    assert.equal(await form.count(), 0, about);
    await page.close();
  }
});

test("AC-U212 AC-U213 each info waits for what was typed elsewhere", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  for (const kind of INFO_KINDS) {
    const page = await site.open(pathOf(values), { viewport: DESKTOP, expected: [NO_PREVIEW] });
    await openStone(page, 3);
    await button(panelOf(page), "Edit").click();
    const name = field(panelOf(page), "Name");
    await name.fill("Old Stone");
    const opener = openerOf(page, keyOf(values, kind));
    for (const press of ["first", "second", "third"]) {
      await opener.click();
      await untilFocused(button(question(page), "Keep Editing"), `the question, ${press} press`);
      assert.equal(await opener.getAttribute("aria-expanded"), "false", `${kind}, ${press}`);
      assert.equal(await name.inputValue(), "Old Stone");
    }
    await button(question(page), "Keep Editing").click();
    await untilFocused(name, "the field");
    assert.equal(await infoPanelOf(page, kind).count(), 0, kind);

    // Back takes the question away too, and nothing has begun.
    await opener.click();
    await question(page).waitFor();
    await page.goBack();
    await gone(question(page));
    await untilFocused(name, "the field, after back");

    await opener.click();
    await button(question(page), "Discard Changes").click();
    await infoPanelOf(page, kind).getByRole("heading", { level: 1 }).waitFor();
    assert.equal(await opener.getAttribute("aria-expanded"), "true", kind);
    assert.equal(await infoPanelOf(page, kind).getByRole("form").count(), 0, kind);
    await page.close();
  }
});

test("AC-U213 a form that was saved on the way shows the info", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  for (const kind of FORM_KINDS) {
    const page = await site.open(pathOf(values), { viewport: DESKTOP, expected: [NO_PREVIEW] });
    await openPanel(page, values, kind);
    await editOf(page, kind).click();
    await typedIn(page, kind).fill(`New ${kind}`);
    const held = deferred();
    await page.route(/\/api\/v1\/(packs|collections|vendors|tags)\/[^/]+$/, async (route) => {
      if (route.request().method() === "PATCH") await held.promise;
      await route.continue();
    });
    await button(formIn(page, kind), "Save").click();
    await openSettings(page);
    await page.goBack();
    await formIn(page, kind).waitFor();
    held.resolve();
    await gone(formIn(page, kind));
    await infoPanelOf(page, kind).getByText(`New ${kind}`).first().waitFor();
    await page.close();
  }
});

test("AC-U213 no press of back does nothing, after any edits", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  for (const kind of FORM_KINDS) {
    const page = await site.open("/inbox", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    await page.goto(pathOf(values));
    const panel = await openPanel(page, values, kind);
    for (const [n, way] of ["Save", "Cancel", "Save"].entries()) {
      await editOf(page, kind).click();
      await typedIn(page, kind).fill(`${kind} ${n}`);
      await button(formIn(page, kind), way).click();
      await gone(formIn(page, kind));
    }
    await page.goBack();
    await gone(panel);
    await page.goBack();
    await page.waitForURL("**/inbox");

    // Forward shows the library, and then the info without a form.
    await page.goForward();
    await page.locator("main [data-info]").first().waitFor();
    assert.equal(await panel.count(), 0, kind);
    await page.goForward();
    await panel.getByRole("heading", { level: 1 }).waitFor();
    assert.equal(await panel.getByRole("form").count(), 0, kind);
    await page.close();
  }
});

test("AC-U213 a form without anything typed is gone with its panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  const page = await site.open(pathOf(values), { viewport: DESKTOP, expected: [NO_PREVIEW] });
  for (const about of FORMS) {
    const kind = kindOf(about);
    const panel = infoPanelOf(page, kind);
    for (const way of ["Settings", "Close", "back"]) {
      await begin(page, values, about);
      if (way === "Settings") {
        await openSettings(page);
        await page.goBack();
      } else {
        if (way === "Close") await button(panel, "Close").click();
        else await page.goBack();
        await gone(panel);
        await openPanel(page, values, kind);
      }
      await panel.getByRole("heading", { level: 1, name: NAMES[kind] }).waitFor();
      assert.equal(await panel.getByRole("form").count(), 0, `${about}, ${way}`);
      await closePanel(panel);
    }
  }
});

test("AC-U177 AC-U213 what was typed survives a login", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  const values = await addCastle(site);
  for (const viewport of WINDOWS) {
    const page = await site.open(pathOf(values), {
      viewport,
      expected: [NO_PREVIEW, /401 \(Unauthorized\)/],
    });
    const dialog = page.getByRole("dialog", { name: "Log In" });
    const logIn = async (): Promise<void> => {
      await dialog.getByLabel("Password").fill(PASSWORD);
      await button(dialog, "Log In").click();
      await dialog.waitFor({ state: "hidden" });
    };
    await logIn();
    for (const about of ["pack", "purchase", "collection", "vendor"] as const) {
      const form = formOf(page, about);
      const panel = infoPanelOf(page, kindOf(about));
      const text = `${about} at ${viewport.width}`;
      await begin(page, values, about);
      await typedIn(page, about).fill(text);
      const asked = about === "purchase" ? "packs/*/entitlement" : `${about}s/*`;
      await endSessionAt(page, `**/api/v1/${asked}`);
      await button(form, "Save").click();
      await logIn();
      await form
        .getByRole("alert")
        .getByText(/session had ended/)
        .waitFor();
      assert.equal(await typedIn(page, about).inputValue(), text);
      await button(form, "Save").click();
      await gone(form);
      await panel.getByText(text).first().waitFor();
      await closePanel(panel);
    }
    await page.context().clearCookies();
    await page.close();
  }
});

test("AC-U214 the list stays when a panel comes and goes", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site, 900);
  for (const width of [1400, 1024]) {
    for (const kind of INFO_KINDS) {
      const viewport = { width, height: 900 };
      const page = await site.open(pathOf(values), { viewport, expected: [NO_PREVIEW] });
      await cellOf(page, "Stone 0").waitFor();
      const opener = openerOf(page, keyOf(values, kind));
      await opener.waitFor();
      await scrollTo(page, 1500);
      const before = await placeOf(page);
      const assertKept = async (when: string): Promise<void> => {
        for (let frames = 0; frames < 3; frames += 1) await drawn(page);
        const { y } = await placeOf(page, before.id);
        const told = `${when} ${kind} at ${width} px: from ${before.y} to ${y}`;
        assert.ok(Math.abs(y - before.y) <= 1, told);
      };
      // The pointer may not reach it there, and the keyboard would scroll to it.
      await opener.dispatchEvent("click");
      await infoPanelOf(page, kind).getByRole("heading", { level: 1 }).waitFor();
      await assertKept("opened");
      await closePanel(infoPanelOf(page, kind));
      await assertKept("closed");
      // Never on what nobody sees.
      const isOnPageOrSeen = `(() => {
        const focused = document.activeElement;
        if (focused.matches("main")) return true;
        const { top, bottom } = focused.getBoundingClientRect();
        return focused.dataset.info !== undefined && bottom > 0 && top < innerHeight;
      })()`;
      await until(() => page.evaluate<boolean>(isOnPageOrSeen), "the focus on what can be seen");
      await page.close();
    }
  }
});

test("AC-U214 nothing in a panel is cut off", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const long = "A_very_long_name_without_any_room_".repeat(8);
  const { pack, license } = await addCastle(site);
  await editDetailsShown(ctx, license, { name: long });
  const fields = { name: long, description: long, tags: [long], vendor: long, collection: long };
  await editPackShown(ctx, pack, { ...fields, version: long });
  const entitlement = { store: long, account: long, notes: long };
  await savePackEntitlement(ctx, { packId: pack, revision: null, entitlement });
  const values = await valuesOf(site, pack, long);
  for (const width of [320, 390, 900, 1024, 1400]) {
    const viewport = { width, height: 800 };
    const page = await site.open("/", { viewport, expected: [NO_PREVIEW] });
    const assertWhole = async (what: string): Promise<void> => {
      for (const place of ["main", "dialog[open]"]) {
        const isWhole = `(({ scrollWidth, clientWidth }) => scrollWidth <= clientWidth)(
          document.querySelector("${place}"))`;
        assert.ok(await page.evaluate(isWhole), `${what} in ${place} at ${width} px`);
      }
    };
    for (const kind of INFO_KINDS) {
      await page.goto(`/?${new URLSearchParams({ info: keyOf(values, kind) })}`);
      const panel = infoPanelOf(page, kind);
      await panel.getByRole("heading", { level: 1 }).waitFor();
      await assertWhole(`The info of the ${kind}`);
      if (kind === "pack") {
        await button(panel.locator(".purchase-part"), "Edit").click();
        await purchaseForm(page).waitFor();
        await assertWhole("The purchase");
        await button(purchaseForm(page), "Cancel").click();
      }
      if (kind === "license") continue;
      await editOf(page, kind).click();
      await formIn(page, kind).waitFor();
      await assertWhole(`The form of the ${kind}`);
    }
    await page.close();
  }
});

test("AC-U214 the focus finds the page in a window that got small", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site, 900);
  for (const kind of ["pack", "tag"] as const) {
    const page = await site.open(`/?packId=${values.pack}&info=${keyOf(values, kind)}`, {
      viewport: DESKTOP,
      expected: [NO_PREVIEW],
    });
    await infoPanelOf(page, kind).getByRole("heading", { level: 1 }).waitFor();
    await scrollTo(page, 1500);
    await page.setViewportSize(PHONE);
    await page.locator("dialog:modal").waitFor();
    await page.keyboard.press("Escape");
    await gone(infoPanelOf(page, kind));
    if (kind === "tag") await untilFocused(page.getByRole("main"), "the page");
    else await until(() => page.evaluate("document.activeElement !== document.body"), "a focus");
    await page.close();
  }
});

test("AC-U213 what was typed about two packs stays apart", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addCastle(site);
  const quarry = { ...castle, pack: await addPack(site.ctx, "Quarry", plainAssets(5)) };
  const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  const version = typedIn(page, "pack");
  const panel = infoPanelOf(page, "pack");
  const both = Object.entries({ Castle: castle, Quarry: quarry });
  for (const [name, values] of both) {
    await begin(page, values, "pack");
    assert.equal(await version.inputValue(), "", name);
    await version.fill(`Typed in ${name}`);
    await closePanel(panel);
  }
  for (const [name, values] of both) {
    await openerOf(page, keyOf(values, "pack")).click();
    await version.waitFor();
    assert.equal(await version.inputValue(), `Typed in ${name}`);
    await button(formIn(page, "pack"), "Save").click();
    await gone(formIn(page, "pack"));
    await panel.getByText(`Typed in ${name}`).waitFor();
    await closePanel(panel);
  }
});

test("AC-U178 what a panel names narrows the library to it", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  await addPack(site.ctx, "Quarry", plainAssets(5, "Slate"), { collection: NAMES.collection });
  const { id: stone } = await site.ctx.db
    .selectFrom("assets")
    .select("id")
    .where("name", "=", "Stone 3")
    .executeTakeFirstOrThrow();
  const asset = `asset=${stone}`;
  const infoOf = (kind: InfoKind): string => `info=${keyOf(values, kind)}`;
  const fields = { pack: "packId", collection: "collectionId", vendor: "vendorId" };
  const params = { ...fields, license: "licenseId", tag: "tag", kind: "kind" };
  const cases: readonly (readonly [from: string, to: InfoKind | "kind", name: RegExp])[] = [
    [asset, "kind", /^Sprite$/],
    [asset, "pack", /^Pack Castle$/],
    [asset, "vendor", /^Vendor Stone Works$/],
    [asset, "collection", /^Collection Rocks$/],
    [asset, "license", /^MIT License$/],
    [asset, "tag", /^From Pack stone$/],
    [infoOf("pack"), "pack", /^30 Assets$/],
    [infoOf("pack"), "vendor", /^Stone Works$/],
    [infoOf("pack"), "collection", /^Rocks$/],
    [infoOf("pack"), "license", /^MIT License$/],
    [infoOf("pack"), "tag", /^stone$/],
    [infoOf("collection"), "collection", /^35 Assets$/],
    [infoOf("collection"), "pack", /^Castle/],
    [infoOf("vendor"), "vendor", /^30 Assets$/],
    [infoOf("vendor"), "pack", /^Castle/],
    [infoOf("tag"), "tag", /^30 Assets$/],
    [infoOf("license"), "license", /^30 Assets$/],
  ];
  for (const viewport of WINDOWS) {
    const page = await site.open("/", { viewport, expected: [NO_PREVIEW] });
    const panel = page.locator(".side-panel");
    for (const [from, to, name] of cases) {
      await page.goto(`/?${from}&query=Stone`);
      // A notice names them too, and leads to where something can be done.
      const outside = page.locator("a:not(.notice *)");
      await panel.getByRole("link", { name }).and(outside).first().click();
      const value = to === "kind" ? "sprite" : values[to];
      const read = (name: string) => new URL(page.url()).searchParams.get(name);
      await until(async () => read(params[to]) === value, `${from} to lead to its ${to}`);
      assert.equal(read("query"), "Stone", "The search stays.");
      // A sheet would lie over the list.
      if (viewport === PHONE) await gone(panel);
      else assert.equal(await panel.count(), 1, `${from} stays open.`);
      await page.goBack();
      await panel.waitFor();
    }
    await page.close();
  }
});

const inOneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

test("AC-U231 a group tells its size and its first packs", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site, 3);
  const add = async (name: string, count: number): Promise<void> => {
    const id = await addPack(site.ctx, name, plainAssets(count), { collection: NAMES.collection });
    await editPackShown(site.ctx, id, { vendor: NAMES.vendor });
  };
  for (let n = 1; n < 20; n += 1) await add(`Pack ${n}`, 2);
  const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  const open = async (kind: InfoKind) => {
    await page.goto(`/?info=${keyOf(values, kind)}`);
    const panel = infoPanelOf(page, kind);
    await panel.getByRole("heading", { level: 1, name: NAMES[kind] }).waitFor();
    return { panel, rows: panel.locator(".file-list > li") };
  };
  for (const kind of ["collection", "vendor"] as const) {
    const { panel, rows } = await open(kind);
    await panel.getByText("20 Packs", { exact: true }).waitFor();
    await panel.getByRole("link", { name: "41 Assets", exact: true }).waitFor();
    const texts = (await rows.allInnerTexts()).map(inOneLine);
    assert.equal(texts.length, 20);
    assert.deepEqual(texts.slice(0, 3), ["Castle 3 Assets", "Pack 1 2 Assets", "Pack 2 2 Assets"]);
    assert.equal(await panel.getByRole("link", { name: "Show All" }).count(), 0);
  }
  await add("Wall", 1);
  for (const kind of ["collection", "vendor"] as const) {
    const { panel, rows } = await open(kind);
    await panel.getByText("21 Packs", { exact: true }).waitFor();
    assert.equal(await rows.count(), 20);
    await panel.getByRole("link", { name: "Show All" }).click();
    await page.waitForURL(({ searchParams }) => searchParams.get(`${kind}Id`) === values[kind]);
  }
  const { panel, rows } = await open("tag");
  await panel.getByRole("link", { name: "3 Assets", exact: true }).waitFor();
  assert.equal(await rows.count(), 0);
});

test("AC-U232 the panel of a license tells it and leads to its page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const values = await addCastle(site);
  const page = await site.open(`/?info=${keyOf(values, "license")}`, {
    viewport: DESKTOP,
    expected: [NO_PREVIEW],
  });
  const panel = infoPanelOf(page, "license");
  await panel.getByRole("link", { name: "30 Assets" }).waitFor();
  await panel.getByText("1 Pack", { exact: true }).first().waitFor();
  await panel.getByText("Not Confirmed").first().waitFor();
  await panel.getByRole("heading", { name: "License Terms" }).waitFor();
  assert.equal(await panel.getByRole("button", { name: "Edit" }).count(), 0);
  assert.equal(await panel.getByRole("textbox").count(), 0);
  // It is confirmed on its page, so the notice leads there too.
  const path = `/licenses/${values.license}`;
  const review = panel.getByRole("link", { name: "Review" });
  assert.equal(await review.getAttribute("href"), path);
  await tabTo(page, panel.getByRole("link", { name: "Open License" }));
  await page.keyboard.press("Enter");
  await page.waitForURL(`**${path}`);
});
