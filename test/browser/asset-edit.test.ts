import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { recordProvenance } from "../../src/query/fields.ts";
import { ensureLicense } from "../../src/query/licenses.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { assetNamed, editAssetShown } from "../support/edits.ts";
import { endSessionAt, panelOf, until } from "../support/library-page.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
const PASSWORD = "correct horse";

/** What a person could type or choose in. */
const FIELDS = "input, select, textarea";

const gateAndWall = [
  { name: "Gate", paths: ["gate.dat", "gate-open.dat"] },
  { name: "Wall", paths: ["wall.dat"] },
];

const button = (place: Locator, name: string): Locator =>
  place.getByRole("button", { name, exact: true });

const formIn = (panel: Locator): Locator => panel.getByRole("form", { name: "Edit Asset" });

/** Opens the panel of an asset by its address. */
async function openPanel(site: Site, name: string, options: Parameters<Site["open"]>[1] = {}) {
  const id = await assetNamed(site.ctx, name);
  const page = await site.open(`/?asset=${id}`, { viewport: DESKTOP, ...options });
  const panel = panelOf(page);
  return { page, panel, id, form: formIn(panel) };
}

/** Goes on with the Tab key alone, as a person without a mouse does. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let n = 0; n < 40; n += 1) {
    if ((await target.and(page.locator(":focus")).count()) === 1) return;
    await page.keyboard.press("Tab");
  }
  assert.fail(`The keyboard does not reach ${target}.`);
}

/** The saves that were sent, with what they say. */
function watchSaves(page: Page): unknown[] {
  const saves: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") saves.push(request.postDataJSON().fields);
  });
  return saves;
}

test("AC-U175 every field of an asset is edited by keyboard alone", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  for (const viewport of [DESKTOP, PHONE]) {
    const packId = await addPack(ctx, `Castle ${viewport.width}`, [
      { name: "Gate", paths: ["gate.dat", "gate-open.dat"] },
    ]);
    // Only an imported pack can get a license.
    await refreshPackStatus(ctx, packId);
    const { licenseId } = await ensureLicense(ctx, { name: "Zero License" });
    const id = await assetNamed(ctx, "Gate");
    const page = await site.open(`/packs/${packId}?asset=${id}`, { viewport });
    const { keyboard } = page;
    const panel = panelOf(page);
    const form = formIn(panel);
    await button(panel, "Edit").waitFor();
    assert.equal(await panel.getByText("Status", { exact: true }).count(), 0);
    assert.equal(await panel.getByText(/Reviewed|Ignored/).count(), 0);
    await tabTo(page, button(panel, "Edit"));
    await keyboard.press("Enter");
    const field = (label: string) => form.getByLabel(label, { exact: true });
    await until(
      async () => (await field("Name").and(page.locator(":focus")).count()) === 1,
      "the focus in the first field",
    );
    const name = `Great Gate ${viewport.width}`;
    await keyboard.press("ControlOrMeta+A");
    await keyboard.type(name);
    await tabTo(page, field("Kind"));
    await keyboard.type("Back");
    await tabTo(page, field("Add Tag"));
    await keyboard.type("stone");
    await keyboard.press("Enter");
    await keyboard.type("old");
    await tabTo(page, field("Style"));
    await keyboard.type("Pixel Art");
    await tabTo(page, field("License"));
    await form.getByRole("option", { name: "Zero License" }).waitFor({ state: "attached" });
    await keyboard.type("Zero");
    await tabTo(page, field("Description"));
    await keyboard.type("A gate.");
    await keyboard.press("Enter");
    await keyboard.type("It is old.");
    await tabTo(page, field("Main File"));
    await keyboard.type("gate-open");
    await tabTo(page, field("Status"));
    await keyboard.type("Ign");
    await tabTo(page, button(form, "Save"));
    await keyboard.press("Enter");

    // The new values are there without a reload, and the keyboard goes on at "Edit".
    await panel.getByRole("heading", { level: 1, name }).waitFor();
    await form.waitFor({ state: "detached" });
    await until(
      async () => (await button(panel, "Edit").and(page.locator(":focus")).count()) === 1,
      "the focus on Edit again",
    );
    for (const text of ["Background", "stone", "old", "Pixel Art", "Ignored", "Only This Asset"]) {
      await panel.getByText(text, { exact: true }).first().waitFor();
    }
    await panel.getByRole("link", { name: "Zero License" }).first().waitFor();
    await panel.getByText(/A gate\.\s+It is old\./).waitFor();

    const saved = await getAsset(ctx, id);
    assert.deepEqual(
      {
        name: saved.name,
        kind: saved.kind,
        tags: saved.tags.map((tag) => tag.name).sort(),
        style: saved.style,
        licenseId: saved.license?.id,
        description: saved.description,
        main: saved.files.find((file) => file.isPrimary)?.path,
        status: saved.status,
      },
      {
        name,
        kind: "background",
        tags: ["old", "stone"],
        style: "Pixel Art",
        licenseId,
        description: "A gate.\nIt is old.",
        main: "gate-open.dat",
        status: "ignored",
      },
    );
    await page.close();
  }
});

test("AC-U175 a new name is in the library at once", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", gateAndWall);
  const { page, panel, form } = await openPanel(site, "Gate");
  const saves = watchSaves(page);
  await button(panel, "Edit").click();
  await form.getByLabel("Name", { exact: true }).fill("Old Gate");
  await button(form, "Save").dblclick();
  await page.locator('[data-asset][aria-label^="Old Gate,"]').waitFor();
  assert.deepEqual(saves, [{ name: "Old Gate" }], "Once, and only what was changed.");
});

test(
  "AC-U176 nothing is a field before Edit, and Cancel changes nothing",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Castle", gateAndWall);
    const { page, panel, id, form } = await openPanel(site, "Gate");
    const saves = watchSaves(page);
    const before = await getAsset(site.ctx, id);
    await panel.getByRole("heading", { level: 1, name: "Gate" }).click();
    assert.equal(await panel.locator(FIELDS).count(), 0);
    await button(panel, "Edit").click();
    await form.getByLabel("Name", { exact: true }).fill("Old Gate");
    // It closes nothing here, wherever the focus is (AC-U145).
    await page.keyboard.press("Escape");
    await panel.getByRole("heading", { level: 1, name: "Edit Asset" }).click();
    await page.keyboard.press("Escape");
    assert.equal(await form.getByLabel("Name", { exact: true }).inputValue(), "Old Gate");
    await button(form, "Cancel").click();
    await panel.getByRole("heading", { level: 1, name: "Gate", exact: true }).waitFor();
    assert.equal(await panel.locator(FIELDS).count(), 0);

    // Nothing is left of it, and "Save" without a change has nothing to send.
    await button(panel, "Edit").click();
    assert.equal(await form.getByLabel("Name", { exact: true }).inputValue(), "Gate");
    await button(form, "Save").click();
    await form.waitFor({ state: "detached" });
    assert.deepEqual(saves, []);
    assert.deepEqual(await getAsset(site.ctx, id), before);
  },
);

test("AC-U177 what was typed survives a refusal and another page", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", gateAndWall);
  const { page, panel, form } = await openPanel(site, "Gate", {
    expected: [/400 \(Bad Request\)/],
  });
  await button(panel, "Edit").click();
  const name = form.getByLabel("Name", { exact: true });
  await name.fill("   ");
  await form.getByLabel("Style", { exact: true }).fill("Pixel Art");
  await button(form, "Save").click();
  await form.getByRole("alert").getByText("Cannot be empty.").waitFor();
  assert.equal(await name.getAttribute("aria-invalid"), "true");
  assert.equal(await name.inputValue(), "   ");
  await name.fill("Old Gate");
  assert.equal(await form.getByText("Cannot be empty.").count(), 0, "It was about what was there.");

  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
  await page.goBack();
  assert.equal(await name.inputValue(), "Old Gate");
  assert.equal(await form.getByLabel("Style", { exact: true }).inputValue(), "Pixel Art");
  await button(form, "Save").click();
  await panel.getByRole("heading", { level: 1, name: "Old Gate" }).waitFor();
});

test("AC-U177 a change from somewhere else is shown and kept", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addPack(ctx, "Castle", gateAndWall);
  const { page, panel, id, form } = await openPanel(site, "Gate", {
    expected: [/409 \(Conflict\)/],
  });
  await button(panel, "Edit").click();
  const name = form.getByLabel("Name", { exact: true });
  await name.fill("Old Gate");
  await editAssetShown(ctx, id, { name: "Great Gate", style: "Vector" });
  await button(form, "Save").click();
  await form.getByText("Now: Great Gate").waitFor();
  await form
    .getByRole("alert")
    .getByText(/changed since the page was opened/)
    .waitFor();
  assert.equal(await name.inputValue(), "Old Gate");
  // Nobody typed in this one, so it follows.
  assert.equal(await form.getByLabel("Style", { exact: true }).inputValue(), "Vector");
  assert.equal((await getAsset(ctx, id)).name, "Great Gate");

  await editAssetShown(ctx, id, { name: "Gate 3" });
  await page.clock.fastForward(5000);
  await page.getByRole("button", { name: "Show Changes" }).click();
  await form.getByText("Now: Gate 3").waitFor();
  assert.equal(await name.inputValue(), "Old Gate");
  await button(form, "Save").click();
  await panel.getByRole("heading", { level: 1, name: "Old Gate" }).waitFor();
  const { name: saved, style } = await getAsset(ctx, id);
  assert.deepEqual([saved, style], ["Old Gate", "Vector"]);
});

test("AC-U177 what was typed survives a login", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  await addPack(site.ctx, "Castle", gateAndWall);
  const { page, panel, form } = await openPanel(site, "Gate", {
    expected: [/401 \(Unauthorized\)/],
  });
  const dialog = page.getByRole("dialog", { name: "Log In" });
  const logIn = async () => {
    await dialog.getByLabel("Password").fill(PASSWORD);
    await dialog.getByRole("button", { name: "Log In" }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  await logIn();
  await button(panel, "Edit").click();
  const name = form.getByLabel("Name", { exact: true });
  await name.fill("Old Gate");
  await endSessionAt(page, "**/api/v1/assets/*");
  await button(form, "Save").click();
  await logIn();
  await form
    .getByRole("alert")
    .getByText(/session had ended/)
    .waitFor();
  assert.equal(await name.inputValue(), "Old Gate");
  await button(form, "Save").click();
  await panel.getByRole("heading", { level: 1, name: "Old Gate" }).waitFor();
});

test(
  "AC-U177 another asset opens only after what was typed is settled",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Castle", gateAndWall);
    const { page, panel, id, form } = await openPanel(site, "Gate");
    const wall = page.locator('[data-asset][aria-label^="Wall,"]');
    const question = panel.getByRole("region", { name: "Changes Not Saved" });
    const asked = () => new URL(page.url()).searchParams.get("asset");

    // Without a change there is nothing to ask.
    await button(panel, "Edit").click();
    await wall.click();
    await panel.getByRole("heading", { level: 1, name: "Wall" }).waitFor();
    assert.equal(await question.count(), 0);
    await page.goBack();

    const name = form.getByLabel("Name", { exact: true });
    await name.fill("Old Gate");
    await wall.click();
    await button(question, "Keep Editing").click();
    await question.waitFor({ state: "detached" });
    assert.equal(asked(), id);
    assert.equal(await name.inputValue(), "Old Gate");

    await wall.click();
    await button(question, "Discard Changes").click();
    await panel.getByRole("heading", { level: 1, name: "Wall" }).waitFor();
    await page.goBack();
    await panel.getByRole("heading", { level: 1, name: "Gate", exact: true }).waitFor();

    // "Save" is an answer too.
    await button(panel, "Edit").click();
    await name.fill("Old Gate");
    await wall.click();
    await question.waitFor();
    await button(form, "Save").click();
    await panel.getByRole("heading", { level: 1, name: "Wall" }).waitFor();
    assert.equal((await getAsset(site.ctx, id)).name, "Old Gate");
  },
);

test("AC-U177 what is typed while it is saved is not lost", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", gateAndWall);
  const { page, panel, id, form } = await openPanel(site, "Gate");
  await button(panel, "Edit").click();
  const name = form.getByLabel("Name", { exact: true });
  await name.fill("Old Gate");
  const { promise: typed, resolve: goOn } = deferred();
  await page.route(
    "**/api/v1/assets/*",
    async (route) => {
      await typed;
      await route.continue();
    },
    { times: 1 },
  );
  await button(form, "Save").click();
  await form.getByLabel("Style", { exact: true }).fill("Pixel Art");
  // What was sent cannot be taken back.
  await button(form, "Cancel").click();
  goOn();
  await until(async () => (await getAsset(site.ctx, id)).name === "Old Gate", "the saved name");
  await form.locator('[type="submit"][aria-disabled="false"]').waitFor();
  assert.equal(await form.getByLabel("Style", { exact: true }).inputValue(), "Pixel Art");
  await button(form, "Save").click();
  await form.waitFor({ state: "detached" });
  assert.equal((await getAsset(site.ctx, id)).style, "Pixel Art");
});

test(
  "AC-U162 AC-U175 Rename leads to the name, and it counts as checked",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    await addPack(site.ctx, "Castle", gateAndWall, { tags: ["castle"] });
    const gate = await assetNamed(site.ctx, "Gate");
    const agent = withActor(site.ctx, { source: "agent", name: "indexer" });
    await recordProvenance(agent, "asset", [gate], ["name"]);
    const { page, panel, form } = await openPanel(site, "Gate");
    await panel.getByRole("list", { name: "Tags of the Pack" }).getByText("castle").waitFor();
    await button(panel, "Merge").click();
    for (const name of ["Accept", "Rename"]) {
      assert.equal(await button(panel, name).count(), 0, "What is chosen there would be lost.");
    }
    await button(panel, "Cancel").click();
    await button(panel, "Rename").click();
    const name = form.getByLabel("Name", { exact: true });
    await until(
      async () => (await name.and(page.locator(":focus")).count()) === 1,
      "the focus in the name",
    );
    assert.equal(await form.getByText("castle").count(), 0, "That tag is edited at the pack.");
    await name.fill("Old Gate");
    await button(form, "Save").click();
    await panel.getByRole("heading", { level: 1, name: "Old Gate" }).waitFor();
    assert.equal(await panel.getByText("Name Not Checked").count(), 0);
  },
);

test("AC-U94 AC-U162 Accept keeps the name and sends it once", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addPack(ctx, "Castle", gateAndWall);
  await recordProvenance(
    withActor(ctx, { source: "agent", name: "indexer" }),
    "asset",
    [await assetNamed(ctx, "Gate")],
    ["name"],
  );
  const { page, panel, id } = await openPanel(site, "Gate");
  const saves = watchSaves(page);
  await button(panel, "Accept").dblclick();
  await panel.getByText("Name Not Checked").waitFor({ state: "detached" });
  await panel.getByRole("status").getByText("The name was accepted.").waitFor();
  assert.deepEqual(saves, [{ name: "Gate" }]);
  const { name, isAgentNamed } = await getAsset(ctx, id);
  assert.deepEqual([name, isAgentNamed], ["Gate", false]);
});

test("AC-U94 AC-D7 a name that changed meanwhile is not accepted", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addPack(ctx, "Castle", gateAndWall);
  const agent = withActor(ctx, { source: "agent", name: "indexer" });
  await recordProvenance(agent, "asset", [await assetNamed(ctx, "Gate")], ["name"]);
  const { panel, id } = await openPanel(site, "Gate", { expected: [/409 \(Conflict\)/] });
  await button(panel, "Accept").waitFor();
  await ctx.db.updateTable("assets").set({ name: "Iron Gate" }).where("id", "=", id).execute();
  await button(panel, "Accept").click();
  await panel.getByRole("heading", { level: 1, name: "Iron Gate" }).waitFor();
  await panel
    .getByRole("status")
    .getByText(/changed since the page was opened/)
    .waitFor();
  // The person has not seen this one before, so it waits for a decision of its own.
  await panel.getByText("Name Not Checked").waitFor();
  assert.equal((await getAsset(ctx, id)).isAgentNamed, true);
});
