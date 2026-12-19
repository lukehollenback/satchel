import assert from "node:assert/strict";
import { test } from "node:test";

import { PageRefusedError } from "../../src/licenses/read-page.ts";
import { assignLicense, getLicense, savePersonCopy } from "../../src/query/license-admin.ts";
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
  heading,
  news,
  noteChanges,
  pack,
  packIdOf,
  section,
  settle,
  statesOf,
  TERMS,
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
    const row = (name: string) =>
      page
        .getByRole("main")
        .getByRole("listitem")
        .filter({ has: page.getByRole("heading", { name, exact: true }) });
    const open = row("MIT License");
    await open.getByText("2 packs, 1 of them confirmed").waitFor();
    await open.getByText("Not confirmed").waitFor();
    await open.getByText("Copy missing").waitFor();
    assert.deepEqual(await open.getByRole("term").allTextContents(), [
      "Allows Commercial Use",
      "Requires Attribution",
      "Allows AI Training",
    ]);
    assert.deepEqual(await open.getByRole("definition").allTextContents(), [
      "Yes",
      "Yes",
      "Not stated",
    ]);
    await row("CC0 1.0").getByText("1 pack", { exact: true }).waitFor();
    await row("CC0 1.0").getByText("Confirmed", { exact: true }).waitFor();
    assert.equal(await row("CC0 1.0").getByText("Copy missing").count(), 0);
    const unused = row("CC BY 4.0");
    await unused.getByText("No pack has it").waitFor();
    assert.equal(await unused.getByText("Not confirmed").count(), 0);

    await button(page, "Add License").click();
    await page.locator("input[name=name]:focus").waitFor();
    await page.keyboard.type("MIT License");
    await page.getByLabel("Address").fill(ADDRESS);
    await page.keyboard.press("Enter");
    await page.getByRole("alert").getByText("Choose another name.").waitFor();
    assert.equal(await page.getByLabel("Address").inputValue(), ADDRESS);
    await page.getByLabel("Name").fill("Harbor License");
    await button(page, "Add License").click();
    await heading(page, "Harbor License").waitFor();
    await page.getByRole("link", { name: "Open the Original" }).waitFor();
    await page.getByRole("link", { name: "Back to Licenses" }).click();
    await row("Harbor License").getByRole("link", { name: "Open License" }).click();
    await heading(page, "Harbor License").waitFor();
  },
);

test("AC-L16 AC-U31 terms are shown in words and saved together", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(site.ctx, "example-license");
  const page = await site.open(`/licenses/${id}`);
  const changes = noteChanges(page);
  const allows = section(page, "What It Allows");
  await allows.getByRole("radiogroup").first().waitFor();
  assert.equal(await allows.getByRole("radiogroup").count(), 10);
  const commercial = allows.getByRole("listitem").filter({ hasText: "Allows Commercial Use" });
  await assertChecked(answer(page, "Allows Commercial Use", "Yes"), true, "Yes");
  await commercial.getByText("Section 1.").waitFor();
  await commercial.getByText("You may use it in any game.").waitFor();
  await assertChecked(answer(page, "Allows Resale as Assets", "No"), true, "No");
  await assertChecked(answer(page, "Allows AI Training", "Not stated"), true, "Not stated");
  await allows.getByText("not legal advice").waitFor();

  const confirm = button(page, "Confirm for 1 Pack");
  await confirm.waitFor();
  // The keyboard changes an answer as it does in any group.
  await answer(page, "Allows AI Training", "Not stated").focus();
  await page.keyboard.press("ArrowLeft");
  await assertChecked(answer(page, "Allows AI Training", "No"), true, "Changed");
  await button(page, "Add Note to Allows AI Training").click();
  await page.keyboard.type("Section 3.");
  await answer(page, "Allows Commercial Use", "Not stated").click();
  await page.getByText("2 answers are not saved.").waitFor();
  assert.ok(await confirm.isDisabled(), "A confirmation is for the saved answers.");
  assert.deepEqual(changes, []);

  await button(page, "Save Terms").click();
  await page.getByText("The terms are saved.").waitFor();
  await waitUntilActive(confirm);
  assert.deepEqual(changes, [`PATCH /licenses/${id}/terms`]);
  assert.equal(await news(page).count(), 0, "What a person did is no news.");
  const { terms } = await getLicense(site.ctx, id);
  const saved = (key: string) => {
    const term = terms.find((each) => each.key === key);
    return [term?.value, term?.note, term?.sourceText];
  };
  assert.deepEqual(saved("ai_training"), ["no", "Section 3.", null]);
  assert.deepEqual(saved("commercial_use"), ["unknown", "Section 1.", null]);

  await answer(page, "Allows Changes", "Yes").click();
  await button(page, "Discard Changes").click();
  await assertChecked(answer(page, "Allows Changes", "Not stated"), true, "Discarded");
  await waitUntilActive(confirm);
});

test("AC-L6 AC-U31 saving a curated license opens its local copy", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const mit = await licenseIdOf(ctx, "mit");
  for (const name of ["Castle", "Forest"]) await propose(ctx, await addPack(ctx, name), mit);
  const page = await site.open(`/licenses/${mit}`);
  await pack(page, "Forest").check();
  await page.getByLabel("License text").fill("Half of a text");
  assert.equal(await page.getByText("local copy").count(), 0);
  await answer(page, "Allows AI Training", "No").click();
  await page.getByText("local copy").waitFor();
  await button(page, "Save Terms").click();
  await heading(page, "MIT License (local copy)").waitFor();
  await page.getByText("your own copy of MIT License").waitFor();
  assert.ok(!page.url().endsWith(mit));
  await assertChecked(answer(page, "Allows AI Training", "No"), true, "Saved");
  await assertChecked(pack(page, "Forest"), true, "Chosen before");
  await assertChecked(pack(page, "Castle"), false, "Not chosen before");
  assert.equal(await page.getByLabel("License text").inputValue(), "Half of a text");
  const before = (await getLicense(ctx, mit)).terms.find((term) => term.key === "ai_training");
  assert.equal(before?.value, "unknown");

  // No pack has this one, so none moved.
  const unused = await site.open(`/licenses/${await licenseIdOf(ctx, "cc0-1.0")}`);
  await answer(unused, "Allows AI Training", "No").click();
  await unused.getByText("Saving makes a local copy").waitFor();
  assert.equal(await unused.getByText("its packs").count(), 0);
  await button(unused, "Save Terms").click();
  await unused.getByText("This is your own copy of CC0 1.0.").waitFor();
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
    await copy.getByText("Copy missing").waitFor();
    assert.equal(await page.getByText("Copy missing").count(), 2, "Also beside the state.");
    const source = copy.getByRole("link", { name: "https://opensource.org/license/mit" });
    assert.equal(await source.getAttribute("rel"), "noreferrer");
    // No page may be read, and the reason says why.
    await button(page, "Check for Changes").click();
    await copy.getByRole("alert").getByText("LICENSE_FETCH=false").waitFor();

    const field = page.getByLabel("License text");
    const changes = noteChanges(page);
    await button(page, "Save Copy").click();
    await copy.getByRole("alert").getByText("Paste the text or choose a file").waitFor();
    const choose = (name: string, content: Buffer) =>
      page
        .getByLabel("Choose a File")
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
    await page.getByLabel("Address of This Text").fill(ADDRESS);
    await button(page, "Save Copy").click();
    await copy.getByText("The copy is saved.").waitFor();
    const text = copy.getByRole("document", { name: "Copy" });
    assert.equal(await text.textContent(), TERMS);
    await copy.getByText(/^Added by hand on /).waitFor();
    await copy.getByRole("link", { name: ADDRESS }).waitFor();
    assert.equal(await source.count(), 0, "The text is from another address.");
    assert.equal(await page.getByText("Copy missing").count(), 0);
    assert.equal(await field.count(), 0);
    assert.equal(await news(page).count(), 0);

    await button(page, "Add Another Text").click();
    await field.fill(TERMS);
    await button(page, "Save Copy").click();
    await copy.getByText("The newest copy has this text already, so nothing was added.").waitFor();
    assert.equal((await getLicense(ctx, mit)).copies.length, 1);

    await addLicensed(site, "Harbor", { "docs/LICENSE.txt": TERMS });
    const own = await site.open(`/licenses/${await licenseIdOf(ctx, "example-license")}`);
    await section(own, "Copy")
      .getByText(/^Saved from a file of a pack on /)
      .waitFor();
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
  await button(page, "Compare With the Copy Before").click();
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
    assert.deepEqual(await names("The Same License File"), ["Castle", "Forest"]);
    assert.deepEqual(await names("Only Mentioned"), ["Harbor"]);
    assert.deepEqual(await names("Another License File"), ["Island"]);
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

    const files = group("The Same License File")
      .getByRole("listitem")
      .filter({ hasText: "Forest" });
    await button(page, "readme.txt").first().waitFor();
    await files.getByRole("button", { name: "docs/LICENSE.txt" }).click();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      files.getByRole("link", { name: "Save File" }).click(),
    ]);
    assert.equal(download.suggestedFilename(), "LICENSE.txt");

    await button(page, "Confirm for 2 Packs").waitFor();
    await button(page, "Select None: The Same License File").click();
    assert.deepEqual(await selected(), []);
    assert.ok(await button(page, "Confirm for 0 Packs").isDisabled());
    await pack(page, "Forest").focus();
    await page.keyboard.press("Space");
    await pack(page, "Harbor").check();
    await button(page, "Confirm for 2 Packs").click();
    await page.getByText("Confirmed for 2 packs.").waitFor();
    assert.deepEqual(await statesOf(site, id), {
      Castle: "proposed",
      Forest: "confirmed",
      Harbor: "confirmed",
      Island: "proposed",
      Jungle: "proposed",
    });
    await pack(page, "Forest").waitFor({ state: "detached" });
    await page.getByText("5 packs have this license, 2 of them confirmed.").waitFor();
    assert.equal(await news(page).count(), 0);
    assert.deepEqual(await names("The Same License File"), ["Castle"]);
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
    await button(page, "Add Another Text").click();
    await page.getByLabel("License text").fill("Half of a text");

    await editShown(ctx, id, { modification: { value: "no" } });
    await button(page, "Confirm for 2 Packs").click();
    await news(page).getByText("Nothing was confirmed").waitFor();
    await news(page).getByText("Allows Changes is No now.").waitFor();
    await page.locator(".what-changed:focus").waitFor();
    await assertChecked(answer(page, "Allows Changes", "No"), true, "The new state");
    await assertChecked(pack(page, "Castle"), false, "Castle");
    await assertChecked(pack(page, "Jungle"), true, "Jungle");
    assert.equal(await page.getByLabel("License text").inputValue(), "Half of a text");
    assert.ok(!Object.values(await statesOf(site, id)).includes("confirmed"));
    await button(page, "Dismiss").click();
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
    await news(page).getByText("does not have the license any more").waitFor();
    await news(page)
      .getByRole("listitem")
      .filter({ hasText: "not selected" })
      .getByText("Forest")
      .waitFor();
    await assertChecked(pack(page, "Forest"), false, "It changed.");
    assert.equal(await pack(page, "Jungle").count(), 0);
    await button(page, "Dismiss").click();
    await assertChecked(pack(page, "Forest"), false, "Still, after the news was read.");
    assert.deepEqual(changes, [path, path], "Nothing is sent again by itself.");

    await pack(page, "Forest").check();
    await button(page, "Confirm for 1 Pack").click();
    await page.getByText("Confirmed for 1 pack.").waitFor();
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
  await answer(page, "Allows AI Training", "No").click();
  await button(page, "Add Note to Allows AI Training").click();
  await page.keyboard.type("Section 3.");
  await answer(page, "Allows Changes", "Yes").click();
  await editShown(ctx, id, {
    modification: { value: "no" },
    seat_limited: { value: "yes", note: "Two people." },
  });
  await button(page, "Save Terms").click();
  await news(page).getByText("nothing was saved").waitFor();
  await news(page).getByText("Allows Changes is No now.").waitFor();
  await news(page).getByText("Limited per Person is Yes now.").waitFor();
  await assertChecked(answer(page, "Allows AI Training", "No"), true, "Typed");
  await assertChecked(answer(page, "Allows Changes", "Yes"), true, "Typed over a newer answer");
  await assertChecked(answer(page, "Limited per Person", "Yes"), true, "New");
  assert.equal(await page.getByLabel("Note on Allows AI Training").inputValue(), "Section 3.");
  assert.deepEqual(changes, [`PATCH /licenses/${id}/terms`]);

  await button(page, "Dismiss").click();
  await button(page, "Save Terms").click();
  await page.getByText("The terms are saved.").waitFor();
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
    const login = page.getByRole("dialog", { name: "Log In" });
    const logIn = async () => {
      await page.getByLabel("Password").fill(PASSWORD);
      await button(page, "Log In").click();
      await login.waitFor({ state: "hidden" });
    };
    await logIn();
    const field = page.locator("textarea");
    await field.fill("Half of");
    await answer(page, "Allows AI Training", "No").click();
    await field.focus();
    await page.keyboard.press("End");
    await page.context().clearCookies();
    await page.clock.fastForward(POLL_MS);
    await login.getByText("Your session has ended.").waitFor();
    assert.equal(await field.inputValue(), "Half of");
    await logIn();
    // A person goes on typing where they were.
    await page.locator("textarea:focus").waitFor();
    await page.keyboard.type(" a text");
    assert.equal(await field.inputValue(), "Half of a text");
    await assertChecked(answer(page, "Allows AI Training", "No"), true, "The answer");

    // The same when it is the request itself that finds out.
    const changes = noteChanges(page);
    // What the page reads after the login must not be what finds out.
    await settle(page);
    await page.context().clearCookies();
    await button(page, "Save Copy").click();
    await login.waitFor();
    await logIn();
    assert.equal(await field.inputValue(), "Half of a text");
    await page.getByText("Your session had ended, so nothing was sent.").waitFor();
    assert.deepEqual(changes, [`POST /licenses/${mit}/copies`, "POST /login"]);
    assert.equal((await getLicense(site.ctx, mit)).copies.length, 0);
    await button(page, "Save Copy").click();
    await page.getByText("The copy is saved.").waitFor();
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
    await copy.getByText(/^Last checked on .* A new copy was saved\./).waitFor();

    const visit = async (answer: string | Error, result: RegExp) => {
      answerNow = () => answer;
      gate = deferred();
      await check.click();
      await copy.getByText("Checking…").waitFor();
      assert.ok(await check.isDisabled());
      gate.resolve();
      // It ends a moment later, so the page may have to ask more than once.
      const line = copy.getByText(result);
      for (let tries = 0; tries < 20 && (await line.count()) === 0; tries += 1) {
        await Promise.all([
          page.waitForResponse("**/api/v1/activity"),
          page.clock.fastForward(POLL_MS),
        ]);
      }
      await line.waitFor();
      assert.ok(await check.isEnabled());
    };
    await visit("First terms.", /The text is the same as that of the newest copy\./);
    assert.equal(await copy.getByRole("insertion").count(), 0);
    await visit(new PageRefusedError("It says no."), /The site refused\. It says no\./);
    await visit("Second terms.", /A new copy was saved\./);
    assert.match((await text.textContent()) ?? "", /Second terms\./);
    assert.deepEqual(await copy.getByRole("deletion").allTextContents(), ["First terms."]);
    assert.deepEqual(await copy.getByRole("insertion").allTextContents(), ["Second terms."]);

    const older = copy.getByLabel("Show the Copy of");
    await older.selectOption({ index: 1 });
    assert.match((await text.textContent()) ?? "", /First terms\./);
    assert.equal(await copy.getByRole("insertion").count(), 0, "Nothing is older than this one.");
  },
);

test("AC-U33 a typed text stays when a copy comes from elsewhere", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const mit = await licenseIdOf(site.ctx, "mit");
  const page = await site.open(`/licenses/${mit}`);
  const field = page.getByLabel("License text");
  await field.fill("Half of a text");
  await savePersonCopy(site.ctx, { licenseId: mit, text: TERMS });
  await page.clock.fastForward(POLL_MS);
  await button(page, "Show Changes").click();
  await news(page).getByText("There is a copy of its text now.").waitFor();
  assert.equal(await page.getByRole("document", { name: "Copy" }).textContent(), TERMS);
  assert.equal(await field.inputValue(), "Half of a text");
  // Looking at another page in between loses nothing either.
  await page.getByRole("link", { name: "Back to Licenses" }).click();
  await heading(page, "Licenses").waitFor();
  await page.goBack();
  assert.equal(await field.inputValue(), "Half of a text");
});

test("AC-U151 what is typed while a copy is saved stays", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const mit = await licenseIdOf(site.ctx, "mit");
  const page = await site.open(`/licenses/${mit}`);
  const text = page.getByLabel("License text");
  const address = page.getByLabel("Address of This Text");
  const saved = section(page, "Copy").getByText("The copy is saved.");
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
  await button(page, "Add Another Text").click();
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
  await page.getByLabel("Address").fill(`https://license.example/${"a".repeat(1000)}`);
  await button(page, "Add License").click();
  await heading(page, long).waitFor();
  const id = page.url().replace(/.*\//, "");
  for (const name of names) await propose(ctx, await addPack(ctx, name), id);
  await insertCopy(ctx, id, { text: "x".repeat(5000), takenAt: "2026-01-01T00:00:00.000Z" });
  await page.reload();
  for (const name of names) await pack(page, name).waitFor();
  assert.equal(await page.locator("main b").count(), 0);
  await assertFits("The page of a license");
  await page.getByRole("link", { name: "Back to Licenses" }).click();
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
    await page.getByLabel("License text").fill("Typed terms.");
    await button(page, "Save Copy").click();
    await copy.getByRole("document", { name: "Copy" }).waitFor();
    await copy.getByText("The copy is saved.").waitFor();
    await copy.getByText("Added by hand", { exact: true }).waitFor();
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
    assert.equal(await copy.getByText("The copy is saved.").count(), 0);
    await copy.getByRole("link", { name: "https://opensource.org/license/mit" }).waitFor();
    // Reading the news does not take the comparison away.
    await button(page, "Dismiss").click();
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
  await page.getByText("characters that change its direction").waitFor();
  await button(page, "Compare With the Copy Before").click();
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
  await page
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name: "MIT License", exact: true }) })
    .getByRole("link")
    .click();
  await answer(page, "Allows AI Training", "No").click();
  await leaveWhile("PATCH", /\/terms$/, () => button(page, "Save Terms").click());
  // What was saved is there, and what was chosen came along.
  await page.getByRole("navigation").getByRole("link", { name: "Licenses" }).click();
  await page
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name: "MIT License (local copy)" }) })
    .getByRole("link")
    .click();
  await assertChecked(answer(page, "Allows AI Training", "No"), true, "Saved");
  assert.equal(await news(page).count(), 0);
});

test("AC-U78 the question of a term can be read without a pointer", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open(`/licenses/${await licenseIdOf(site.ctx, "mit")}`);
  const question = "Can it be used to train AI models?";
  await page.getByText(question).waitFor();
  const group = page.getByRole("radiogroup", { name: "Allows AI Training", exact: true });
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
  await page.getByText("Added by hand on 02.01.2026, 13:05.").waitFor();
  await page.getByRole("navigation").getByRole("link", { name: "Inbox" }).click();
  const time = section(page, "Recent Activity").getByRole("time").first();
  await time.waitFor();
  assert.match((await time.textContent()) ?? "", /^\d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/);
});
