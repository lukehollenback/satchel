import assert from "node:assert/strict";
import { test } from "node:test";

import type { Page } from "playwright-core";

import { assignLicense, getLicense, savePersonCopy } from "../../src/query/license-admin.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { drawn, logOut, NO_PREVIEW, untilFocused } from "../support/library-page.ts";
import { fakeReader } from "../support/license-copies.ts";
import {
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
  newsLines,
  newsOf,
  noteChanges,
  pack,
  packIdOf,
  placeOf,
  said,
  section,
  settle,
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

// Nothing is confirmed that a person did not mean to confirm (spec §11).

const TEST_TIMEOUT = { timeout: 60_000 };
const POLL_MS = 5000;
const CONFLICT = /409 \(Conflict\)/;
const PASSWORD = "correct horse";
const REFUSED = /401 \(Unauthorized\)/;
const FAILED = /500 \(Internal Server Error\)/;
const NO_ANSWER = /net::ERR_FAILED/;
const WIDTHS = [1280, 390] as const;

const confirmButton = (page: Page) => button(page, /^Confirm for /);
const reason = (page: Page) => page.locator(".license-bar");

/** Lets the page find out what others did, and shows it. */
async function showChanges(page: Page): Promise<void> {
  await page.clock.fastForward(POLL_MS);
  await button(page, "Show Changes").click();
  await button(page, "Show Changes").waitFor({ state: "detached" });
}

async function lookElsewhere(page: Page, name = "Example License"): Promise<void> {
  await goToList(page);
  await page.goBack();
  await heading(page, name).waitFor();
}

/** Gives one asset of the pack the license too, so that the evidence that was shown is old. */
async function changePack({ ctx, ...site }: Site, name: string, licenseId: string): Promise<void> {
  const packId = await packIdOf({ ctx, ...site }, name);
  const asset = await ctx.db
    .selectFrom("assets")
    .select("name")
    .where("pack_id", "=", packId)
    .executeTakeFirstOrThrow();
  await propose(ctx, packId, licenseId, [asset.name]);
  // As an import of other files does, which is how the page learns of it.
  await ctx.events.record(ctx, {
    type: "pack.files_changed",
    entity: "pack",
    entityId: packId,
    payload: {},
  });
}

for (const width of WIDTHS) {
  test(
    `AC-U70 a second click where terms were saved or cancelled confirms nothing, ${width} wide`,
    TEST_TIMEOUT,
    async (t) => {
      const site = await openSite(t);
      const id = await addEvidence(site);
      const page = await site.open(`/licenses/${id}`, { viewport: { width, height: 800 } });
      const changes = noteChanges(page);
      const save = `PATCH /licenses/${id}`;

      await startEditing(page);
      await answer(page, "AI Training", "No").click();
      const saving = await placeOf(button(page, "Save"));
      await page.mouse.click(...saving);
      await said(page, "Saved").waitFor();
      await page.mouse.click(...saving);
      await settle(page);
      assert.deepEqual(changes, [save]);

      await startEditing(page);
      await answer(page, "AI Training", "Yes").click();
      assert.equal(await confirmButton(page).count(), 0, "It is not there while this is edited.");
      assert.deepEqual((await reason(page).innerText()).trim().split(/\s+/), ["Cancel", "Save"]);
      const discarding = await placeOf(button(page, "Cancel"));
      await page.mouse.click(...discarding);
      await button(page, "Cancel").waitFor({ state: "hidden" });
      await page.mouse.click(...discarding);
      await settle(page);
      assert.deepEqual(changes, [save]);
      assert.ok(!Object.values(await statesOf(site, id)).includes("confirmed"));
      // Nothing else was pressed either.
      await waitForAnswer(page, "AI Training", "No");
      await assertChecked(pack(page, "Castle"), true, "Still selected");
      // Two clicks before the page can show that the first one is on its way.
      await page.evaluate(`{
        const confirm = [...document.querySelectorAll("button")].find((each) =>
          each.textContent.startsWith("Confirm for "));
        confirm.click();
        confirm.click();
      }`);
      await said(page, "Confirmed for 2 Packs").waitFor();
      assert.deepEqual(changes, [save, `POST /licenses/${id}/confirmations`]);
    },
  );
}

test("AC-U70 a double-click that opens a license confirms nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`);
  const changes = noteChanges(page);
  await confirmButton(page).waitFor();
  const place = await placeOf(confirmButton(page));
  await lookElsewhere(page);
  // As when the link was in this place, and the page is open before the second click.
  await page.mouse.move(...place);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await settle(page);
  assert.deepEqual(changes, []);
  await page.mouse.click(...place);
  await said(page, "Confirmed for 2 Packs").waitFor();
});

test(
  "AC-U70 AC-U72 a refused button waits until the person did something about the news",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
    const changes = noteChanges(page);
    const confirmation = `POST /licenses/${id}/confirmations`;
    const confirm = confirmButton(page);
    await confirm.waitFor();

    await editShown(ctx, id, { modification: { value: "no" } });
    const place = await placeOf(confirm);
    await page.mouse.click(...place);
    await newsOf(page, "Changes").getByText("→ No").waitFor();
    await page.mouse.click(...place);
    await settle(page);
    assert.deepEqual(changes, [confirmation]);
    assert.ok(await confirm.isDisabled());
    await reason(page).getByText("Dismiss the news or select a pack before you confirm.").waitFor();
    // A pack that is deselected is no reason to confirm the others.
    await pack(page, "Castle").uncheck();
    assert.ok(await confirm.isDisabled());
    await pack(page, "Castle").check();
    // The person selected a pack.
    await waitUntilActive(confirm);
    await news(page).waitFor();
    await confirm.click();
    await said(page, "Confirmed for 2 Packs").waitFor();
    assert.deepEqual(changes, [confirmation, confirmation]);
    await newsOf(page, "Changes").getByText("→ No").waitFor();
    await dismissNews(page).click();

    // The same for terms, which would go over the answer of someone else.
    changes.length = 0;
    await startEditing(page);
    await answer(page, "Changes", "Yes").click();
    await editShown(ctx, id, { modification: { value: "unknown", note: "Ask first." } });
    const save = button(page, "Save");
    const saving = await placeOf(save);
    await page.mouse.click(...saving);
    await news(page).getByText("Nothing was saved").waitFor();
    await page.mouse.click(...saving);
    await settle(page);
    assert.deepEqual(changes, [`PATCH /licenses/${id}`]);
    assert.ok(await save.isDisabled());
    await dismissNews(page).click();
    await save.click();
    await said(page, "Saved").waitFor();
  },
);

test(
  "AC-U71 a look at another page selects no pack that changed or was deselected",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`);
    await pack(page, "Castle").uncheck();
    await lookElsewhere(page);
    await assertChecked(pack(page, "Castle"), false, "Deselected");
    await assertChecked(pack(page, "Forest"), true, "As it was");

    // Both change while the page is open.
    for (const name of ["Castle", "Forest"]) await changePack(site, name, id);
    await showChanges(page);
    await newsOf(page, "Evidence or Assets Changed").waitFor();
    await assertChecked(pack(page, "Forest"), false, "Changed");
    await lookElsewhere(page);
    await newsOf(page, "Evidence or Assets Changed").waitFor();
    for (const name of ["Castle", "Forest"]) {
      await assertChecked(pack(page, name), false, `${name} after a look at another page`);
    }
    await dismissNews(page).click();
    await lookElsewhere(page);
    for (const name of ["Castle", "Forest"]) {
      await assertChecked(pack(page, name), false, `${name} after the news was read`);
    }
    assert.equal(await news(page).count(), 0, "It was dismissed.");
    assert.ok(await confirmButton(page).isDisabled());
  },
);

test(
  "AC-U71 AC-U72 what changed while another page was open is news and not selected",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`);
    await pack(page, "Castle").uncheck();
    await goToList(page);
    for (const name of ["Castle", "Forest"]) await changePack(site, name, id);
    await editShown(ctx, id, { ai_training: { value: "no" } });
    // The page learns of it, so it reads the license again when it is opened.
    await showChanges(page);
    await page.goBack();
    // Until it is read, the page shows the license as it was.
    await newsOf(page, "AI Training").getByText("→ No").waitFor();
    for (const name of ["Castle", "Forest"]) await assertChecked(pack(page, name), false, name);
    assert.ok(await confirmButton(page).isDisabled());
    await lookElsewhere(page);
    await newsOf(page, "AI Training").getByText("→ No").waitFor();
  },
);

test("AC-U71 a choice ends with the confirmation that it was for", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`);
  await button(page, "Select None: Same License File").click();
  await pack(page, "Jungle").check();
  await button(page, "Confirm for 1 Pack").click();
  await said(page, "Confirmed for 1 Pack").waitFor();
  // Someone takes it back. Nothing about the evidence of the pack is another one.
  await assignLicense(ctx, [await packIdOf(site, "Jungle")], id, PAGES_ALLOWED);
  await showChanges(page);
  await newsOf(page, "Not Confirmed").waitFor();
  await assertChecked(pack(page, "Jungle"), false, "Nothing speaks for it.");
  await dismissNews(page).click();
  await assertChecked(pack(page, "Jungle"), false, "After the news");
  await button(page, "Confirm for 0 Packs").waitFor();

  // The same when someone else confirmed it.
  await pack(page, "Harbor").check();
  const harbor = await packIdOf(site, "Harbor");
  await confirmShown(ctx, id, [harbor]);
  await showChanges(page);
  await newsOf(page, "Confirmed").waitFor();
  await assignLicense(ctx, [harbor], id, PAGES_ALLOWED);
  await showChanges(page);
  await assertChecked(pack(page, "Harbor"), false, "Confirmed by someone else in between");
});

test(
  "AC-U71 AC-U72 a pack that arrives is not selected, and the bar leads to the news",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`);
    await pack(page, "Castle").waitFor();
    await addLicensed(site, "Lake", { "LICENSE.txt": TERMS });
    // Saving reads the page again, so the pack appears with the person's own change.
    await startEditing(page);
    await answer(page, "AI Training", "No").click();
    await button(page, "Save").click();
    await said(page, "Saved").waitFor();
    await newsOf(page, "Added Packs").waitFor();
    await assertChecked(pack(page, "Lake"), false, "With an own change");
    await assertChecked(pack(page, "Castle"), true, "Shown from the start");
    assert.deepEqual(await newsLines(page), ["Added Packs: Lake"]);
    assert.ok(await confirmButton(page).isDisabled());

    await page.evaluate("document.querySelector('main').scrollTo(0, 100_000)");
    await button(page, "Show What Changed").click();
    await page.locator(".what-changed:focus").waitFor();
    const top = await page.evaluate(
      "document.querySelector('.what-changed').getBoundingClientRect().top",
    );
    assert.ok((top as number) >= 0, "It is in view.");

    await addLicensed(site, "Meadow", { "LICENSE.txt": TERMS });
    await showChanges(page);
    await newsOf(page, "Added Packs").getByText("Lake, Meadow").waitFor();
    await assertChecked(pack(page, "Meadow"), false, "With 'Show Changes'");
    await dismissNews(page).click();
    for (const name of ["Lake", "Meadow"]) {
      await assertChecked(pack(page, name), false, `${name} after the news was read`);
    }
    await button(page, "Confirm for 2 Packs").click();
    await said(page, "Confirmed for 2 Packs").waitFor();
    const states = await statesOf(site, id);
    assert.deepEqual([states.Lake, states.Meadow], ["proposed", "proposed"]);
  },
);

test("AC-U71 a pack that arrives during a visit is not selected", TEST_TIMEOUT, async (t) => {
  const gate = deferred();
  // Also when the test fails, because the server waits for the visit before it stops.
  t.after(gate.resolve);
  const reader = fakeReader(() => "Terms of the page.");
  const site = await openSite(t, {
    readPage: async (url, signal) => {
      await gate.promise;
      return reader.readPage(url, signal);
    },
  });
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(site.ctx, "example-license");
  const page = await site.open(`/licenses/${id}`);
  await button(page, "Check for Changes").click();
  await page.getByText("Checking…").waitFor();
  await addLicensed(site, "Lake", { "LICENSE.txt": TERMS });
  await page.clock.fastForward(POLL_MS);
  await newsOf(page, "Added Packs").waitFor();
  await assertChecked(pack(page, "Lake"), false, "While the page follows the library");
  assert.ok(await confirmButton(page).isDisabled());
});

test("AC-U72 a change of someone else is told also after an own one", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`);
  await startEditing(page);
  await answer(page, "AI Training", "No").click();
  await button(page, "Save").click();
  await said(page, "Saved").waitFor();
  assert.equal(await news(page).count(), 0, "An own change is no news.");

  // Back to what it was when the page was opened.
  await editShown(ctx, id, { ai_training: { value: "unknown" } });
  await showChanges(page);
  await newsOf(page, "AI Training").getByText("→ Not Stated").waitFor();
  assert.ok(await confirmButton(page).isDisabled());
  await dismissNews(page).click();
  // To what the person saved themself before.
  await editShown(ctx, id, { ai_training: { value: "no" } });
  await showChanges(page);
  await newsOf(page, "AI Training").getByText("→ No").waitFor();
  await dismissNews(page).click();

  await button(page, "Confirm for 2 Packs").click();
  await said(page, "Confirmed for 2 Packs").waitFor();
  await pack(page, "Castle").waitFor({ state: "detached" });
  assert.equal(await news(page).count(), 0, "An own confirmation is no news.");
  const castle = await packIdOf(site, "Castle");
  await assignLicense(ctx, [castle], id, PAGES_ALLOWED);
  await showChanges(page);
  await newsOf(page, "Not Confirmed").waitFor();
  await dismissNews(page).click();
  await confirmShown(ctx, id, [castle]);
  await showChanges(page);
  await newsOf(page, "Confirmed").waitFor();
  await dismissNews(page).click();

  // What was told is still there after a change of their own and a look at another page.
  await editShown(ctx, id, { modification: { value: "no" } });
  await showChanges(page);
  await pack(page, "Harbor").check();
  await button(page, "Confirm for 1 Pack").click();
  await said(page, "Confirmed for 1 Pack").waitFor();
  await lookElsewhere(page);
  await news(page).waitFor();
  assert.deepEqual(await newsLines(page), ["Changes: Not Stated → No"]);
});

test("AC-U73 an answer that was put back undoes nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(ctx, "example-license");
  const page = await site.open(`/licenses/${id}`);
  const note = page.getByLabel("Note on Commercial Use");
  const changes = noteChanges(page);
  await startEditing(page);
  await answer(page, "AI Training", "Yes").click();
  await answer(page, "AI Training", "Not Stated").click();
  await note.fill("Section 2.");
  // Only white space is different, which is never saved.
  await note.fill(" Section 1.\n");
  await note.blur();
  assert.equal(await note.inputValue(), "Section 1.");
  const name = page.getByLabel("Name", { exact: true });
  await name.fill(" Example License ");
  await name.blur();
  assert.equal(await name.inputValue(), "Example License");

  await editShown(ctx, id, {
    ai_training: { value: "no" },
    commercial_use: { value: "yes", note: "Section 9." },
  });
  await showChanges(page);
  await newsOf(page, "AI Training").getByText("→ No").waitFor();
  await assertChecked(answer(page, "AI Training", "No"), true, "The new answer");
  assert.equal(await note.inputValue(), "Section 9.");
  await dismissNews(page).click();
  await button(page, "Save").click();
  await button(page, "Save").waitFor({ state: "hidden" });
  await term(page, "Commercial Use").getByText("Section 9.").waitFor();
  assert.deepEqual(changes, [], "There was nothing to save.");

  // One that someone else saved in the same way is none any more either.
  await startEditing(page);
  await answer(page, "Changes", "Yes").click();
  await editShown(ctx, id, { modification: { value: "yes" } });
  await showChanges(page);
  await newsOf(page, "Changes").getByText("→ Yes").waitFor();
  await editShown(ctx, id, { modification: { value: "no" } });
  await showChanges(page);
  await newsOf(page, "Changes").getByText("→ No").waitFor();
  await assertChecked(answer(page, "Changes", "No"), true, "The newest answer");
});

test(
  "AC-U72 AC-U31 the local copy of a license tells what was not read before",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, await addPack(ctx, "Castle"), mit);
    await insertCopy(ctx, mit, { text: "Old.", takenAt: "2026-01-01T00:00:00.000Z" });
    const page = await site.open(`/licenses/${mit}`);
    await pack(page, "Castle").check();
    await startEditing(page);
    await answer(page, "AI Training", "No").click();
    await propose(ctx, await addPack(ctx, "Lake"), mit);
    await savePersonCopy(ctx, { licenseId: mit, text: "New." });
    await showChanges(page);
    await newsOf(page, "Copy").getByText("New Copy").waitFor();
    await button(page, "Save").click();
    await heading(page, "MIT License (local copy)").waitFor();
    await news(page).waitFor();
    assert.deepEqual(await newsLines(page), ["Copy: New Copy", "Added Packs: Lake"]);
    await assertChecked(pack(page, "Castle"), true, "Selected before");
    await assertChecked(pack(page, "Lake"), false, "Never selected");
    assert.ok(await confirmButton(page).isDisabled());
    const terms = (await getLicense(ctx, page.url().replace(/.*\//, ""))).terms;
    assert.equal(terms.find((term) => term.key === "ai_training")?.value, "no");
  },
);

test("AC-U72 a logout clears what was known and chosen", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`, { expected: [REFUSED, NO_PREVIEW] });
  const logIn = async () => {
    await page.getByLabel("Password").fill(PASSWORD);
    await button(page, "Log In").click();
  };
  await logIn();
  await pack(page, "Castle").uncheck();
  await pack(page, "Jungle").check();
  await startEditing(page);
  await answer(page, "AI Training", "No").click();
  await editShown(site.ctx, id, { modification: { value: "no" } });
  await logOut(page);
  await logIn();
  await page.getByRole("navigation").getByRole("link", { name: "Licenses" }).click();
  await licenseRow(page, "Example License").click();
  await assertChecked(pack(page, "Castle"), true, "As at the first look");
  await assertChecked(pack(page, "Jungle"), false, "As at the first look");
  assert.equal(await news(page).count(), 0);
  await waitForAnswer(page, "AI Training", "Not Stated");
  await button(page, "Edit").waitFor();
});

test(
  "AC-U70 AC-U72 terms are not saved over an answer that is still unread news",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`);
    const changes = noteChanges(page);
    const save = button(page, "Save");
    const path = `PATCH /licenses/${id}`;

    // Packs can arrive every few seconds, so they hold nothing up.
    await startEditing(page);
    await answer(page, "Seat Limit", "Yes").click();
    await addLicensed(site, "Lake", { "LICENSE.txt": TERMS });
    await showChanges(page);
    await newsOf(page, "Added Packs").waitFor();
    await save.click();
    await said(page, "Saved").waitFor();
    await newsOf(page, "Added Packs").waitFor();
    assert.deepEqual(changes, [path]);

    await startEditing(page);
    await answer(page, "Changes", "Yes").click();
    await editShown(ctx, id, { modification: { value: "no" } });
    // The person's own copy makes the page read the newer answer, so nothing would be refused.
    await button(page, "Add Copy").click();
    await textField(page).fill("Another text.");
    await button(page, "Save Copy").click();
    await newsOf(page, "Changes").getByText("→ No").waitFor();
    changes.length = 0;
    await page.mouse.click(...(await placeOf(save)));
    await settle(page);
    assert.deepEqual(changes, []);
    assert.ok(await save.isDisabled());
    await reason(page).getByText("Dismiss the news before you save.").waitFor();
    // A pack is no answer about the terms.
    await pack(page, "Jungle").check();
    assert.ok(await save.isDisabled());
    await newsOf(page, "Changes").getByText("→ No").waitFor();

    await dismissNews(page).click();
    await assertChecked(answer(page, "Changes", "Yes"), true, "Still typed");
    await save.click();
    await said(page, "Saved").waitFor();
    assert.deepEqual(changes, [path]);
  },
);

for (const isAnswered of [true, false]) {
  test(
    `AC-U71 a pack confirmed out of sight is not selected, ${isAnswered ? "with" : "without"} an answer`,
    TEST_TIMEOUT,
    async (t) => {
      const site = await openSite(t);
      const { ctx } = site;
      const id = await addEvidence(site);
      const page = await site.open(`/licenses/${id}`, { expected: [/ERR_FAILED/] });
      const openSettings = async () => {
        await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
        await heading(page, "Settings").waitFor();
      };
      const isDone = deferred();
      const gate = deferred();
      const isOver = deferred();
      await page.route("**/confirmations", async (route) => {
        const response = await route.fetch();
        isDone.resolve();
        await gate.promise;
        await (isAnswered ? route.fulfill({ response }) : route.abort());
        isOver.resolve();
      });
      await button(page, "Select None: Same License File").click();
      await pack(page, "Jungle").check();
      await button(page, "Confirm for 1 Pack").click();
      await isDone.promise;
      assert.equal((await statesOf(site, id)).Jungle, "confirmed");
      await openSettings();
      // Someone takes it back before the page has read that it was done.
      await assignLicense(ctx, [await packIdOf(site, "Jungle")], id, PAGES_ALLOWED);
      gate.resolve();
      await isOver.promise;
      await settle(page);
      await page.goBack();
      if (isAnswered) await newsOf(page, "Not Confirmed").waitFor();
      else await showChanges(page);
      await assertChecked(pack(page, "Jungle"), false, "Nothing speaks for it.");
      if (isAnswered) await dismissNews(page).click();
      await button(page, "Confirm for 0 Packs").waitFor();
      assert.ok(await confirmButton(page).isDisabled());
    },
  );
}

test("AC-U71 AC-U177 nothing is done while a save has no answer", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`);
  const changes = noteChanges(page);
  const gate = deferred();
  t.after(gate.resolve);
  const isAsked = deferred();
  await page.route(`**/api/v1/licenses/${id}`, async (route) => {
    if (route.request().method() === "PATCH") {
      isAsked.resolve();
      await gate.promise;
    }
    await route.continue();
  });
  await startEditing(page);
  await answer(page, "AI Training", "Yes").click();
  await button(page, "Save").press("Enter");
  await isAsked.promise;
  // Put back while it is under way, so this is still to be saved.
  await answer(page, "AI Training", "Not Stated").click();
  await lookElsewhere(page);
  await reason(page).getByText("The last save is not answered yet.").waitFor();
  for (const name of ["Save", "Cancel"]) {
    assert.ok(await button(page, name).isDisabled(), name);
    await button(page, name).press("Enter");
  }
  await page.getByLabel("Version").press("Enter");
  await settle(page);
  assert.deepEqual(changes, [`PATCH /licenses/${id}`]);

  gate.resolve();
  await waitUntilActive(button(page, "Save"));
  assert.equal(await news(page).count(), 0, "What a person did is no news.");
  await assertChecked(answer(page, "AI Training", "Not Stated"), true, "What was put back");
  assert.equal(await confirmButton(page).count(), 0, "It is still edited.");
  await button(page, "Cancel").press("Enter");
  await waitForAnswer(page, "AI Training", "Yes");
  await waitUntilActive(confirmButton(page));
});

test(
  "AC-U71 AC-U31 a curated license gets one local copy for one save",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const mit = await licenseIdOf(site.ctx, "mit");
    await propose(site.ctx, await addPack(site.ctx, "Castle"), mit);
    const page = await site.open(`/licenses/${mit}`);
    const changes = noteChanges(page);
    const gate = deferred();
    t.after(gate.resolve);
    const isAsked = deferred();
    await page.route(`**/api/v1/licenses/${mit}`, async (route) => {
      if (route.request().method() === "PATCH") {
        isAsked.resolve();
        await gate.promise;
      }
      await route.continue();
    });
    await startEditing(page);
    await answer(page, "AI Training", "Yes").click();
    await button(page, "Save").press("Enter");
    await isAsked.promise;
    await lookElsewhere(page, "MIT License");
    await reason(page).getByText("The last save is not answered yet.").waitFor();
    for (const name of ["Save", "Cancel"]) {
      assert.ok(await button(page, name).isDisabled(), name);
      await button(page, name).press("Enter");
    }
    gate.resolve();
    await heading(page, "MIT License (local copy)").waitFor();
    await waitForAnswer(page, "AI Training", "Yes");
    assert.deepEqual(changes, [`PATCH /licenses/${mit}`]);
    const { length } = await site.ctx.db.selectFrom("licenses").select("id").execute();
    assert.equal(length, 6, "The five curated ones and one local copy");
  },
);

test(
  "AC-U71 AC-U177 after a save whose answer is lost the license is read first",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`, { expected: [NO_ANSWER] });
    const address = `**/api/v1/licenses/${id}`;
    await startEditing(page);
    await answer(page, "AI Training", "Yes").click();
    await page.getByLabel("Version").fill("2.0");
    // It is saved, but nobody here knows. Then the server is gone for a while.
    await page.route(address, async (route) => {
      if (route.request().method() === "PATCH") await route.fetch();
      await route.abort();
    });
    await page.route("**/api/v1/activity", (route) => route.abort());
    const isReadLost = page.waitForEvent("requestfailed", (request) => {
      return request.method() === "GET" && request.url().endsWith(`/licenses/${id}`);
    });
    await button(page, "Save").press("Enter");
    await isReadLost;
    await reason(page).getByText("The last save is not answered yet.").waitFor();
    for (const name of ["Save", "Cancel"]) {
      assert.ok(await button(page, name).isDisabled(), name);
    }

    await page.unrouteAll();
    await page.clock.fastForward(POLL_MS);
    await newsOf(page, "AI Training").getByText("Not Stated → Yes").waitFor();
    await newsOf(page, "Version").getByText("2.0").waitFor();
    assert.equal(await confirmButton(page).count(), 0, "It is still edited.");
    await button(page, "Cancel").press("Enter");
    await waitForAnswer(page, "AI Training", "Yes");
    assert.ok(await confirmButton(page).isDisabled(), "The news is not read yet.");
  },
);

test("AC-U130 a refused save leaves who types elsewhere by then", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
  const isSent = deferred();
  const gate = deferred();
  t.after(gate.resolve);
  await page.route(`**/api/v1/licenses/${id}`, async (route) => {
    if (route.request().method() === "PATCH") {
      isSent.resolve();
      await gate.promise;
    }
    await route.continue().catch(() => {});
  });
  await startEditing(page);
  await page.getByLabel("Version").fill("2.0");
  await editShown(site.ctx, id, { modification: { value: "no" } });
  await button(page, "Save").press("Enter");
  await isSent.promise;
  await section(page, "Copy").getByRole("button", { name: "Add Copy" }).press("Enter");
  await untilFocused(textField(page), "the field for a text");
  await page.keyboard.type("First half, ");
  gate.resolve();
  await newsOf(page, "Changes").getByText("→ No").waitFor();
  await drawn(page);
  await page.keyboard.type("second half.");
  assert.equal(await textField(page).inputValue(), "First half, second half.");
  // Who waits at the button is led to what they have to read first.
  await button(page, "Dismiss").click();
  await editShown(site.ctx, id, { modification: { value: "yes" } });
  await button(page, "Save").press("Enter");
  await untilFocused(news(page), "what changed");
});

test("AC-U71 a read that another change cuts off locks nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const id = await addEvidence(site);
  for (const isRefused of [true, false]) {
    const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
    const version = isRefused ? "2.0" : "3.0";
    await startEditing(page);
    await page.getByLabel("Version").fill(version);
    if (isRefused) await editShown(site.ctx, id, { modification: { value: "no" } });
    // What the page reads after the save waits, until the copy makes it read everything anew.
    const gate = deferred();
    t.after(gate.resolve);
    const isReading = deferred();
    let isAnswered = false;
    page.on("response", (response) => {
      isAnswered ||= response.request().method() === "PATCH";
    });
    await page.route("**/api/v1/activity", async (route) => {
      // The page also looks for news by itself, and that is not the read after the save.
      if (isAnswered) {
        isReading.resolve();
        await gate.promise;
      }
      await route.continue().catch(() => {});
    });
    await button(page, "Save").press("Enter");
    await isReading.promise;
    await page.unroute("**/api/v1/activity");
    await section(page, "Copy").getByRole("button", { name: "Add Copy" }).press("Enter");
    await textField(page).fill(`Text ${version}`);
    await button(page, "Save Copy").press("Enter");
    await said(page, "Copy Saved").waitFor();
    if (isRefused) {
      await dismissNews(page).click();
      await waitUntilActive(button(page, "Save"));
      await button(page, "Save").press("Enter");
    }
    await button(page, "Save").waitFor({ state: "hidden" });
    await waitUntilActive(confirmButton(page));
    assert.equal((await getLicense(site.ctx, id)).version, version);
    await page.close();
  }
});

test(
  "AC-U71 a refused save locks nothing when the new state cannot be read",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT, FAILED] });
    await startEditing(page);
    await page.getByLabel("Version").fill("2.0");
    await editShown(site.ctx, id, { modification: { value: "no" } });
    const error = { code: "internal", message: "It broke." };
    const broken = "**/api/v1/activity";
    await page.route(broken, (route) => route.fulfill({ status: 500, json: { error } }));
    await button(page, "Save").press("Enter");
    // It was refused, and the page does not know yet what changed. So the same comes of it again.
    await news(page).getByText("Nothing was saved").waitFor();
    await dismissNews(page).click();
    await waitUntilActive(button(page, "Cancel"));
    await waitUntilActive(button(page, "Save"));
    await page.unroute(broken);
    await button(page, "Save").press("Enter");
    await newsOf(page, "Changes").getByText("→ No").waitFor();
    await dismissNews(page).click();
    await button(page, "Save").press("Enter");
    await said(page, "Saved").waitFor();
    assert.equal((await getLicense(site.ctx, id)).version, "2.0");
  },
);

test(
  "AC-U71 AC-U177 what was done is no news when the read after it fails",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`, { expected: [FAILED] });
    const address = `**/api/v1/licenses/${id}`;
    const error = { code: "internal", message: "It broke." };
    const breakReads = () =>
      page.route(address, (route) =>
        route.request().method() === "GET"
          ? route.fulfill({ status: 500, json: { error } })
          : route.continue(),
      );
    const assertWaiting = async (): Promise<void> => {
      await reason(page).getByText("The license has to be read again.").waitFor();
      assert.equal(await reason(page).getByText("is not answered yet").count(), 0);
      assert.equal(await news(page).count(), 0, "What a person did is no news.");
    };
    const readAgain = async (): Promise<void> => {
      await page.unroute(address);
      await button(page, "Try Again").press("Enter");
    };

    await startEditing(page);
    await answer(page, "AI Training", "Yes").click();
    await breakReads();
    await button(page, "Save").press("Enter");
    await said(page, "Saved").waitFor();
    await assertWaiting();
    for (const name of ["Save", "Cancel"]) assert.ok(await button(page, name).isDisabled(), name);
    await readAgain();
    await waitForAnswer(page, "AI Training", "Yes");
    await waitUntilActive(confirmButton(page));
    assert.equal(await news(page).count(), 0, "What a person did is no news.");

    // The same for a confirmation.
    await breakReads();
    await button(page, "Confirm for 2 Packs").press("Enter");
    await said(page, "Confirmed for 2 Packs").waitFor();
    await assertWaiting();
    assert.ok(await confirmButton(page).isDisabled());
    await readAgain();
    await pack(page, "Castle").waitFor({ state: "detached" });
    assert.equal(await news(page).count(), 0, "What a person did is no news.");
    await pack(page, "Harbor").check();
    await waitUntilActive(button(page, "Confirm for 1 Pack"));
  },
);

test("AC-U177 a save that failed elsewhere is told after the return", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`, { expected: [FAILED] });
  const gate = deferred();
  t.after(gate.resolve);
  const isAsked = deferred();
  await page.route(`**/api/v1/licenses/${id}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    isAsked.resolve();
    await gate.promise;
    const error = { code: "internal", message: "It broke." };
    await route.fulfill({ status: 500, json: { error } });
  });
  await startEditing(page);
  await page.getByLabel("Version").fill("2.0");
  await button(page, "Save").press("Enter");
  await isAsked.promise;
  await goToList(page);
  const answered = page.waitForResponse((response) => response.status() === 500);
  gate.resolve();
  await answered;
  await page.goBack();
  await reason(page).getByText("It broke.").waitFor();
  assert.equal(await page.getByLabel("Version").inputValue(), "2.0");
  // Nothing was saved, so the license is the same when it is read again, and all goes on.
  await waitUntilActive(button(page, "Save"));
  await page.unrouteAll();
  await button(page, "Save").press("Enter");
  await said(page, "Saved").waitFor();
  assert.equal((await getLicense(site.ctx, id)).version, "2.0");
});

test("AC-U71 nothing is confirmed while an answer is missing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`);
  const gate = deferred();
  t.after(gate.resolve);
  const isAsked = deferred();
  await page.route("**/confirmations", async (route) => {
    isAsked.resolve();
    await gate.promise;
    await route.continue();
  });
  await button(page, "Confirm for 2 Packs").click();
  await isAsked.promise;
  await lookElsewhere(page);
  await reason(page).getByText("The last confirmation is not answered yet.").waitFor();
  assert.ok(await confirmButton(page).isDisabled());
  gate.resolve();
  await pack(page, "Castle").waitFor({ state: "detached" });
  assert.equal(await news(page).count(), 0);
});

test(
  "AC-U71 AC-U72 a curated license selects no pack that comes back from its local copy",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const mit = await licenseIdOf(ctx, "mit");
    await insertCopy(ctx, mit, { text: TERMS, takenAt: "2026-01-01T00:00:00.000Z" });
    await site.add("Castle.zip", { "oak.dat": "Castle", "LICENSE.txt": TERMS });
    const castle = await packIdOf(site, "Castle");
    await propose(ctx, castle, mit);
    const page = await site.open(`/licenses/${mit}`);
    await assertChecked(pack(page, "Castle"), true, "The same license file");
    await pack(page, "Castle").uncheck();
    await startEditing(page);
    await answer(page, "AI Training", "No").click();
    await button(page, "Save").click();
    await heading(page, "MIT License (local copy)").waitFor();

    await assignLicense(ctx, [castle], mit, PAGES_ALLOWED);
    // Tells the state that is read now from the one that the page still has.
    await savePersonCopy(ctx, { licenseId: mit, text: "New." });
    await goToList(page);
    await licenseRow(page, "MIT License").click();
    await newsOf(page, "Copy").getByText("New Copy").waitFor();
    await assertChecked(pack(page, "Castle"), false, "Deselected before");
    assert.ok(await confirmButton(page).isDisabled());
    assert.deepEqual(await newsLines(page), ["Copy: New Copy", "Added Packs: Castle"]);
    await button(page, "Edit").waitFor();
  },
);

for (const changed of ["the terms", "only a pack"] as const) {
  test(
    `AC-L18 AC-U71 a click before the page learns of it confirms nothing, after a change of ${changed}`,
    TEST_TIMEOUT,
    async (t) => {
      const site = await openSite(t);
      const id = await addEvidence(site);
      const page = await site.open(`/licenses/${id}`, { expected: [CONFLICT] });
      const changes = noteChanges(page);
      await button(page, "Confirm for 2 Packs").waitFor();
      await goToList(page);
      if (changed === "the terms") await editShown(site.ctx, id, { modification: { value: "no" } });
      else await changePack(site, "Forest", id);

      // What was read before is shown, and the page asks for nothing.
      await page.goBack();
      const confirmed = page.waitForResponse("**/confirmations");
      await button(page, "Confirm for 2 Packs").click();
      assert.equal((await confirmed).status(), 409);
      assert.ok(!Object.values(await statesOf(site, id)).includes("confirmed"));

      await news(page).getByText("Nothing was confirmed").waitFor();
      const label = changed === "the terms" ? "Changes" : "Evidence or Assets Changed";
      await newsOf(page, label).waitFor();
      await reason(page)
        .getByText("Dismiss the news or select a pack before you confirm.")
        .waitFor();
      assert.ok(await confirmButton(page).isDisabled());
      await assertChecked(pack(page, "Forest"), changed === "the terms", "Forest");
      assert.deepEqual(changes, [`POST /licenses/${id}/confirmations`]);
    },
  );
}

test(
  "AC-U71 AC-U106 nothing can be confirmed while the new state is read",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const id = await addEvidence(site);
    const page = await site.open(`/licenses/${id}`);
    await button(page, "Confirm for 2 Packs").waitFor();
    await goToList(page);
    await changePack(site, "Forest", id);
    await showChanges(page);

    const gate = deferred();
    t.after(gate.resolve);
    await page.route(`**/api/v1/licenses/${id}`, async (route) => {
      await gate.promise;
      await route.continue();
    });
    await page.goBack();
    await page.getByText("Loading…").waitFor();
    assert.equal(await confirmButton(page).count(), 0);
    gate.resolve();
    await news(page).waitFor();
    await assertChecked(pack(page, "Forest"), false, "Forest");
    assert.ok(await confirmButton(page).isDisabled());
  },
);
