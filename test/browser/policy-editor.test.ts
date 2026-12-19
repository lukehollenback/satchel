import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import type { Context } from "../../src/context.ts";
import {
  createPolicy,
  deletePolicy,
  editPolicy,
  getPolicy,
  listPolicies,
  makeDefaultPolicy,
} from "../../src/query/policies.ts";
import { openSite } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { boxOf, drawn, plainAssets, tabTo, until, untilFocused } from "../support/library-page.ts";
import { answer, button, heading, section, termAt } from "../support/license-page.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
const DEFAULT = "Commercial Game";
const FORETOLD = /\/api\/v1\/policies\/foretold$/;

const formOf = (page: Page, name: string): Locator => page.getByRole("form", { name });
const nameOf = (form: Locator): Locator => form.getByLabel("Name", { exact: true });
const ruleOf = (page: Page, term: string): Locator =>
  section(page, "Rules")
    .getByRole("listitem")
    .filter({ has: page.getByText(term, { exact: true }) });
const rowOf = (page: Page, name: string): Locator =>
  page
    .getByRole("list", { name: "Policies" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });

async function policyNamed(ctx: Context, name: string) {
  return (await listPolicies(ctx)).find((one) => one.name === name) ?? assert.fail(name);
}

/** Two assets with a confirmed license that permits commercial use, and one without any. */
async function addPacks(ctx: Context): Promise<void> {
  await addPack(ctx, "Castle", plainAssets(2), { license: "confirmed" });
  await addPack(ctx, "Forest", plainAssets(1, "Tree"), {});
}

test("AC-U193 a policy is added, edited and deleted with the keyboard", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addPacks(ctx);
  const page = await site.open("/licenses", { viewport: DESKTOP });
  await rowOf(page, DEFAULT).getByText("Default", { exact: true }).waitFor();
  await rowOf(page, DEFAULT).getByText("2 of 3 Assets Allowed").waitFor();
  await rowOf(page, DEFAULT).getByRole("img", { name: "Commercial Use: Yes" }).waitFor();

  await tabTo(page, page.getByRole("link", { name: "Add Policy" }));
  await page.keyboard.press("Enter");
  const added = formOf(page, "New Policy");
  await untilFocused(nameOf(added), "the name");
  await page.keyboard.type("Prototype");
  // Nothing is asked of any term, so only the confirmation decides.
  await added.getByText("2 of 3 Assets Allowed").waitFor();
  const unconfirmed = added.getByRole("checkbox", { name: "Allow Unconfirmed Licenses" });
  await tabTo(page, unconfirmed);
  await page.keyboard.press("Space");
  await added.getByText("3 of 3 Assets Allowed").waitFor();
  await tabTo(page, button(page, "Save Policy"));
  await page.keyboard.press("Enter");
  await heading(page, "Prototype").waitFor();
  await added.waitFor({ state: "detached" });
  await untilFocused(button(page, "Edit"), "Edit");
  const { id } = await policyNamed(ctx, "Prototype");
  assert.equal(new URL(page.url()).pathname, `/policies/${id}`);
  assert.equal(await section(page, "Rules").getByRole("radio").count(), 0);
  assert.match((await ruleOf(page, "AI Training").textContent()) ?? "", /Any$/);
  assert.match((await ruleOf(page, "Allow Unconfirmed Licenses").textContent()) ?? "", /Yes$/);

  await page.keyboard.press("Enter");
  const edited = formOf(page, "Edit Policy");
  await untilFocused(nameOf(edited), "the name");
  await tabTo(page, answer(page, "Attribution Required", "Any"));
  for (const choice of ["Yes", "No", "Yes or No"]) {
    await page.keyboard.press("ArrowRight");
    assert.equal(await answer(page, "Attribution Required", choice).isChecked(), true);
  }
  await page.keyboard.press("Enter");
  assert.equal(await edited.count(), 1, "Enter on a choice saves nothing.");
  await tabTo(page, button(page, "Save Policy"));
  await page.keyboard.press("Enter");
  await edited.waitFor({ state: "detached" });
  await untilFocused(button(page, "Edit"), "Edit");
  await ruleOf(page, "Attribution Required").getByText("Yes or No").waitFor();
  assert.deepEqual((await getPolicy(ctx, id)).rules, { attribution_required: ["yes", "no"] });

  await tabTo(page, button(page, "Make Default"));
  await page.keyboard.press("Enter");
  await button(page, "Make Default").waitFor({ state: "detached" });
  await page.locator(".facts").getByText("Default", { exact: true }).waitFor();
  assert.equal((await policyNamed(ctx, DEFAULT)).isDefault, false);
  await button(page, "Edit").click();
  await edited.waitFor();
  assert.equal(await button(page, "Delete Policy").count(), 0);
  await button(page, "Cancel").click();

  const former = await policyNamed(ctx, DEFAULT);
  await page.goto(`/policies/${former.id}`);
  await button(page, "Edit").click();
  await tabTo(page, button(page, "Delete Policy"));
  await page.keyboard.press("Enter");
  await untilFocused(button(page, `Delete ${DEFAULT}`), "the second question");
  assert.equal((await listPolicies(ctx)).length, 5);
  await page.keyboard.press("Enter");
  await heading(page, "Licenses").waitFor();
  await rowOf(page, "Prototype").getByText("Default", { exact: true }).waitFor();
  assert.equal(await rowOf(page, DEFAULT).count(), 0);
  await page.getByRole("link", { name: "Library", exact: true }).click();
  const names = page.getByRole("combobox", { name: "Policy" }).locator("option");
  await until(async () => (await names.allTextContents()).includes("Prototype"), "the new policy");
  assert.equal((await names.allTextContents()).includes(DEFAULT), false);
});

test("AC-U181 only the answer about the rules in the form is shown", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site.ctx);
  const id = await createPolicy(site.ctx, {
    name: "Mine",
    rules: { commercial_use: ["yes"] },
    allowUnconfirmed: false,
  });
  const page = await site.open(`/policies/${id}`, { viewport: DESKTOP });
  const form = formOf(page, "Edit Policy");
  await button(page, "Edit").click();
  const counted = form.getByRole("status");
  await counted.getByText("2 of 3 Assets Allowed").waitFor();
  await section(page, "1 Asset Blocked").getByText("No License").waitFor();

  // The first question is held until the second one was answered.
  const first = deferred();
  const isFirstAsked = deferred();
  let asked = 0;
  await page.route(FORETOLD, async (route) => {
    asked += 1;
    if (asked === 1) {
      isFirstAsked.resolve();
      await first.promise;
      // The page gave it up, so it can be gone by now.
      await route.continue().catch(() => {});
      return;
    }
    await route.continue();
  });
  await answer(page, "AI Training", "Yes").check();
  await isFirstAsked.promise;
  await counted.getByText("Counting…").waitFor();
  const unconfirmed = form.getByRole("checkbox", { name: "Allow Unconfirmed Licenses" });
  await answer(page, "AI Training", "Any").check();
  await answer(page, "Commercial Use", "Any").check();
  await unconfirmed.check();
  await counted.getByText("3 of 3 Assets Allowed").waitFor();
  first.resolve();
  await counted.getByText("Counting…").waitFor({ state: "detached" });
  assert.equal(await counted.textContent(), "3 of 3 Assets Allowed");
  assert.equal(await page.getByRole("region", { name: /Blocked$/ }).count(), 0);
  // Nothing was saved, so the number of the saved rules is above.
  await page.getByRole("link", { name: "2 of 3 Assets Allowed" }).waitFor();
  assert.equal((await getPolicy(site.ctx, id)).allowUnconfirmed, false);
  await button(page, "Cancel").click();
  await ruleOf(page, "Allow Unconfirmed Licenses").getByText("No").waitFor();
  await page.getByRole("link", { name: "2 of 3 Assets Allowed" }).click();
  await page.getByRole("heading", { name: "Castle" }).waitFor();
  assert.equal(new URL(page.url()).search, `?policy=${id}`);
});

test("AC-U181 a count that fails is told and can be asked again", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site.ctx);
  const page = await site.open("/licenses", {
    viewport: DESKTOP,
    expected: [/500 \(Internal Server Error\)/],
  });
  await page.route(FORETOLD, (route) =>
    route.fulfill({
      status: 500,
      json: { error: { code: "internal", message: "Satchel could not do it." } },
    }),
  );
  await page.getByRole("link", { name: "Add Policy" }).click();
  const form = formOf(page, "New Policy");
  await form.getByText("Not Counted").waitFor();
  assert.equal(await form.getByText(/Assets Allowed/).count(), 0);
  await page.unroute(FORETOLD);
  await button(page, "Try Again").click();
  await form.getByText("2 of 3 Assets Allowed").waitFor();
});

test("AC-U181 what was typed stays after a refusal", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const id = await createPolicy(ctx, { name: "Mine", rules: {}, allowUnconfirmed: false });
  const page = await site.open("/policies/new", {
    viewport: DESKTOP,
    expected: [/409 \(Conflict\)/, /400 \(Bad Request\)/],
  });
  const added = formOf(page, "New Policy");
  await nameOf(added).fill("mine");
  await answer(page, "AI Training", "No").check();
  await button(page, "Save Policy").click();
  await added.locator(".field-notes").getByRole("alert").getByText("Mine").waitFor();
  assert.equal(await nameOf(added).getAttribute("aria-invalid"), "true");
  assert.equal(await nameOf(added).inputValue(), "mine");
  // A look at another page loses nothing.
  await page.getByRole("link", { name: "← Licenses" }).click();
  await page.getByRole("link", { name: "Add Policy" }).click();
  assert.equal(await nameOf(added).inputValue(), "mine");
  assert.equal(await answer(page, "AI Training", "No").isChecked(), true);
  await nameOf(added).fill(" ");
  await button(page, "Save Policy").click();
  await added.locator(".field-notes").getByRole("alert").getByText("Is required.").waitFor();

  // Somebody else changes the policy that a person edits.
  await page.goto(`/policies/${id}`);
  await button(page, "Edit").click();
  await answer(page, "AI Training", "Yes").check();
  const { revision } = await getPolicy(ctx, id);
  const rules = { ai_training: ["no"], modification: ["yes"] } as const;
  await editPolicy(ctx, { id, name: "Mine", rules, allowUnconfirmed: false, revision });
  await button(page, "Save Policy").click();
  await ruleOf(page, "AI Training").getByText("Now: No").waitFor();
  assert.equal(await answer(page, "AI Training", "Yes").isChecked(), true);
  // What the person did not touch follows.
  assert.equal(await answer(page, "Changes", "Yes").isChecked(), true);
  await button(page, "Save Policy").click();
  await formOf(page, "Edit Policy").waitFor({ state: "detached" });
  const saved = await getPolicy(ctx, id);
  assert.deepEqual(saved.rules, { ai_training: ["yes"], modification: ["yes"] });
});

test("AC-U193 a policy is added on a small window", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site.ctx);
  const page = await site.open("/licenses", { viewport: PHONE });
  await page.getByRole("link", { name: "Add Policy" }).click();
  const form = formOf(page, "New Policy");
  await nameOf(form).fill("Prototype");
  const save = button(page, "Save Policy");
  for (const term of ["Commercial Use", "Project Limit"]) {
    await answer(page, term, "Yes or No").check();
    // The number and the button are in view at every term.
    for (const place of [save, form.getByRole("status")]) {
      const box = (await place.boundingBox()) ?? assert.fail("It has no place.");
      assert.ok(box.y > 0 && box.y + box.height < PHONE.height, `${term}: ${JSON.stringify(box)}`);
    }
  }
  await save.click();
  await heading(page, "Prototype").waitFor();
  const { rules } = await policyNamed(site.ctx, "Prototype");
  assert.deepEqual(rules, { commercial_use: ["yes", "no"], project_limited: ["yes", "no"] });
});

/** Whether the bar with the buttons is over what has the focus, unless that is in the bar. */
const coveredBy = (page: Page) =>
  page.evaluate<string | null>(`(() => {
    const one = document.activeElement;
    const bar = document.querySelector(".form-acts");
    if (bar.contains(one) || one === document.body) return null;
    const { bottom } = (one.closest("label") ?? one).getBoundingClientRect();
    const { top } = bar.getBoundingClientRect();
    return bottom <= top + 1 ? null : one.outerHTML + " ends at " + bottom + " of " + top;
  })()`);

test("AC-U194 the bar of a policy covers no field with the focus", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPacks(site.ctx);
  for (const viewport of [PHONE, { width: 320, height: 568 }]) {
    const page = await site.open("/policies/new", { viewport, expected: [/409 \(Conflict\)/] });
    const form = formOf(page, "New Policy");
    await nameOf(form).fill(DEFAULT.toLowerCase());
    // The bar is as high as it gets with a problem in it.
    await button(page, "Save Policy").click();
    await form.getByRole("alert").getByText(/./).first().waitFor();
    await drawn(page);
    for (const key of ["Shift+Tab", "Tab"]) {
      for (let n = 0; n < 14; n += 1) {
        await page.keyboard.press(key);
        for (let frames = 0; frames < 2; frames += 1) await drawn(page);
        assert.equal(await coveredBy(page), null, `${key} at ${viewport.width} px`);
      }
    }
    await page.close();
  }
});

test("AC-U193 a deletion that was refused is told in the form", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const add = (name: string) => createPolicy(ctx, { name, rules: {}, allowUnconfirmed: false });
  const expected = [/409 \(Conflict\)/, /404 \(Not Found\)/];
  const id = await add("Mine");
  const page = await site.open(`/policies/${id}`, { viewport: DESKTOP, expected });
  const form = formOf(page, "Edit Policy");
  await button(page, "Edit").click();
  await button(page, "Delete Policy").press("Enter");
  await untilFocused(button(page, "Delete Mine"), "the second question");
  await makeDefaultPolicy(ctx, id);
  await page.keyboard.press("Enter");
  await button(page, /^Delete/).waitFor({ state: "detached" });
  await page.locator(".facts").getByText("Default", { exact: true }).waitFor();
  const told = form.getByRole("alert").getByText(/default/);
  await told.waitFor();
  await untilFocused(told, "why it was refused");

  // Somebody else deletes one, as the person wants too.
  const other = await add("Other");
  await page.goto(`/policies/${other}`);
  await button(page, "Edit").click();
  await button(page, "Delete Policy").press("Enter");
  await untilFocused(button(page, "Delete Other"), "the second question");
  await deletePolicy(ctx, other, (await getPolicy(ctx, other)).revision);
  await page.keyboard.press("Enter");
  await heading(page, "Licenses").waitFor();
});

test("AC-U193 a policy that is gone cannot be saved, and says so", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const id = await createPolicy(ctx, { name: "Mine", rules: {}, allowUnconfirmed: false });
  const page = await site.open(`/policies/${id}`, {
    viewport: DESKTOP,
    expected: [/404 \(Not Found\)/],
  });
  const form = formOf(page, "Edit Policy");
  await button(page, "Edit").click();
  await answer(page, "AI Training", "No").check();
  await deletePolicy(ctx, id, (await getPolicy(ctx, id)).revision);
  await button(page, "Save Policy").click();
  await form.getByRole("alert").getByText("This policy was deleted.").waitFor();
  assert.equal(await answer(page, "AI Training", "No").isChecked(), true);
  // The page reads it again too, and has the same words for it.
  await page.clock.fastForward(5000);
  const path = `/api/v1/policies/${id}`;
  const answered = page.waitForResponse((answer) => new URL(answer.url()).pathname === path);
  await button(page, "Show Changes").click();
  assert.equal((await answered).status(), 404);
  for (let frames = 0; frames < 3; frames += 1) await drawn(page);
  assert.equal(await answer(page, "AI Training", "No").isChecked(), true);
  assert.equal(await page.getByText(id).count(), 0);
  assert.equal(await page.getByText("This policy was deleted.").count(), 1);
});

test("AC-U194 the rules of a policy stay when their fields go away", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const id = await createPolicy(ctx, { name: "Mine", rules: {}, allowUnconfirmed: false });
  // So small that the page is long enough without the fields too.
  for (const viewport of [
    { width: 1440, height: 360 },
    { width: 390, height: 440 },
    { width: 320, height: 400 },
  ]) {
    const page = await site.open(`/policies/${id}`, { viewport });
    const form = formOf(page, "Edit Policy");
    for (const [way, choice] of [
      ["Save Policy", "Yes"],
      ["Cancel", "No"],
    ] as const) {
      for (const offset of [0, 5, 10, 20, 35]) {
        await button(page, "Edit").click();
        // Another one each time, or there would be nothing to save.
        const value = way === "Cancel" || offset % 2 === 0 ? choice : "Any";
        await answer(page, "Changes", value).check();
        await page.evaluate(`(() => {
          document.querySelector("#term-modification").scrollIntoView();
          document.querySelector("main").scrollTop += ${offset};
        })()`);
        for (let frames = 0; frames < 2; frames += 1) await drawn(page);
        const before = await termAt(page);
        await button(page, way).click();
        await form.waitFor({ state: "detached" });
        for (let frames = 0; frames < 3; frames += 1) await drawn(page);
        const { y } = await termAt(page, before.id);
        const told = `${way} at ${viewport.width} px and ${offset}: ${before.id} from ${before.y} to ${y}`;
        assert.ok(Math.abs(y - before.y) <= 1, told);
        assert.equal(
          await page.evaluate("document.activeElement.matches('main, [data-edit]')"),
          true,
        );
        // Back to the top, where "Edit" is.
        await page.evaluate("document.querySelector('main').scrollTop = 0");
      }
    }
    await page.close();
  }
});

test("AC-U193 who goes on typing in a new policy loses nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/policies/new", { viewport: DESKTOP });
  const held = deferred();
  const isSent = deferred();
  await page.route(/\/api\/v1\/policies$/, async (route) => {
    if (route.request().method() === "POST") {
      isSent.resolve();
      await held.promise;
    }
    await route.continue();
  });
  const name = nameOf(formOf(page, "New Policy"));
  await untilFocused(name, "the name");
  await page.keyboard.type("Prototype");
  await page.keyboard.press("Enter");
  await isSent.promise;
  await page.keyboard.type(" for");
  held.resolve();
  // Each key goes to whatever has the focus at that moment.
  for (const key of " the next game") await page.keyboard.type(key);
  const edited = nameOf(formOf(page, "Edit Policy"));
  await edited.waitFor();
  await untilFocused(edited, "the name in the form of the saved policy");
  await page.keyboard.type("!");
  assert.equal(await edited.inputValue(), "Prototype for the next game!");
  assert.equal((await policyNamed(site.ctx, "Prototype")).name, "Prototype");
});

test("AC-U193 a long name fits the question of its deletion", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const name = "W".repeat(150);
  const id = await createPolicy(site.ctx, { name, rules: {}, allowUnconfirmed: false });
  const page = await site.open(`/policies/${id}`, { viewport: { width: 320, height: 568 } });
  await button(page, "Edit").click();
  await button(page, "Delete Policy").click();
  const sure = button(page, `Delete ${name}`);
  await sure.waitFor();
  const { x, width } = await boxOf(sure);
  assert.ok(x >= 0 && x + width <= 320, `It ends at ${x + width} px.`);
  assert.equal(await sure.locator("bdi").textContent(), name);
});
