import assert from "node:assert/strict";
import { test } from "node:test";

import { getPack } from "../../src/query/pack-details.ts";
import { refreshPackStatus, setPackStatus } from "../../src/query/packs.ts";
import { openSite } from "../support/browser.ts";
import { editPackShown } from "../support/edits.ts";
import {
  boxOf,
  drawn,
  NO_PREVIEW,
  openInfo,
  panelOf,
  pathOfInfo,
  untilFocused,
} from "../support/library-page.ts";
import { licenseIdOf, propose } from "../support/licenses.ts";
import {
  addCastle,
  begin,
  button,
  closePanel,
  DESKTOP,
  editOf,
  field,
  formIn,
  gone,
  infoPanelOf,
  NAMES,
  openStone,
  PHONE,
  purchaseForm,
  question,
  typedIn,
  untilInfo,
} from "../support/side-panels.ts";

// What only the panel of a pack has (spec §11, AC-U230). What holds for every panel is in
// `side-panels.test.ts`.

const TEST_TIMEOUT = { timeout: 60_000 };

const middleOf = ({ y, height }: { readonly y: number; readonly height: number }): number =>
  y + height / 2;

test("AC-U230 the panel of a pack begins with what there is to do", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { pack } = await addCastle(site);
  await editPackShown(site.ctx, pack, {
    version: "2.1",
    sourceUrl: "https://store.example/castle",
  });
  await setPackStatus(site.ctx, pack, "analyzed");
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open(pathOfInfo(pack), { viewport, expected: [NO_PREVIEW] });
    const panel = infoPanelOf(page, "pack");
    const notice = panel.locator(".notice").filter({ hasText: "Not Reviewed" });
    await notice.waitFor();
    const facts = panel.locator("dl.rows").first();
    assert.deepEqual(await facts.locator("dt").allInnerTexts(), [
      "Vendor",
      "Collection",
      "Version",
      "License",
    ]);
    for (const text of [NAMES.vendor, NAMES.collection, "2.1", NAMES.license, "Not Confirmed"]) {
      await facts.getByText(text, { exact: true }).waitFor();
    }
    // A label, its name and "Info" are one line, also on a phone.
    const middles = await Promise.all(
      [
        facts.getByText("Vendor", { exact: true }),
        facts.getByRole("link", { name: NAMES.vendor }),
        facts.getByRole("button", { name: `Info About ${NAMES.vendor}` }),
      ].map(async (part) => middleOf(await boxOf(part))),
    );
    assert.ok(Math.max(...middles) - Math.min(...middles) <= 2, `In one line: ${middles}`);
    const label = await boxOf(facts.getByText("Version", { exact: true }));
    const version = await boxOf(facts.getByText("2.1", { exact: true }));
    assert.ok(
      Math.abs(middleOf(label) - middleOf(version)) <= 2,
      "The version is beside its label.",
    );
    const source = panel.getByRole("link", { name: "Source" });
    assert.equal(await source.getAttribute("href"), "https://store.example/castle");
    assert.equal(await source.getAttribute("target"), "_blank");
    const terms = panel.getByRole("heading", { name: "License Terms" });
    const order = [
      await boxOf(notice),
      await boxOf(facts),
      await boxOf(source),
      await boxOf(terms),
    ];
    const tops = order.map(({ y }) => y);
    assert.deepEqual(
      tops,
      [...tops].sort((a, b) => a - b),
    );
    await page.close();
  }
});

test("AC-U230 an ignored pack says so, and has no assets to show", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { pack } = await addCastle(site);
  await setPackStatus(site.ctx, pack, "ignored");
  const page = await site.open(pathOfInfo(pack), { viewport: DESKTOP });
  const line = infoPanelOf(page, "pack").locator(".kind-line");
  await line.getByText("Ignored", { exact: true }).waitFor();
  assert.equal(await line.getByText(/Asset/).count(), 0);
});

test(
  "AC-U213 the form of a pack waits for what was typed about its purchase",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const values = await addCastle(site);
    const page = await site.open(pathOfInfo(values.pack), {
      viewport: DESKTOP,
      expected: [NO_PREVIEW],
    });
    const panel = infoPanelOf(page, "pack");
    const account = field(purchaseForm(page), "Account");
    const edit = editOf(page, "pack");

    // Nothing was typed, so there is nothing to ask.
    await button(panel, "Add Purchase").click();
    await purchaseForm(page).waitFor();
    await edit.click();
    await untilFocused(field(formIn(page, "pack"), "Name"), "the first field");
    await button(formIn(page, "pack"), "Cancel").click();
    await button(panel, "Add Purchase").click();
    await account.fill("Team");

    await edit.click();
    await button(question(page), "Keep Editing").waitFor();
    assert.equal(await account.inputValue(), "Team");
    assert.equal(await formIn(page, "pack").count(), 0);
    // A second press changes nothing about that.
    await edit.click();
    await untilFocused(button(question(page), "Keep Editing"), "the question");
    await button(question(page), "Keep Editing").click();
    await gone(question(page));
    assert.equal(await account.inputValue(), "Team");
    await untilFocused(account, "the field");
    await untilInfo(page, `pack:${values.pack}`);

    await edit.click();
    await button(question(page), "Discard Changes").click();
    await untilFocused(field(formIn(page, "pack"), "Name"), "the first field of the pack");
    await button(formIn(page, "pack"), "Cancel").click();
    await button(panel, "Add Purchase").waitFor();
    assert.equal(await purchaseForm(page).count(), 0);
  },
);

test(
  "AC-U213 a pack without a license has nothing typed about a purchase",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const values = await addCastle(site);
    // Only the license of an imported pack can be changed.
    await refreshPackStatus(site.ctx, values.pack);
    for (const isOpen of [true, false]) {
      await propose(site.ctx, values.pack, await licenseIdOf(site.ctx, "mit"));
      const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
      const panel = infoPanelOf(page, "pack");
      await begin(page, values, "purchase");
      await typedIn(page, "purchase").fill("Team");
      if (!isOpen) await closePanel(panel);
      await editPackShown(site.ctx, values.pack, { licenseId: null });
      assert.equal((await getPack(site.ctx, values.pack)).license, null);
      await page.clock.fastForward(5000);
      await page.getByRole("button", { name: "Show Changes", exact: true }).click();
      if (isOpen) await gone(purchaseForm(page));
      else await openInfo(page);
      await panel.getByText("No License", { exact: true }).first().waitFor();
      await openStone(page, 3);
      await panelOf(page).getByRole("heading", { level: 1, name: "Stone 3" }).waitFor();
      assert.equal(await question(page).count(), 0);
      await openInfo(page);
      await drawn(page);
      assert.equal(await purchaseForm(page).count(), 0);
      await page.close();
    }
  },
);
