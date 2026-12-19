import assert from "node:assert/strict";
import { test } from "node:test";

import type { Page } from "playwright-core";

import { assignLicense, getLicense, savePersonCopy } from "../../src/query/license-admin.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { NO_PREVIEW } from "../support/library-page.ts";
import { fakeReader } from "../support/license-copies.ts";
import {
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
  placeOf,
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

// Nothing is confirmed that a person did not mean to confirm (spec §11).

const TEST_TIMEOUT = { timeout: 60_000 };
const POLL_MS = 5000;
const CONFLICT = /409 \(Conflict\)/;
const PASSWORD = "correct horse";
const REFUSED = /401 \(Unauthorized\)/;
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
  await page.getByRole("link", { name: "Back to Licenses" }).click();
  await heading(page, "Licenses").waitFor();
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
    `AC-U70 a second click where terms were saved or discarded confirms nothing, ${width} wide`,
    TEST_TIMEOUT,
    async (t) => {
      const site = await openSite(t);
      const id = await addEvidence(site);
      const page = await site.open(`/licenses/${id}`, { viewport: { width, height: 800 } });
      const changes = noteChanges(page);
      const save = `PATCH /licenses/${id}/terms`;

      await answer(page, "Allows AI Training", "No").click();
      const saving = await placeOf(button(page, "Save Terms"));
      await page.mouse.click(...saving);
      await page.getByText("The terms are saved.").waitFor();
      await page.mouse.click(...saving);
      await settle(page);
      assert.deepEqual(changes, [save]);

      await answer(page, "Allows AI Training", "Yes").click();
      assert.ok(await confirmButton(page).isVisible(), "It stays visible.");
      assert.ok(await confirmButton(page).isDisabled());
      await reason(page)
        .getByText("Save or discard what you changed before you confirm.")
        .waitFor();
      const discarding = await placeOf(button(page, "Discard Changes"));
      await page.mouse.click(...discarding);
      await button(page, "Discard Changes").waitFor({ state: "hidden" });
      await page.mouse.click(...discarding);
      await settle(page);
      assert.deepEqual(changes, [save]);
      assert.ok(!Object.values(await statesOf(site, id)).includes("confirmed"));
      // Nothing else was pressed either.
      await assertChecked(answer(page, "Allows AI Training", "No"), true, "Saved");
      await assertChecked(pack(page, "Castle"), true, "Still selected");
      // Two clicks before the page can show that the first one is on its way.
      await page.evaluate(`{
        const confirm = [...document.querySelectorAll("button")].find((each) =>
          each.textContent.startsWith("Confirm for "));
        confirm.click();
        confirm.click();
      }`);
      await page.getByText("Confirmed for 2 packs.").waitFor();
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
  await page.getByText("Confirmed for 2 packs.").waitFor();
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
    await news(page).getByText("Allows Changes is No now.").waitFor();
    await page.mouse.click(...place);
    await settle(page);
    assert.deepEqual(changes, [confirmation]);
    assert.ok(await confirm.isDisabled());
    await reason(page).getByText("Read it or select a pack before you confirm.").waitFor();
    // A pack that is deselected is no reason to confirm the others.
    await pack(page, "Castle").uncheck();
    assert.ok(await confirm.isDisabled());
    await pack(page, "Castle").check();
    // The person selected a pack.
    await waitUntilActive(confirm);
    await news(page).waitFor();
    await confirm.click();
    await page.getByText("Confirmed for 2 packs.").waitFor();
    assert.deepEqual(changes, [confirmation, confirmation]);
    await news(page).getByText("Allows Changes is No now.").waitFor();
    await button(page, "Dismiss").click();

    // The same for terms, which would go over the answer of someone else.
    changes.length = 0;
    await answer(page, "Allows Changes", "Yes").click();
    await editShown(ctx, id, { modification: { value: "unknown", note: "Ask first." } });
    const save = button(page, "Save Terms");
    const saving = await placeOf(save);
    await page.mouse.click(...saving);
    await news(page).getByText("nothing was saved").waitFor();
    await page.mouse.click(...saving);
    await settle(page);
    assert.deepEqual(changes, [`PATCH /licenses/${id}/terms`]);
    assert.ok(await save.isDisabled());
    await button(page, "Dismiss").click();
    await save.click();
    await page.getByText("The terms are saved.").waitFor();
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
    await news(page).getByText("so they are not selected").waitFor();
    await assertChecked(pack(page, "Forest"), false, "Changed");
    await lookElsewhere(page);
    await news(page).getByText("so they are not selected").waitFor();
    for (const name of ["Castle", "Forest"]) {
      await assertChecked(pack(page, name), false, `${name} after a look at another page`);
    }
    await button(page, "Dismiss").click();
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
    await page.getByRole("link", { name: "Back to Licenses" }).click();
    await heading(page, "Licenses").waitFor();
    for (const name of ["Castle", "Forest"]) await changePack(site, name, id);
    await editShown(ctx, id, { ai_training: { value: "no" } });
    // The page learns of it, so it reads the license again when it is opened.
    await showChanges(page);
    await page.goBack();
    // Until it is read, the page shows the license as it was.
    await news(page).getByText("Allows AI Training is No now.").waitFor();
    for (const name of ["Castle", "Forest"]) await assertChecked(pack(page, name), false, name);
    assert.ok(await confirmButton(page).isDisabled());
    await lookElsewhere(page);
    await news(page).getByText("Allows AI Training is No now.").waitFor();
  },
);

test("AC-U71 a choice ends with the confirmation that it was for", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`);
  await button(page, "Select None: The Same License File").click();
  await pack(page, "Jungle").check();
  await button(page, "Confirm for 1 Pack").click();
  await page.getByText("Confirmed for 1 pack.").waitFor();
  // Someone takes it back. Nothing about the evidence of the pack is another one.
  await assignLicense(ctx, [await packIdOf(site, "Jungle")], id, PAGES_ALLOWED);
  await showChanges(page);
  await news(page).getByText("not confirmed any more").waitFor();
  await assertChecked(pack(page, "Jungle"), false, "Nothing speaks for it.");
  await button(page, "Dismiss").click();
  await assertChecked(pack(page, "Jungle"), false, "After the news");
  await button(page, "Confirm for 0 Packs").waitFor();

  // The same when someone else confirmed it.
  await pack(page, "Harbor").check();
  const harbor = await packIdOf(site, "Harbor");
  await confirmShown(ctx, id, [harbor]);
  await showChanges(page);
  await news(page).getByText("This pack was confirmed:").waitFor();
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
    await answer(page, "Allows AI Training", "No").click();
    await button(page, "Save Terms").click();
    await page.getByText("The terms are saved.").waitFor();
    await news(page).getByText("This pack has the license now:").waitFor();
    await assertChecked(pack(page, "Lake"), false, "With an own change");
    await assertChecked(pack(page, "Castle"), true, "Shown from the start");
    assert.deepEqual(await news(page).getByRole("listitem").allInnerTexts(), [
      "This pack has the license now: Lake",
    ]);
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
    await news(page).getByText("These packs have the license now:").waitFor();
    await assertChecked(pack(page, "Meadow"), false, "With 'Show Changes'");
    await button(page, "Dismiss").click();
    for (const name of ["Lake", "Meadow"]) {
      await assertChecked(pack(page, name), false, `${name} after the news was read`);
    }
    await button(page, "Confirm for 2 Packs").click();
    await page.getByText("Confirmed for 2 packs.").waitFor();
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
  await news(page).getByText("This pack has the license now:").waitFor();
  await assertChecked(pack(page, "Lake"), false, "While the page follows the library");
  assert.ok(await confirmButton(page).isDisabled());
});

test("AC-U72 a change of someone else is told also after an own one", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const id = await addEvidence(site);
  const page = await site.open(`/licenses/${id}`);
  await answer(page, "Allows AI Training", "No").click();
  await button(page, "Save Terms").click();
  await page.getByText("The terms are saved.").waitFor();
  assert.equal(await news(page).count(), 0, "An own change is no news.");

  // Back to what it was when the page was opened.
  await editShown(ctx, id, { ai_training: { value: "unknown" } });
  await showChanges(page);
  await news(page).getByText("Allows AI Training is Not stated now.").waitFor();
  assert.ok(await confirmButton(page).isDisabled());
  await button(page, "Dismiss").click();
  // To what the person saved themself before.
  await editShown(ctx, id, { ai_training: { value: "no" } });
  await showChanges(page);
  await news(page).getByText("Allows AI Training is No now.").waitFor();
  await button(page, "Dismiss").click();

  await button(page, "Confirm for 2 Packs").click();
  await page.getByText("Confirmed for 2 packs.").waitFor();
  await pack(page, "Castle").waitFor({ state: "detached" });
  assert.equal(await news(page).count(), 0, "An own confirmation is no news.");
  const castle = await packIdOf(site, "Castle");
  await assignLicense(ctx, [castle], id, PAGES_ALLOWED);
  await showChanges(page);
  await news(page).getByText("This pack is not confirmed any more:").waitFor();
  await button(page, "Dismiss").click();
  await confirmShown(ctx, id, [castle]);
  await showChanges(page);
  await news(page).getByText("This pack was confirmed:").waitFor();
  await button(page, "Dismiss").click();

  // What was told is still there after a change of their own and a look at another page.
  await editShown(ctx, id, { modification: { value: "no" } });
  await showChanges(page);
  await pack(page, "Harbor").check();
  await button(page, "Confirm for 1 Pack").click();
  await page.getByText("Confirmed for 1 pack.").waitFor();
  await lookElsewhere(page);
  await news(page).waitFor();
  assert.deepEqual(await news(page).getByRole("listitem").allInnerTexts(), [
    "Allows Changes is No now.",
  ]);
});

test("AC-U73 an answer that was put back undoes nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addLicensed(site, "Castle", { "LICENSE.txt": TERMS });
  const id = await licenseIdOf(ctx, "example-license");
  const page = await site.open(`/licenses/${id}`);
  const note = page.getByLabel("Note on Allows Commercial Use");
  await answer(page, "Allows AI Training", "Yes").click();
  await answer(page, "Allows AI Training", "Not stated").click();
  await button(page, "Edit Note on Allows Commercial Use").click();
  await note.fill("Section 2.");
  await page.getByText("1 answer is not saved.").waitFor();
  await note.fill("Section 1.");
  assert.ok(await note.isVisible(), "The person still writes in it.");
  await note.blur();
  assert.equal(await page.getByText("not saved").count(), 0);

  await editShown(ctx, id, {
    ai_training: { value: "no" },
    commercial_use: { value: "yes", note: "Section 9." },
  });
  await showChanges(page);
  await news(page).getByText("Allows AI Training is No now.").waitFor();
  await assertChecked(answer(page, "Allows AI Training", "No"), true, "The new answer");
  await section(page, "What It Allows").getByText("Section 9.").waitFor();
  assert.equal(await page.getByText("not saved").count(), 0);
  assert.equal(await button(page, "Save Terms").count(), 0);

  // One that someone else saved in the same way is none any more either.
  await answer(page, "Allows Changes", "Yes").click();
  await editShown(ctx, id, { modification: { value: "yes" } });
  await showChanges(page);
  await news(page).getByText("Allows Changes is Yes now.").waitFor();
  await editShown(ctx, id, { modification: { value: "no" } });
  await showChanges(page);
  await news(page).getByText("Allows Changes is No now.").waitFor();
  await assertChecked(answer(page, "Allows Changes", "No"), true, "The newest answer");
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
    await answer(page, "Allows AI Training", "No").click();
    await propose(ctx, await addPack(ctx, "Lake"), mit);
    await savePersonCopy(ctx, { licenseId: mit, text: "New." });
    await showChanges(page);
    await news(page).getByText("There is a newer copy of its text.").waitFor();
    await button(page, "Save Terms").click();
    await heading(page, "MIT License (local copy)").waitFor();
    await news(page).waitFor();
    assert.deepEqual(await news(page).getByRole("listitem").allInnerTexts(), [
      "There is a newer copy of its text.",
      "This pack has the license now: Lake",
    ]);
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
  await answer(page, "Allows AI Training", "No").click();
  await editShown(site.ctx, id, { modification: { value: "no" } });
  await button(page, "Log Out").click();
  await logIn();
  await page.getByRole("navigation").getByRole("link", { name: "Licenses" }).click();
  await page
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name: "Example License" }) })
    .getByRole("link")
    .click();
  await assertChecked(pack(page, "Castle"), true, "As at the first look");
  await assertChecked(pack(page, "Jungle"), false, "As at the first look");
  assert.equal(await news(page).count(), 0);
  assert.equal(await page.getByText("not saved").count(), 0);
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
    const save = button(page, "Save Terms");
    const path = `PATCH /licenses/${id}/terms`;

    // Packs can arrive every few seconds, so they hold nothing up.
    await answer(page, "Limited per Person", "Yes").click();
    await addLicensed(site, "Lake", { "LICENSE.txt": TERMS });
    await showChanges(page);
    await news(page).getByText("This pack has the license now:").waitFor();
    await save.click();
    await page.getByText("The terms are saved.").waitFor();
    await news(page).getByText("This pack has the license now:").waitFor();
    assert.deepEqual(changes, [path]);

    await answer(page, "Allows Changes", "Yes").click();
    await editShown(ctx, id, { modification: { value: "no" } });
    // The person's own copy makes the page read the newer answer, so nothing would be refused.
    await button(page, "Add Another Text").click();
    await page.getByLabel("License text").fill("Another text.");
    await button(page, "Save Copy").click();
    await news(page).getByText("Allows Changes is No now.").waitFor();
    changes.length = 0;
    await page.mouse.click(...(await placeOf(save)));
    await settle(page);
    assert.deepEqual(changes, []);
    assert.ok(await save.isDisabled());
    await reason(page).getByText("Dismiss the news before you save.").waitFor();
    // A pack is no answer about the terms.
    await pack(page, "Jungle").check();
    assert.ok(await save.isDisabled());
    await news(page).getByText("Allows Changes is No now.").waitFor();

    await button(page, "Dismiss").click();
    await assertChecked(answer(page, "Allows Changes", "Yes"), true, "Still typed");
    await save.click();
    await page.getByText("The terms are saved.").waitFor();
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
      await button(page, "Select None: The Same License File").click();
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
      if (isAnswered) await news(page).getByText("not confirmed any more").waitFor();
      else await showChanges(page);
      await assertChecked(pack(page, "Jungle"), false, "Nothing speaks for it.");
      if (isAnswered) await button(page, "Dismiss").click();
      await button(page, "Confirm for 0 Packs").waitFor();
      assert.ok(await confirmButton(page).isDisabled());
    },
  );
}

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
  await reason(page).getByText("Your last confirmation is not answered yet.").waitFor();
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
    await answer(page, "Allows AI Training", "No").click();
    await button(page, "Save Terms").click();
    await heading(page, "MIT License (local copy)").waitFor();

    await assignLicense(ctx, [castle], mit, PAGES_ALLOWED);
    // Tells the state that is read now from the one that the page still has.
    await savePersonCopy(ctx, { licenseId: mit, text: "New." });
    await page.getByRole("link", { name: "Back to Licenses" }).click();
    await page
      .getByRole("listitem")
      .filter({ has: page.getByRole("heading", { name: "MIT License", exact: true }) })
      .getByRole("link")
      .click();
    await news(page).getByText("There is a newer copy of its text.").waitFor();
    await assertChecked(pack(page, "Castle"), false, "Deselected before");
    assert.ok(await confirmButton(page).isDisabled());
    assert.deepEqual(await news(page).getByRole("listitem").allInnerTexts(), [
      "There is a newer copy of its text.",
      "This pack has the license now: Castle",
    ]);
    assert.equal(await page.getByText("not saved").count(), 0);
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
      await page.getByRole("link", { name: "Back to Licenses" }).click();
      await heading(page, "Licenses").waitFor();
      if (changed === "the terms") await editShown(site.ctx, id, { modification: { value: "no" } });
      else await changePack(site, "Forest", id);

      // What was read before is shown, and the page asks for nothing.
      await page.goBack();
      const confirmed = page.waitForResponse("**/confirmations");
      await button(page, "Confirm for 2 Packs").click();
      assert.equal((await confirmed).status(), 409);
      assert.ok(!Object.values(await statesOf(site, id)).includes("confirmed"));

      await news(page).getByText("nothing was confirmed").waitFor();
      const text = changed === "the terms" ? "Allows Changes is No now." : "so it is not selected";
      await news(page).getByText(text).waitFor();
      await reason(page).getByText("Read it or select a pack before you confirm.").waitFor();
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
    await page.getByRole("link", { name: "Back to Licenses" }).click();
    await heading(page, "Licenses").waitFor();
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
