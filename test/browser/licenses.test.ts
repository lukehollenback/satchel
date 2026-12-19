import assert from "node:assert/strict";
import { test } from "node:test";

import type { Page } from "playwright-core";

import { PageRefusedError } from "../../src/licenses/read-page.ts";
import { assignLicense, getLicense, savePersonCopy } from "../../src/query/license-admin.ts";
import { editLicense } from "../../src/query/license-edit.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { openSite } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { fakeReader } from "../support/license-copies.ts";
import {
  ADDRESS,
  addEvidence,
  addLicensed,
  answer,
  assertChecked,
  button,
  dismissNews,
  goToList,
  heading,
  licenseRow,
  news,
  newsOf,
  noteChanges,
  pack,
  packIdOf,
  said,
  section,
  settle,
  sourceField,
  startEditing,
  statesOf,
  TERMS,
  term,
  textField,
  waitForAnswer,
  waitUntilActive,
} from "../support/license-page.ts";
import {
  addPack,
  confirmShown,
  editShown,
  insertCopy,
  licenseIdOf,
  PAGES_ALLOWED,
  propose,
} from "../support/licenses.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const PASSWORD = "correct horse";
const POLL_MS = 5000;
const REFUSED = /401 \(Unauthorized\)/;
const CONFLICT = /409 \(Conflict\)/;
const BAD_REQUEST = /400 \(Bad Request\)/;

const loginOf = (page: Page) => page.getByRole("dialog", { name: "Log In" });

async function logIn(page: Page): Promise<void> {
  await page.getByLabel("Password").fill(PASSWORD);
  await button(page, "Log In").click();
  await loginOf(page).waitFor({ state: "hidden" });
}
test(
  "AC-U30 the list shows what each license is about, and takes another one",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, await addPack(ctx, "Forest"), mit);
    const harbor = await addPack(ctx, "Harbor");
    await propose(ctx, harbor, mit);
    await confirmShown(ctx, mit, [harbor]);
    const cc0 = await licenseIdOf(ctx, "cc0-1.0");
    await propose(ctx, await addPack(ctx, "Castle"), cc0);
    await insertCopy(ctx, cc0, { text: "Terms.", takenAt: "2026-01-01T00:00:00.000Z" });
    await confirmShown(ctx, cc0, [await packIdOf(site, "Castle")]);

    const page = await site.open("/licenses", { expected: [CONFLICT] });
    const open = licenseRow(page, "MIT License");
    await open.getByText("2 Packs", { exact: true }).waitFor();
    for (const mark of [
      "Commercial Use: Yes",
      "Attribution Required: Yes",
      "AI Training: Not Stated",
    ]) {
      await open.getByRole("img", { name: mark }).waitFor();
    }
    // It is not confirmed for one pack, and has no copy of its text.
    await open.getByText("2 Notices").waitFor();
    await licenseRow(page, "CC0 1.0").getByText("1 Pack", { exact: true }).waitFor();
    assert.equal(await licenseRow(page, "CC0 1.0").getByText("Notice").count(), 0);
    await licenseRow(page, "CC BY 4.0").getByText("No Packs").waitFor();

    await button(page, "Add License").click();
    await page.waitForFunction("document.activeElement?.labels?.[0]?.textContent === 'Name'");
    await page.keyboard.type("MIT License");
    await page.getByLabel("Source").fill(ADDRESS);
    await page.keyboard.press("Enter");
    await page.getByRole("alert").getByText("Choose another name.").waitFor();
    assert.equal(await page.getByLabel("Source").inputValue(), ADDRESS);
    await page.getByLabel("Name").fill("Harbor License");
    await button(page, "Add License").click();
    await heading(page, "Harbor License").waitFor();
    await page.getByRole("link", { name: "Source", exact: true }).waitFor();
    await goToList(page);
    await licenseRow(page, "Harbor License").click();
    await heading(page, "Harbor License").waitFor();
  },
);

test("AC-L16 AC-U31 terms are shown in words and saved together", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(site.ctx, "example-license");
  const page = await site.open(`/licenses/${id}`);
  const changes = noteChanges(page);
  const terms = section(page, "Terms");
  await waitForAnswer(page, "Commercial Use", "Yes");
  assert.equal(await terms.getByRole("listitem").count(), 10);
  await term(page, "Commercial Use").getByText("Section 1.").waitFor();
  await term(page, "Commercial Use").getByText("You may use it in any game.").waitFor();
  await waitForAnswer(page, "Resale as Assets", "No");
  await waitForAnswer(page, "AI Training", "Not Stated");
  assert.equal(await terms.getByRole("radio").or(terms.getByRole("textbox")).count(), 0);

  const confirm = button(page, "Confirm for 1 Pack");
  await waitUntilActive(confirm);
  await startEditing(page);
  assert.equal(await terms.getByRole("radiogroup").count(), 10);
  assert.equal(
    await button(page, /^Confirm/).count(),
    0,
    "Nothing is confirmed while it is edited.",
  );
  await assertChecked(answer(page, "Commercial Use", "Yes"), true, "Yes");
  // The keyboard changes an answer as it does in any group.
  await answer(page, "AI Training", "Not Stated").focus();
  await page.keyboard.press("ArrowLeft");
  await assertChecked(answer(page, "AI Training", "No"), true, "Changed");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Section 3.");
  await answer(page, "Commercial Use", "Not Stated").click();
  await term(page, "Commercial Use").getByText("This quote goes when you save.").waitFor();
  assert.deepEqual(changes, []);

  await button(page, "Save").click();
  await said(page, "Saved").waitFor();
  await waitUntilActive(confirm);
  assert.deepEqual(changes, [`PATCH /licenses/${id}`]);
  assert.equal(await news(page).count(), 0, "What a person did is no news.");
  const stored = await getLicense(site.ctx, id);
  const saved = (key: string) => {
    const one = stored.terms.find((each) => each.key === key);
    return [one?.value, one?.note, one?.sourceText];
  };
  assert.deepEqual(saved("ai_training"), ["no", "Section 3.", null]);
  assert.deepEqual(saved("commercial_use"), ["unknown", "Section 1.", null]);

  await startEditing(page);
  await answer(page, "Changes", "Yes").click();
  await button(page, "Cancel").click();
  await waitForAnswer(page, "Changes", "Not Stated");
  await waitUntilActive(confirm);
  assert.equal(changes.length, 1);
});

test(
  "AC-U175 AC-U176 the details of a license are edited with the keyboard alone",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
    const id = await licenseIdOf(site.ctx, "example-license");
    const page = await site.open(`/licenses/${id}`, { viewport: { width: 390, height: 800 } });
    const changes = noteChanges(page);
    const { keyboard } = page;
    await heading(page, "Example License").waitFor();
    const main = page.getByRole("main");
    assert.equal(await main.getByRole("textbox").count(), 0, "It is only read.");

    // Nothing is sent before "Save", and "Cancel" forgets it all.
    await startEditing(page);
    await keyboard.type("My ");
    await answer(page, "Changes", "Yes").click();
    await button(page, "Cancel").click();
    await waitForAnswer(page, "Changes", "Not Stated");
    await startEditing(page);
    assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "Example License");

    const values = ["Harbor License", "2.0", "Harbor Works", "LicenseRef-Harbor", `${ADDRESS}/2`];
    for (const value of values) {
      await keyboard.press("ControlOrMeta+a");
      await keyboard.type(value);
      await keyboard.press("Tab");
    }
    await keyboard.type("Art by Harbor Works.");
    await answer(page, "Changes", "Yes").click();
    assert.deepEqual(changes, []);
    await page.getByLabel("Version").press("Enter");
    await said(page, "Saved").waitFor();
    assert.deepEqual(changes, [`PATCH /licenses/${id}`]);
    await heading(page, "Harbor License").waitFor();
    await waitForAnswer(page, "Changes", "Yes");
    assert.deepEqual(await section(page, "Details").getByRole("definition").allInnerTexts(), [
      "2.0",
      "Harbor Works",
      "LicenseRef-Harbor",
      "Art by Harbor Works.",
    ]);
    const source = main.getByRole("link", { name: "Source", exact: true });
    assert.equal(await source.getAttribute("href"), `${ADDRESS}/2`);
    assert.equal(await news(page).count(), 0, "What a person did is no news.");

    // An empty field clears it.
    await startEditing(page);
    await page.getByLabel("Version").fill("");
    await button(page, "Save").click();
    await said(page, "Saved").waitFor();
    assert.equal((await getLicense(site.ctx, id)).version, null);
    await goToList(page);
    await licenseRow(page, "Harbor License").waitFor();
  },
);

test("AC-D17 AC-U177 what is refused is told at its field and stays", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(ctx, "example-license");
  const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT, BAD_REQUEST] });
  const changes = noteChanges(page);
  const name = page.getByLabel("Name", { exact: true });
  const source = page.getByRole("form").getByLabel("Source");
  await startEditing(page);
  await name.fill("MIT License");
  await answer(page, "Changes", "Yes").click();
  await button(page, "Save").click();
  await page.getByText("Nothing was saved. Change what is marked.").waitFor();
  assert.equal(await name.getAttribute("aria-invalid"), "true");
  assert.equal(await news(page).count(), 0, "This license did not change.");
  await goToList(page);
  await page.goBack();
  assert.equal(await name.inputValue(), "MIT License");
  await assertChecked(answer(page, "Changes", "Yes"), true, "After a look at another page");

  await name.fill("Harbor License");
  assert.equal(await name.getAttribute("aria-invalid"), "false");
  // The browser says this one itself.
  changes.length = 0;
  await source.fill("nowhere");
  await button(page, "Save").click();
  await settle(page);
  assert.deepEqual(changes, []);
  // And this one is an address, but not one of a page.
  await source.fill("ftp://license.example/terms");
  await button(page, "Save").click();
  await page.getByRole("alert").getByText(/http/).waitFor();
  assert.equal(await source.getAttribute("aria-invalid"), "true");
  await source.fill("");
  assert.equal(await page.getByText("Change what is marked.").count(), 0, "Nothing is marked.");
  await button(page, "Save").click();
  await said(page, "Saved").waitFor();
  const { name: savedName, url } = await getLicense(ctx, id);
  assert.deepEqual([savedName, url], ["Harbor License", null]);
});

test(
  "AC-U177 a taken name is no news, also when it is corrected at once",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
    const id = await licenseIdOf(site.ctx, "example-license");
    const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
    const name = page.getByLabel("Name", { exact: true });
    await startEditing(page);
    await name.fill("MIT License");
    // The new state, which the page reads after the refusal, comes after the person typed on.
    const held = Promise.withResolvers<void>();
    const url = `**/api/v1/licenses/${id}`;
    await page.route(url, async (route) => {
      if (route.request().method() === "GET") await held.promise;
      await route.continue();
    });
    await button(page, "Save").click();
    await page.getByText("Nothing was saved. Change what is marked.").waitFor();
    await name.fill("Harbor License");
    held.resolve();
    await waitUntilActive(button(page, "Save"));
    assert.equal(await news(page).count(), 0);
    await button(page, "Save").click();
    await said(page, "Saved").waitFor();
    assert.equal((await getLicense(site.ctx, id)).name, "Harbor License");
  },
);

test("AC-D17 AC-U177 a refusal of the server is told at its term", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(site.ctx, "example-license");
  const page = await site.open(`/licenses/${id}`, { expected: [BAD_REQUEST] });
  const changes = noteChanges(page);
  const marked = page.getByText("Nothing was saved. Change what is marked.");
  const note = page.getByLabel("Note on AI Training");
  await startEditing(page);
  await page.getByLabel("Version").fill("2.0");
  await answer(page, "AI Training", "No").click();
  // The field takes no longer text than the server does, so only without its limit one is refused.
  await page.evaluate(
    `document.querySelector('[aria-label="Note on AI Training"]').removeAttribute("maxlength")`,
  );
  const tooLong = "a".repeat(10_001);
  await note.fill(tooLong);
  await button(page, "Save").click();
  await marked.waitFor();
  await term(page, "AI Training")
    .getByRole("alert")
    .getByText(/10,?000/)
    .waitFor();
  assert.equal(await page.getByRole("form").getByRole("alert").count(), 1, "At no other field");
  assert.equal(await note.getAttribute("aria-invalid"), "true");
  assert.equal(await note.inputValue(), tooLong);
  await assertChecked(answer(page, "AI Training", "No"), true, "The refused answer");
  assert.equal(await news(page).count(), 0, "This license did not change.");
  const before = await getLicense(site.ctx, id);
  assert.equal(before.version, null, "Nothing of it is saved.");

  await note.fill("Section 3.");
  assert.equal(await page.getByRole("form").getByRole("alert").count(), 0);
  assert.equal(await note.getAttribute("aria-invalid"), "false");
  assert.equal(await marked.count(), 0, "Nothing is marked.");
  await button(page, "Save").click();
  await said(page, "Saved").waitFor();
  assert.deepEqual(changes, [`PATCH /licenses/${id}`, `PATCH /licenses/${id}`]);
  const { version, terms } = await getLicense(site.ctx, id);
  const saved = terms.find((each) => each.key === "ai_training");
  assert.deepEqual([version, saved?.value, saved?.note], ["2.0", "no", "Section 3."]);
});

test("AC-D17 AC-U177 a late refusal is about what was sent", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(site.ctx, "example-license");
  const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
  const changes = noteChanges(page);
  const name = page.getByLabel("Name", { exact: true });
  const gate = deferred();
  t.after(gate.resolve);
  await page.route(`**/api/v1/licenses/${id}`, async (route) => {
    if (route.request().method() === "PATCH") await gate.promise;
    await route.continue();
  });
  await startEditing(page);
  await name.fill("MIT License");
  await button(page, "Save").click();
  await name.fill("Harbor License");

  // The save has no answer yet, whatever page was shown in the meantime.
  await goToList(page);
  await page.goBack();
  await name.waitFor();
  assert.ok(await button(page, "Save").isDisabled(), "While the save is under way");
  assert.ok(await button(page, "Cancel").isDisabled(), "While the save is under way");
  gate.resolve();
  await page.getByText("Nothing was saved.", { exact: true }).waitFor();
  assert.equal(await name.getAttribute("aria-invalid"), "false", "This name was not refused.");
  assert.equal(await news(page).count(), 0);
  await waitUntilActive(button(page, "Save"));
  // A click so soon in the place of the button before would be the second one of a double-click.
  await button(page, "Save").press("Enter");
  await heading(page, "Harbor License").waitFor();
  assert.deepEqual(changes, [`PATCH /licenses/${id}`, `PATCH /licenses/${id}`]);
});

test("AC-U32 AC-U70 a refused save waits for the new state", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(ctx, "example-license");
  const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
  const changes = noteChanges(page);
  const gate = deferred();
  t.after(gate.resolve);
  await startEditing(page);
  await page.getByLabel("Version").fill("2.0");
  await editShown(ctx, id, { modification: { value: "no" } });
  await page.route(`**/api/v1/licenses/${id}`, async (route) => {
    if (route.request().method() === "GET") await gate.promise;
    await route.continue();
  });
  const refused = page.waitForResponse((response) => response.status() === 409);
  await button(page, "Save").click();
  await refused;
  await settle(page);
  assert.ok(await button(page, "Save").isDisabled(), "Before the new state is read");
  gate.resolve();
  await newsOf(page, "Changes").getByText("→ No").waitFor();
  assert.ok(await button(page, "Save").isDisabled(), "Before the news is dismissed");
  await dismissNews(page).click();
  await button(page, "Save").click();
  await said(page, "Saved").waitFor();
  assert.deepEqual(changes, [`PATCH /licenses/${id}`, `PATCH /licenses/${id}`]);
});

test("AC-U130 the bar never covers the field that has the focus", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  await propose(ctx, await addPack(ctx, "Castle"), mit);
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [1280, 800],
  ] as const) {
    const where = `in ${width} × ${height}`;
    const page = await site.open(`/licenses/${mit}`, { viewport: { width, height } });
    const bar = page.locator(".license-bar");
    const assertClear = async (): Promise<void> => {
      const field = await page.locator(":focus").boundingBox();
      const { y: top } = (await bar.boundingBox()) ?? assert.fail("The bar is there.");
      const name = await page.locator(":focus").getAttribute("aria-label");
      const bottom = field === null ? Number.NaN : field.y + field.height;
      assert.ok(bottom <= top, `${name} ends at ${bottom}, and the bar begins at ${top} ${where}.`);
    };
    await startEditing(page);
    await savePersonCopy(ctx, { licenseId: mit, text: `Text ${width}` });
    await page.clock.fastForward(POLL_MS);
    await button(page, "Show Changes").click();
    await news(page).waitFor();
    await page.getByLabel("Name", { exact: true }).focus();
    const isField = () => page.evaluate("document.activeElement.form?.ariaLabel === 'License'");
    let count = 0;
    while (await isField()) {
      await assertClear();
      count += 1;
      await page.keyboard.press("Tab");
    }
    assert.ok(count >= 6 + 2 * LICENSE_TERMS.length, "Every field had the focus.");

    // Only one reason takes room at a time, and it is the one about the next thing to do.
    const seen = async () =>
      (await bar.locator(".bar-texts > :not(.unseen)").allInnerTexts()).filter(Boolean);
    assert.deepEqual(await seen(), ["Saving makes a local copy, and the packs move to it."]);

    // A bar that grows leaves the field in view.
    const last = page.getByLabel(`Note on ${LICENSE_TERMS.at(-1)?.label}`);
    await last.focus();
    await page.evaluate(`{
      const text = document.querySelector(".bar-texts");
      text.style.minHeight = text.offsetHeight + 60 + "px";
    }`);
    await settle(page);
    await assertClear();
    await page.close();
  }
});

test("AC-U177 typed details are still there after a login", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(site.ctx, "example-license");
  const page = await site.open(`/licenses/${id}`, { expected: [REFUSED] });
  const name = page.getByLabel("Name", { exact: true });
  const credit = page.getByLabel("Credit Text");
  const assertTyped = async (when: string): Promise<void> => {
    assert.equal(await name.inputValue(), "Harbor License", when);
    assert.equal(await credit.inputValue(), "Art by Harbor Works.", when);
    await assertChecked(answer(page, "AI Training", "No"), true, when);
  };
  await logIn(page);
  await startEditing(page);
  await name.fill("Harbor License");
  await answer(page, "AI Training", "No").click();
  await credit.fill("Art by");
  await page.context().clearCookies();
  await page.clock.fastForward(POLL_MS);
  await loginOf(page).getByText("Your session has ended.").waitFor();
  await logIn(page);
  // A person goes on typing where they were.
  await page.locator("textarea:focus").waitFor();
  await page.keyboard.type(" Harbor Works.");
  await assertTyped("After the login");

  // The same when it is the save itself that finds out.
  const changes = noteChanges(page);
  await settle(page);
  await page.context().clearCookies();
  await button(page, "Save").click();
  await loginOf(page).waitFor();
  await logIn(page);
  await page.getByText("Your session had ended, so nothing was sent.").waitFor();
  await assertTyped("After a save that was refused");
  assert.deepEqual(changes, [`PATCH /licenses/${id}`, "POST /login"]);
  assert.equal((await getLicense(site.ctx, id)).name, "Example License");
  await button(page, "Save").click();
  await said(page, "Saved").waitFor();
  const { name: savedName, creditText } = await getLicense(site.ctx, id);
  assert.deepEqual([savedName, creditText], ["Harbor License", "Art by Harbor Works."]);
});

test("AC-U161 the page says once that a license is not confirmed", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(site.ctx, "example-license");
  const page = await site.open(`/licenses/${id}`);
  const main = page.getByRole("main");
  const notice = main.getByText("License Not Confirmed", { exact: true });
  await notice.waitFor();
  await main.locator(".facts").getByText("1 Pack", { exact: true }).waitFor();
  assert.equal(await main.getByText("Not Confirmed", { exact: true }).count(), 0);

  // That it is confirmed says no notice.
  await pack(page, "Castle").check();
  await button(page, "Confirm for 1 Pack").click();
  await notice.waitFor({ state: "detached" });
  await main.locator(".facts").getByText("Confirmed", { exact: true }).waitFor();
});

test("AC-U70 AC-U177 no detail is saved over unread news", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(ctx, "example-license");
  const page = await site.open(`/licenses/${id}`);
  const version = page.getByLabel("Version");
  await startEditing(page);
  await version.fill("2.0");
  const { editRevision: revision } = await getLicense(ctx, id);
  await editLicense(ctx, { licenseId: id, revision, details: { version: "3.0" } }, PAGES_ALLOWED);
  await page.clock.fastForward(POLL_MS);
  await button(page, "Show Changes").click();
  await newsOf(page, "Version").getByText("3.0").waitFor();
  await page.getByText("Now: 3.0").waitFor();
  assert.equal(await version.inputValue(), "2.0");
  const changes = noteChanges(page);
  await version.press("Enter");
  await settle(page);
  assert.deepEqual(changes, []);
  assert.ok(await button(page, "Save").isDisabled());
  await dismissNews(page).click();
  await button(page, "Save").click();
  await said(page, "Saved").waitFor();
  assert.equal((await getLicense(ctx, id)).version, "2.0");
});

test("AC-L6 AC-U31 saving a curated license opens its local copy", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  for (const name of ["Castle", "Forest"]) await propose(ctx, await addPack(ctx, name), mit);
  const page = await site.open(`/licenses/${mit}`);
  await pack(page, "Forest").check();
  await textField(page).fill("Half of a text");
  assert.equal(await page.getByText("local copy").count(), 0);
  await startEditing(page);
  await page.getByText("Saving makes a local copy, and the packs move to it.").waitFor();
  await answer(page, "AI Training", "No").click();
  await button(page, "Save").click();
  await heading(page, "MIT License (local copy)").waitFor();
  await page.getByText("The packs moved here.").waitFor();
  assert.ok(!page.url().endsWith(mit));
  await waitForAnswer(page, "AI Training", "No");
  await assertChecked(pack(page, "Forest"), true, "Chosen before");
  await assertChecked(pack(page, "Castle"), false, "Not chosen before");
  assert.equal(await textField(page).inputValue(), "Half of a text");
  const before = (await getLicense(ctx, mit)).terms.find((term) => term.key === "ai_training");
  assert.equal(before?.value, "unknown");

  // No pack has this one, so none moved.
  const unused = await site.open(`/licenses/${await licenseIdOf(ctx, "cc0-1.0")}`);
  await startEditing(unused);
  await unused.getByLabel("Name", { exact: true }).fill("Harbor License");
  await answer(unused, "AI Training", "No").click();
  await unused.getByText("Saving makes a local copy.").waitFor();
  await button(unused, "Save").click();
  await heading(unused, "Harbor License").waitFor();
  await unused.getByText("Local Copy", { exact: true }).waitFor();
  assert.equal(await news(unused).count(), 0);
  assert.equal(await unused.getByText("The packs moved here.").count(), 0);
});

test(
  "AC-L17 AC-U33 the copy is shown whole, and can be pasted where it is missing",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, await addPack(ctx, "Castle"), mit);
    const page = await site.open(`/licenses/${mit}`, { expected: [BAD_REQUEST] });
    const copy = section(page, "Copy");
    await copy.getByText("Copy Missing").waitFor();
    const missing = page
      .getByRole("list", { name: "Notices" })
      .getByRole("listitem")
      .filter({ has: page.getByRole("heading", { name: "License Copy Missing" }) });
    await missing.getByRole("button", { name: "Add Copy" }).click();
    await page.locator("textarea:focus").waitFor();
    const source = copy.getByRole("link", { name: "https://opensource.org/license/mit" });
    assert.equal(await source.getAttribute("rel"), "noreferrer");
    // No page may be read, and the reason says why.
    await button(page, "Check for Changes").click();
    await copy.getByRole("alert").getByText("LICENSE_FETCH=false").waitFor();

    const field = textField(page);
    const changes = noteChanges(page);
    await button(page, "Save Copy").click();
    await copy.getByRole("alert").getByText("Paste the text or choose a file").waitFor();
    const choose = (name: string, content: Buffer) =>
      page
        .getByLabel("Choose File")
        .setInputFiles({ name, mimeType: "text/plain", buffer: content });
    await choose("license.pdf", Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2, 0xff]));
    await copy.getByRole("alert").getByText("holds no plain text").waitFor();
    await choose("large.txt", Buffer.alloc(1024 * 1024 + 1, "a"));
    await copy.getByRole("alert").getByText("larger than 1 MiB").waitFor();
    assert.equal(await field.inputValue(), "");
    // Windows wrote text like this for a long time.
    await choose("old.txt", Buffer.from("\xa9 Example", "latin1"));
    await page.waitForFunction("document.querySelector('textarea').value === '© Example'");
    assert.deepEqual(changes, []);

    await field.fill(TERMS);
    await sourceField(page).fill(ADDRESS);
    await button(page, "Save Copy").click();
    await said(page, "Copy Saved").waitFor();
    const text = copy.getByRole("document", { name: "Copy" });
    assert.equal(await text.textContent(), TERMS);
    await copy.getByText("Added by Hand").waitFor();
    await copy.getByRole("link", { name: ADDRESS }).waitFor();
    assert.equal(await source.count(), 0, "The text is from another address.");
    assert.equal(await page.getByText("Copy Missing").count(), 0);
    assert.equal(await field.count(), 0);
    assert.equal(await news(page).count(), 0);

    await button(page, "Add Copy").click();
    await field.fill(TERMS);
    await button(page, "Save Copy").click();
    await copy.getByText("The newest copy has this text already.").waitFor();
    assert.equal((await getLicense(ctx, mit)).copies.length, 1);

    await addLicensed(site, "Harbor", { "docs/LICENSE.txt": TERMS });
    const own = await site.open(`/licenses/${await licenseIdOf(ctx, "example-license")}`);
    await section(own, "Copy").getByText("Pack File").waitFor();
    const file = section(own, "Copy").getByRole("link", { name: "docs/LICENSE.txt" });
    const [download] = await Promise.all([own.waitForEvent("download"), file.click()]);
    assert.equal(download.suggestedFilename(), "LICENSE.txt");
  },
);

test("AC-L15 markup in a copy is shown as text", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  const markup = `<img src="/x" onerror="window.broken = true"><script>window.broken = true</script><b>You may.</b>`;
  await insertCopy(ctx, mit, { text: "Old.", takenAt: "2025-01-01T00:00:00.000Z" });
  await insertCopy(ctx, mit, { text: markup, takenAt: "2026-01-01T00:00:00.000Z" });
  const page = await site.open(`/licenses/${mit}`);
  const text = page.getByRole("document", { name: "Copy" });
  await text.waitFor();
  assert.equal(await text.textContent(), markup);
  await button(page, "Compare with Previous").click();
  await page.getByRole("insertion").getByText("<b>You may.</b>").waitFor();
  assert.equal(await page.locator("main img, main b, main script").count(), 0);
  assert.equal(await page.evaluate("window.broken"), undefined);
});

test(
  "AC-L9 AC-L5 AC-U35 only chosen packs are confirmed, and the same license file chooses them",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`);
    const group = (name: string) => page.getByRole("region", { name });
    const names = async (name: string) => {
      const boxes = await group(name).getByRole("checkbox").all();
      return Promise.all(boxes.map((box) => box.getAttribute("aria-label")));
    };
    await pack(page, "Castle").waitFor();
    assert.deepEqual(await names("Same License File"), ["Castle", "Forest"]);
    assert.deepEqual(await names("Only Linked"), ["Harbor"]);
    assert.deepEqual(await names("Other License File"), ["Island"]);
    assert.deepEqual(await names("No Evidence"), ["Jungle"]);
    const selected = async () =>
      (
        await Promise.all(
          ["Castle", "Forest", "Harbor", "Island", "Jungle"].map(async (name) =>
            (await pack(page, name).isChecked()) ? [name] : [],
          ),
        )
      ).flat();
    assert.deepEqual(await selected(), ["Castle", "Forest"]);

    const files = group("Same License File").getByRole("listitem").filter({ hasText: "Forest" });
    await button(page, "readme.txt").first().waitFor();
    await files.getByRole("button", { name: "docs/LICENSE.txt" }).click();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      files.getByRole("link", { name: "Save File" }).click(),
    ]);
    assert.equal(download.suggestedFilename(), "LICENSE.txt");

    await button(page, "Confirm for 2 Packs").waitFor();
    await button(page, "Select None: Same License File").click();
    assert.deepEqual(await selected(), []);
    assert.ok(await button(page, "Confirm for 0 Packs").isDisabled());
    await pack(page, "Forest").focus();
    await page.keyboard.press("Space");
    await pack(page, "Harbor").check();
    await button(page, "Confirm for 2 Packs").click();
    await said(page, "Confirmed for 2 Packs").waitFor();
    assert.deepEqual(await statesOf(site, id), {
      Castle: "proposed",
      Forest: "confirmed",
      Harbor: "confirmed",
      Island: "proposed",
      Jungle: "proposed",
    });
    await pack(page, "Forest").waitFor({ state: "detached" });
    await page.getByText("5 Packs, 2 Confirmed").waitFor();
    assert.equal(await news(page).count(), 0);
    assert.deepEqual(await names("Same License File"), ["Castle"]);
  },
);

test(
  "AC-L18 AC-U32 a change by someone else is shown before anything is confirmed",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
    const changes = noteChanges(page);
    const path = `POST /licenses/${id}/confirmations`;
    await pack(page, "Castle").uncheck();
    await pack(page, "Jungle").check();
    await button(page, "Add Copy").click();
    await textField(page).fill("Half of a text");

    await editShown(ctx, id, { modification: { value: "no" } });
    await button(page, "Confirm for 2 Packs").click();
    await news(page).getByText("Nothing was confirmed").waitFor();
    await newsOf(page, "Changes").getByText("→ No").waitFor();
    await page.locator(".what-changed:focus").waitFor();
    await waitForAnswer(page, "Changes", "No");
    await assertChecked(pack(page, "Castle"), false, "Castle");
    await assertChecked(pack(page, "Jungle"), true, "Jungle");
    assert.equal(await textField(page).inputValue(), "Half of a text");
    assert.ok(!Object.values(await statesOf(site, id)).includes("confirmed"));
    await dismissNews(page).click();
    await news(page).waitFor({ state: "detached" });

    // Forest gets the license on one of its assets too, and Jungle gets another one.
    const forest = await packIdOf(site, "Forest");
    const asset = await ctx.db
      .selectFrom("assets")
      .select("name")
      .where("pack_id", "=", forest)
      .executeTakeFirstOrThrow();
    await propose(ctx, forest, id, [asset.name]);
    await assignLicense(
      ctx,
      [await packIdOf(site, "Jungle")],
      await licenseIdOf(ctx, "mit"),
      PAGES_ALLOWED,
    );
    await button(page, "Confirm for 2 Packs").click();
    await newsOf(page, "Removed Packs").getByText("Jungle").waitFor();
    await newsOf(page, "Evidence or Assets Changed").getByText("Forest").waitFor();
    await assertChecked(pack(page, "Forest"), false, "It changed.");
    assert.equal(await pack(page, "Jungle").count(), 0);
    await dismissNews(page).click();
    await assertChecked(pack(page, "Forest"), false, "Still, after the news was read.");
    assert.deepEqual(changes, [path, path], "Nothing is sent again by itself.");

    await pack(page, "Forest").check();
    await button(page, "Confirm for 1 Pack").click();
    await said(page, "Confirmed for 1 Pack").waitFor();
    assert.equal((await statesOf(site, id)).Forest, "confirmed");
  },
);

test("AC-L21 AC-U32 typed terms are still there after a refusal", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(ctx, "example-license");
  const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
  const changes = noteChanges(page);
  await startEditing(page);
  await answer(page, "AI Training", "No").click();
  await page.getByLabel("Note on AI Training").fill("Section 3.");
  await answer(page, "Changes", "Yes").click();
  await editShown(ctx, id, {
    modification: { value: "no" },
    seat_limited: { value: "yes", note: "Two people." },
  });
  await button(page, "Save").click();
  await news(page).getByText("Nothing was saved").waitFor();
  await newsOf(page, "Changes").getByText("→ No").waitFor();
  await newsOf(page, "Seat Limit").getByText("→ Yes").waitFor();
  await assertChecked(answer(page, "AI Training", "No"), true, "Typed");
  await assertChecked(answer(page, "Changes", "Yes"), true, "Typed over a newer answer");
  await assertChecked(answer(page, "Seat Limit", "Yes"), true, "New");
  assert.equal(await page.getByLabel("Note on AI Training").inputValue(), "Section 3.");
  assert.deepEqual(changes, [`PATCH /licenses/${id}`]);

  await dismissNews(page).click();
  await button(page, "Save").click();
  await said(page, "Saved").waitFor();
  const { terms } = await getLicense(ctx, id);
  const savedValue = (key: string) => terms.find((term) => term.key === key)?.value;
  assert.deepEqual(["ai_training", "modification", "seat_limited"].map(savedValue), [
    "no",
    "yes",
    "yes",
  ]);
});

test(
  "AC-U18 a license text that was typed is still there after a login",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
    const mit = await licenseIdOf(site.ctx, "mit");
    const page = await site.open(`/licenses/${mit}`, { expected: [REFUSED] });
    const login = loginOf(page);
    await logIn(page);
    const field = textField(page);
    await field.fill("Half of");
    await startEditing(page);
    await answer(page, "AI Training", "No").click();
    await field.focus();
    await page.keyboard.press("End");
    await page.context().clearCookies();
    await page.clock.fastForward(POLL_MS);
    await login.getByText("Your session has ended.").waitFor();
    assert.equal(await field.inputValue(), "Half of");
    await logIn(page);
    // A person goes on typing where they were.
    await page.locator(".add-copy textarea:focus").waitFor();
    await page.keyboard.type(" a text");
    assert.equal(await field.inputValue(), "Half of a text");
    await assertChecked(answer(page, "AI Training", "No"), true, "The answer");

    // The same when it is the request itself that finds out.
    const changes = noteChanges(page);
    // What the page reads after the login must not be what finds out.
    await settle(page);
    await page.context().clearCookies();
    await button(page, "Save Copy").click();
    await login.waitFor();
    await logIn(page);
    assert.equal(await field.inputValue(), "Half of a text");
    await page.getByText("Your session had ended, so nothing was sent.").waitFor();
    assert.deepEqual(changes, [`POST /licenses/${mit}/copies`, "POST /login"]);
    assert.equal((await getLicense(site.ctx, mit)).copies.length, 0);
    await button(page, "Save Copy").click();
    await said(page, "Copy Saved").waitFor();
    assert.equal((await getLicense(site.ctx, mit)).copies[0]?.text, "Half of a text");
  },
);

test(
  "AC-U34 a check says what came of it and shows the lines that changed",
  TEST_TIMEOUT,
  async (t) => {
    let answerNow: () => string | Error = () => "First terms.";
    let gate = deferred();
    gate.resolve();
    const reader = fakeReader(() => answerNow());
    const site = await openSite(t, {
      readPage: async (url, signal) => {
        await gate.promise;
        return reader.readPage(url, signal);
      },
    });
    const { ctx } = site;
    await addLicensed(site, "Castle", {});
    const id = await licenseIdOf(ctx, "example-license");
    const page = await site.open(`/licenses/${id}`);
    const copy = section(page, "Copy");
    const check = button(page, "Check for Changes");
    const text = copy.getByRole("document", { name: "Copy" });
    // The first visit came with the import. It may still run.
    await page.clock.fastForward(POLL_MS);
    await copy.getByRole("status").getByText("New Copy", { exact: true }).waitFor();

    const visit = async (found: string | Error, result: string, reason?: string) => {
      answerNow = () => found;
      gate = deferred();
      await check.click();
      await copy.getByText("Checking…").waitFor();
      assert.ok(await check.isDisabled());
      gate.resolve();
      // It ends a moment later, so the page may have to ask more than once.
      const line = copy.getByRole("status").getByText(result, { exact: true });
      for (let tries = 0; tries < 20 && (await line.count()) === 0; tries += 1) {
        await Promise.all([
          page.waitForResponse("**/api/v1/activity"),
          page.clock.fastForward(POLL_MS),
        ]);
      }
      await line.waitFor();
      if (reason !== undefined) await copy.getByText(reason).waitFor();
      assert.ok(await check.isEnabled());
    };
    await visit("First terms.", "Same Text");
    assert.equal(await copy.getByRole("insertion").count(), 0);
    await visit(new PageRefusedError("It says no."), "Refused", "It says no.");
    await visit("Second terms.", "New Copy");
    assert.match((await text.textContent()) ?? "", /Second terms\./);
    assert.deepEqual(await copy.getByRole("deletion").allTextContents(), ["First terms."]);
    assert.deepEqual(await copy.getByRole("insertion").allTextContents(), ["Second terms."]);

    const older = copy.getByRole("combobox", { name: "Copy" });
    await older.selectOption({ index: 1 });
    assert.match((await text.textContent()) ?? "", /First terms\./);
    assert.equal(await copy.getByRole("insertion").count(), 0, "Nothing is older than this one.");
  },
);

test("AC-U33 a typed text stays when a copy comes from elsewhere", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const mit = await licenseIdOf(site.ctx, "mit");
  const page = await site.open(`/licenses/${mit}`);
  const field = textField(page);
  await field.fill("Half of a text");
  await savePersonCopy(site.ctx, { licenseId: mit, text: TERMS });
  await page.clock.fastForward(POLL_MS);
  await button(page, "Show Changes").click();
  await newsOf(page, "Copy").getByText("New Copy").waitFor();
  assert.equal(await page.getByRole("document", { name: "Copy" }).textContent(), TERMS);
  assert.equal(await field.inputValue(), "Half of a text");
  // Looking at another page in between loses nothing either.
  await goToList(page);
  await page.goBack();
  assert.equal(await field.inputValue(), "Half of a text");
});

test("AC-U151 what is typed while a copy is saved stays", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const mit = await licenseIdOf(site.ctx, "mit");
  const page = await site.open(`/licenses/${mit}`);
  const text = textField(page);
  const address = sourceField(page);
  const saved = said(page, "Copy Saved");
  const copy = page.getByRole("document", { name: "Copy" });
  await text.fill("First half.");
  await address.fill(ADDRESS);
  const isAsked = deferred();
  const gate = deferred();
  await page.route("**/copies", async (route) => {
    isAsked.resolve();
    await gate.promise;
    await route.continue();
  });
  await button(page, "Save Copy").click();
  await isAsked.promise;
  await text.press("ControlOrMeta+End");
  await text.pressSequentially(" Second half.");
  gate.resolve();
  await saved.waitFor();
  await copy.getByText("First half.", { exact: true }).waitFor();
  assert.equal(await text.inputValue(), "First half. Second half.");
  assert.equal(await address.inputValue(), ADDRESS);

  // Nothing is typed meanwhile, so the fields are empty afterwards.
  await button(page, "Save Copy").click();
  await copy.getByText("First half. Second half.", { exact: true }).waitFor();
  await button(page, "Add Copy").click();
  assert.deepEqual([await text.inputValue(), await address.inputValue()], ["", ""]);
});

test("names of any kind stay text and inside the page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const long = "M".repeat(300);
  const names = [`${long}`, "<b>Forest</b>", "\u202eליער"];
  const { ctx } = site;
  const page = await site.open("/licenses", { viewport: { width: 390, height: 800 } });
  const assertFits = async (where: string) => {
    const [width, shown] = (await page.evaluate(
      "[document.querySelector('main').scrollWidth, document.querySelector('main').clientWidth]",
    )) as [number, number];
    assert.ok(width <= shown, `${where} is ${width} wide in ${shown}.`);
  };
  await button(page, "Add License").click();
  await page.getByLabel("Name").fill(long);
  await page.getByLabel("Source").fill(`https://license.example/${"a".repeat(1000)}`);
  await button(page, "Add License").click();
  await heading(page, long).waitFor();
  const id = page.url().replace(/.*\//, "");
  for (const name of names) await propose(ctx, await addPack(ctx, name), id);
  await insertCopy(ctx, id, { text: "x".repeat(5000), takenAt: "2026-01-01T00:00:00.000Z" });
  await page.reload();
  for (const name of names) await pack(page, name).waitFor();
  assert.equal(await page.locator("main b").count(), 0);
  await assertFits("The page of a license");
  await goToList(page);
  await page.getByRole("heading", { name: long }).waitFor();
  await assertFits("The list");
});

test(
  "AC-U34 a check shows what is different also when there was no copy at first",
  TEST_TIMEOUT,
  async (t) => {
    const reader = fakeReader(() => "Terms of the page.");
    const site = await openSite(t, { readPage: reader.readPage });
    const { ctx } = site;
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, await addPack(ctx, "Castle"), mit);
    const page = await site.open(`/licenses/${mit}`);
    const copy = section(page, "Copy");
    await textField(page).fill("Typed terms.");
    await button(page, "Save Copy").click();
    await copy.getByRole("document", { name: "Copy" }).waitFor();
    await said(page, "Copy Saved").waitFor();
    await copy.getByText("Added by Hand", { exact: true }).first().waitFor();
    assert.equal(await copy.getByRole("link").count(), 0, "AC-U76 It has no address.");

    await button(page, "Check for Changes").click();
    const added = copy.getByRole("insertion");
    for (let tries = 0; tries < 20 && (await added.count()) === 0; tries += 1) {
      await Promise.all([
        page.waitForResponse("**/api/v1/activity"),
        page.clock.fastForward(POLL_MS),
      ]);
    }
    assert.match((await added.allTextContents()).join(), /Terms of the page\./);
    assert.deepEqual(await copy.getByRole("deletion").allTextContents(), ["Typed terms."]);
    assert.equal(await said(page, "Copy Saved").count(), 0);
    await copy.getByRole("link", { name: "https://opensource.org/license/mit" }).waitFor();
    // Reading the news does not take the comparison away.
    await dismissNews(page).click();
    assert.equal(await added.count(), 1);
  },
);

test("AC-U74 a license file is read in place as plain text", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const markup = `<b>You may.</b> <script>window.broken = true</script> \u202eyam uoY`;
  await addLicensed(site, "Castle", {
    "LICENSE.html": markup,
    "README.md": Buffer.from([0x52, 0, 1, 2]).toString("latin1"),
    "license.pdf": "%PDF",
    "readme.txt": "a".repeat(1024 * 1024 + 1),
  });
  const page = await site.open(`/licenses/${await licenseIdOf(site.ctx, "example-license")}`);
  const packs = section(page, "Packs");
  const read = packs.getByRole("button", { name: "LICENSE.html" });
  await read.focus();
  await page.keyboard.press("Enter");
  const text = packs.getByRole("document", { name: "LICENSE.html" });
  await text.waitFor();
  assert.equal(
    await text.textContent(),
    "<b>You may.</b> <script>window.broken = true</script> [U+202E]yam uoY",
  );
  assert.equal(await page.locator("main b, main script").count(), 0);
  assert.equal(await page.evaluate("window.broken"), undefined);
  await packs.getByRole("button", { name: "README.md" }).click();
  await packs.getByText("This file holds no plain text.").waitFor();
  assert.equal(await text.count(), 0, "One of them is open.");
  // Too large, or for another program.
  for (const name of ["readme.txt", "license.pdf"]) {
    await packs.getByRole("link", { name }).waitFor();
    assert.equal(await packs.getByRole("button", { name }).count(), 0, name);
  }
  await read.click();
  await text.waitFor();
  await read.click();
  await text.waitFor({ state: "detached" });
});

test("AC-U75 hidden changes of direction are visible in every text", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  await insertCopy(ctx, mit, { text: "You may.", takenAt: "2025-01-01T00:00:00.000Z" });
  const text = "You may \u202eton\u202c.";
  await insertCopy(ctx, mit, { text, takenAt: "2026-01-01T00:00:00.000Z" });
  const page = await site.open(`/licenses/${mit}`);
  const marked = "You may [U+202E]ton[U+202C].";
  const copy = page.getByRole("document", { name: "Copy" });
  await copy.waitFor();
  assert.equal(await copy.textContent(), marked);
  await page.getByText("Characters that turn the direction of text").waitFor();
  await button(page, "Compare with Previous").click();
  assert.deepEqual(await page.getByRole("insertion").allTextContents(), [marked]);
});

test("AC-U77 an answer does not take a person back", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const mit = await licenseIdOf(site.ctx, "mit");
  await propose(site.ctx, await addPack(site.ctx, "Castle"), mit);
  const page = await site.open("/licenses");
  const leaveWhile = async (method: string, path: RegExp, click: () => Promise<void>) => {
    const isAsked = deferred();
    const gate = deferred();
    await page.route(path, async (route) => {
      if (route.request().method() !== method) return route.fallback();
      isAsked.resolve();
      await gate.promise;
      await route.continue();
    });
    await click();
    await isAsked.promise;
    await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
    await heading(page, "Settings").waitFor();
    const answered = page.waitForResponse((response) => path.test(response.url()));
    gate.resolve();
    await (await answered).finished();
    await settle(page);
    assert.match(page.url(), /\/settings$/);
    await page.unroute(path);
  };
  await button(page, "Add License").click();
  await page.getByLabel("Name").fill("Harbor License");
  await leaveWhile("POST", /\/api\/v1\/licenses$/, () => button(page, "Add License").click());

  await page.goBack();
  await licenseRow(page, "MIT License").click();
  await startEditing(page);
  await answer(page, "AI Training", "No").click();
  await leaveWhile("PATCH", /\/licenses\/[^/]+$/, () => button(page, "Save").click());
  // What was saved is there, and what was chosen came along.
  await page.getByRole("navigation").getByRole("link", { name: "Licenses" }).click();
  await licenseRow(page, "MIT License (local copy)").click();
  await waitForAnswer(page, "AI Training", "No");
  assert.equal(await news(page).count(), 0);
});

test("AC-U78 the question of a term can be read without a pointer", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open(`/licenses/${await licenseIdOf(site.ctx, "mit")}`);
  const question = "Can it be used to train AI models?";
  await term(page, "AI Training").getByText(question).waitFor();
  await startEditing(page);
  const group = page.getByRole("radiogroup", { name: "AI Training", exact: true });
  const described = (await group.getAttribute("aria-describedby")) ?? "";
  assert.equal(await page.locator(`[id="${described}"]`).textContent(), question);
});

test("AC-U79 times are in the language of the browser on both pages", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  await insertCopy(ctx, mit, { text: "You may.", takenAt: "2026-01-02T13:05:00.000Z" });
  await site.add("Castle.zip", { "oak.dat": "oak" });
  const options = { locale: "de-DE", timezoneId: "UTC" };
  const page = await site.open(`/licenses/${mit}`, options);
  await section(page, "Copy").getByText("02.01.2026, 13:05", { exact: true }).waitFor();
  await page.getByRole("navigation").getByRole("link", { name: "Inbox" }).click();
  const time = section(page, "Recent Activity").getByRole("time").first();
  await time.waitFor();
  assert.match((await time.textContent()) ?? "", /^\d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/);
});
