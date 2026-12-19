import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import type { Context } from "../../src/context.ts";
import { writeFields } from "../../src/query/fields.ts";
import { setAssetStatus } from "../../src/query/regroup.ts";
import { openSite } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import { endSessionAt, panelOf, until } from "../support/library-page.ts";
import { type AssetSpec, addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PASSWORD = "correct horse";
const CONFLICT = /409 \(Conflict\)/;

/** Files that need no picture, so nothing is asked for that is not on the disk. */
const stone = (name: string, ...files: readonly string[]): AssetSpec => ({
  name,
  paths: files.map((file) => `${file}.dat`),
});

async function idsIn({ db }: Context, packId: string): Promise<ReadonlyMap<string, string>> {
  const rows = await db
    .selectFrom("assets")
    .select(["id", "name"])
    .where("pack_id", "=", packId)
    .execute();
  return new Map(rows.map(({ id, name }) => [name, id]));
}

async function open(page: Page, name: string): Promise<Locator> {
  await page.locator(`[data-asset][aria-label^="${name},"]`).click();
  const panel = panelOf(page);
  await panel.getByRole("heading", { level: 1, name }).waitFor();
  return panel;
}

const button = (place: Locator, name: string | RegExp): Locator =>
  place.getByRole("button", { name, exact: true });

/** The requests that change something, as "split" or "merge" with what they say. */
function watchChanges(page: Page): { readonly path: string; readonly body: unknown }[] {
  const changes: { path: string; body: unknown }[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/(split|merge)$/.test(path)) changes.push({ path, body: request.postDataJSON() });
  });
  return changes;
}

const openAssetOf = (page: Page): string | null => new URL(page.url()).searchParams.get("asset");

/** Finds an asset in the form and chooses it. */
async function choose(form: Locator, name: string): Promise<void> {
  await form.getByRole("searchbox", { name: "Find Assets of This Pack" }).fill(name);
  await form.getByRole("checkbox", { name: new RegExp(`^${name}\\b`) }).check();
}

test("AC-I10 AC-U99 a split and a merge show at once", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", [
    stone("Gate", "gate", "gate-open", "gate-broken"),
    stone("Wall", "wall"),
  ]);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const changes = watchChanges(page);
  const panel = await open(page, "Gate");
  const gate = openAssetOf(page);

  await button(panel, "Split Asset").dblclick();
  const split = panel.getByRole("form", { name: "Split Asset" });
  await split.getByText("Choose the files that go into the new asset.").waitFor();
  await split.getByRole("checkbox", { name: "gate-open.dat" }).check();
  await split.getByRole("checkbox", { name: "gate-broken.dat" }).check();
  await split.getByText("2 files go into the new asset, and 1 file stays in Gate.").waitFor();
  await split.getByText("Both keep the description, tags, status and license.").waitFor();
  await split.getByLabel("Name of the New Asset").fill("Gate Parts");
  await button(split, "Split Asset").dblclick();
  await panel.getByRole("status").getByText("2 files were split off into Gate Parts.").waitFor();
  await panel.getByRole("heading", { name: "1 File" }).waitFor();
  assert.equal(await split.count(), 0);
  // The button that had the focus is gone, and the keyboard goes on in the panel.
  const isInPanel = () =>
    page.evaluate<boolean>('document.activeElement.closest(".asset") !== null');
  assert.ok(await isInPanel());
  assert.equal(openAssetOf(page), gate, "The asset that stays is open.");
  await page.locator('[data-asset][aria-label^="Gate Parts,"]').waitFor();
  assert.equal(changes.length, 1, "A double-click splits once.");

  // Now the new one is merged into the one that it came from, which keeps its name.
  await panel.getByRole("status").getByRole("link", { name: "Gate Parts" }).click();
  await panel.getByRole("heading", { level: 1, name: "Gate Parts" }).waitFor();
  const parts = openAssetOf(page);
  await button(panel, "Merge").click();
  const merge = panel.getByRole("form", { name: "Merge" });
  await merge.getByText("Choose at least one other asset of this pack.").waitFor();
  await merge.getByRole("searchbox").fill("Gate");
  await merge.getByRole("checkbox", { name: /^Gate\b/ }).waitFor();
  await merge.getByRole("checkbox", { name: /^Wall\b/ }).waitFor({ state: "detached" });
  const offered = merge.getByRole("checkbox");
  assert.equal(await offered.count(), 1, "The open one is not offered.");
  await offered.check();
  // It belongs to the search, and sends nothing.
  await merge.getByRole("searchbox").press("Enter");
  await merge.getByRole("radio", { name: "Gate", exact: true }).check();
  await merge
    .getByText("All 3 files go into Gate, which keeps its name. Gate Parts is gone afterwards.")
    .waitFor();
  await button(merge, "Merge 2 Assets").dblclick();
  await panel.getByRole("status").getByText("2 assets were merged into Gate.").waitFor();
  await panel.getByRole("heading", { level: 1, name: "Gate", exact: true }).waitFor();
  await panel.getByRole("heading", { name: "3 Files" }).waitFor();
  assert.equal(openAssetOf(page), gate, "The address of the one that is gone is not left.");
  await page.locator(`[data-asset="${parts}"]`).waitFor({ state: "detached" });
  assert.equal(changes.length, 2);
  assert.ok(await isInPanel());
});

test("AC-U99 a merge tells what a person loses with it", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const packId = await addPack(
    ctx,
    "Castle",
    [
      { ...stone("Gate", "gate"), license: "confirmed", status: "imported" },
      { ...stone("Wall", "wall"), license: "proposed" },
    ],
    {},
  );
  const ids = await idsIn(ctx, packId);
  const [gate = "", wall = ""] = [ids.get("Gate"), ids.get("Wall")];
  await writeFields(ctx, "asset", wall, { name: "<b>My Wall</b>" });
  await setAssetStatus(ctx, [gate], "reviewed");

  const page = await site.open(`/packs/${packId}?asset=${gate}`, { viewport: DESKTOP });
  const panel = panelOf(page);
  await button(panel, "Merge").click();
  const form = panel.getByRole("form", { name: "Merge" });
  await form.getByRole("checkbox", { name: /My Wall/ }).check();
  await button(form, "Merge 2 Assets").click();
  const told = panel.getByRole("status");
  await told.getByText("2 assets were merged into Gate.").waitFor();
  await told.getByText("Not Kept").waitFor();
  await told.getByText("Name of <b>My Wall</b>").waitFor();
  await told.getByText("It has to be reviewed again.").waitFor();
  await told.getByText("Its license has to be confirmed again.").waitFor();
  await told.getByRole("link", { name: "MIT License" }).click();
  await page.waitForURL("**/licenses/*");
});

test("AC-U99 what was chosen stays after a refusal and Show Changes", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const packId = await addPack(ctx, "Castle", [
    stone("Gate", "gate", "gate-open", "gate-broken"),
    stone("Wall", "wall", "wall-low"),
    stone("Tower", "tower"),
    { ...stone("Moat", "moat"), license: "confirmed" },
  ]);
  const ids = await idsIn(ctx, packId);
  const idOf = (name: string): string => ids.get(name) ?? assert.fail(name);
  const page = await site.open(`/packs/${packId}?asset=${idOf("Gate")}`, {
    viewport: DESKTOP,
    expected: [CONFLICT, /400 \(Bad Request\)/, /422/, /404 \(Not Found\)/],
  });
  const panel = panelOf(page);
  await button(panel, "Split Asset").click();
  const split = panel.getByRole("form", { name: "Split Asset" });
  await split.getByRole("checkbox", { name: "gate-open.dat" }).check();
  await split.getByLabel("Name of the New Asset").fill("Open Gate");
  // It closes the asset otherwise, and what was typed with it.
  await split.getByRole("checkbox", { name: "gate-open.dat" }).press("Escape");
  await split.getByRole("checkbox", { name: "gate-broken.dat" }).check();
  // Another page splits off one of the two.
  await splitShown(ctx, idOf("Gate"), ["gate-broken.dat"], "Broken Gate");
  await button(split, "Split Asset").click();
  await split
    .getByRole("alert")
    .getByText(/changed since the page was opened/)
    .waitFor();
  await split.getByText("1 file goes into the new asset, and 1 file stays in Gate.").waitFor();
  assert.ok(await split.getByRole("checkbox", { name: "gate-open.dat" }).isChecked());
  assert.equal(await split.getByLabel("Name of the New Asset").inputValue(), "Open Gate");
  // The page shows the new state now, so the person can do it again.
  await button(split, "Split Asset").click();
  await panel.getByRole("status").getByText("1 file was split off into Open Gate.").waitFor();

  await button(panel, "Merge").click();
  const merge = panel.getByRole("form", { name: "Merge" });
  await choose(merge, "Moat");
  await choose(merge, "Wall");
  await button(merge, "Merge 3 Assets").click();
  await merge
    .getByRole("alert")
    .getByText(/Assets with different licenses cannot be merged/)
    .waitFor();
  await button(merge, "Leave Out Moat").click();
  await merge.getByRole("radio", { name: "Wall", exact: true }).check();

  await splitShown(ctx, idOf("Wall"), ["wall-low.dat"], "Low Wall");
  await page.clock.fastForward(5000);
  await page.getByRole("button", { name: "Show Changes" }).click();
  await merge.getByText("All 2 files go into Wall, which keeps its name.").waitFor();
  assert.ok(await merge.getByRole("radio", { name: "Wall", exact: true }).isChecked());
  assert.equal(await merge.getByRole("searchbox").inputValue(), "Wall");

  // One that is gone by now is said to be gone, and can be left out.
  await mergeShown(ctx, idOf("Tower"), [idOf("Wall")]);
  await button(merge, "Merge 2 Assets").click();
  await merge
    .getByRole("alert")
    .getByText(/part of another asset/)
    .first()
    .waitFor();
  const leaveOut = page.getByRole("button", { name: "Leave Out Wall" });
  const row = merge.getByRole("listitem").filter({ has: leaveOut });
  await row.getByText(/part of another asset/).waitFor();
  await button(merge, "Leave Out Wall").click();
  await merge.getByText("Choose at least one other asset of this pack.").waitFor();
  await choose(merge, "Tower");
  assert.ok(await merge.getByRole("radio", { name: "Gate", exact: true }).isChecked());
  await button(merge, "Cancel").click();
  await button(panel, "Merge").waitFor();
  await until(
    () => page.evaluate<boolean>('document.activeElement.textContent === "Merge"'),
    "the focus on the button again",
  );
});

test("AC-U99 what was typed stays after a login", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: PASSWORD } });
  const packId = await addPack(site.ctx, "Castle", [stone("Gate", "gate", "gate-open")]);
  const page = await site.open(`/packs/${packId}`, {
    viewport: DESKTOP,
    expected: [/401 \(Unauthorized\)/],
  });
  const dialog = page.getByRole("dialog", { name: "Log In" });
  const logIn = async () => {
    await dialog.getByLabel("Password").fill(PASSWORD);
    await dialog.getByRole("button", { name: "Log In" }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  await logIn();
  const panel = await open(page, "Gate");
  await button(panel, "Split Asset").click();
  const form = panel.getByRole("form", { name: "Split Asset" });
  await form.getByRole("checkbox", { name: "gate-open.dat" }).check();
  await form.getByLabel("Name of the New Asset").fill("Open Gate");
  await endSessionAt(page, "**/api/v1/assets/*/split");
  await button(form, "Split Asset").click();
  await logIn();
  await form
    .getByRole("alert")
    .getByText(/session had ended/)
    .waitFor();
  assert.equal(await form.getByLabel("Name of the New Asset").inputValue(), "Open Gate");
  await button(form, "Split Asset").click();
  await panel.getByRole("status").getByText("1 file was split off into Open Gate.").waitFor();
});

test("AC-U142 a split says what the asset that stays is called", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  // The import named it after its main file, which leaves now.
  const packId = await addPack(site.ctx, "Castle", [stone("gate", "gate", "wall", "wall-low")]);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const panel = await open(page, "gate");
  await button(panel, "Split Asset").click();
  const form = panel.getByRole("form", { name: "Split Asset" });
  const fact = (place: Locator, label: string, value: string): Locator =>
    place.locator(".kv").filter({ hasText: new RegExp(`^${label}\\s*${value}$`) });
  const renamed = fact(form, "New Name", "Wall");
  await form.getByRole("checkbox", { name: "wall-low.dat" }).check();
  await form.getByText("1 file goes into the new asset, and 2 files stay in gate.").waitFor();
  await fact(form, "New Kind", "Other").waitFor();
  assert.equal(await renamed.count(), 0);
  await form.getByRole("checkbox", { name: "gate.dat" }).check();
  await renamed.waitFor();
  const name = form.getByLabel("Name of the New Asset");
  await name.fill("Old Gate");
  // Nothing is sent as long as the page has not said what it will do.
  const changes = watchChanges(page);
  const { promise: asked, resolve: answer } = deferred();
  await page.route(
    "**/foretold",
    async (route) => {
      await asked;
      await route.continue();
    },
    { times: 1 },
  );
  await form.getByRole("checkbox", { name: "wall-low.dat" }).uncheck();
  await name.press("Enter");
  answer();
  await form.getByText("1 file goes into the new asset, and 2 files stay in gate.").waitFor();
  await fact(form, "New Name", "Wall Low").waitFor();
  assert.deepEqual(changes, []);
  await form.getByRole("checkbox", { name: "wall-low.dat" }).check();
  await button(form, "Split Asset").click();
  const told = panel.getByRole("status");
  await told.getByText("2 files were split off into Old Gate.").waitFor();
  await fact(told, "Old Name", "gate").waitFor();
  await fact(told, "New Name", "Wall").waitFor();
  await fact(told, "New Kind", "Other").waitFor();
  await panel.getByRole("heading", { level: 1, name: "Wall" }).waitFor();
});

test("AC-U143 a merge whose answer is lost can be asked again", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  for (const showsChanges of [false, true]) {
    const packId = await addPack(ctx, "Castle", [stone("Gate", "gate"), stone("Wall", "wall")]);
    const ids = await idsIn(ctx, packId);
    const [gate = "", wall = ""] = [ids.get("Gate"), ids.get("Wall")];
    await writeFields(ctx, "asset", wall, { name: "My Wall" });
    const page = await site.open(`/packs/${packId}?asset=${gate}`, {
      viewport: DESKTOP,
      expected: [/Failed to load resource/],
    });
    const panel = panelOf(page);
    await button(panel, "Merge").click();
    const form = panel.getByRole("form", { name: "Merge" });
    await form.getByRole("checkbox", { name: /My Wall/ }).check();
    await page.route(
      "**/merge",
      async (route) => {
        await route.fetch();
        await route.abort();
      },
      { times: 1 },
    );
    await button(form, "Merge 2 Assets").click();
    await form
      .getByRole("alert")
      .getByText(/no answer, so it may have been done/)
      .waitFor();
    if (showsChanges) {
      await page.clock.fastForward(5000);
      await page.getByRole("button", { name: "Show Changes" }).click();
      await form.getByText(/part of another asset/).waitFor();
    }
    await button(form, "Merge 2 Assets").click();
    const told = panel.getByRole("status");
    await told.getByText("2 assets were merged into Gate.").waitFor();
    await told.getByText("Name of My Wall").waitFor();
    await panel.getByRole("heading", { name: "2 Files" }).waitFor();
    await page.close();
  }
});

test("AC-U150 Enter on a choice sends no split and no merge", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", [
    stone("Gate", "gate", "gate-open", "gate-broken"),
    stone("Tower", "tower"),
    stone("Wall", "wall"),
  ]);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const changes = watchChanges(page);
  const panel = await open(page, "Gate");
  const ready = (form: Locator) =>
    form.locator('[type="submit"][aria-disabled="false"]:enabled').waitFor();

  // Each time the form could be sent, and something is chosen after it that has to be in it.
  await button(panel, "Merge").click();
  const merge = panel.getByRole("form", { name: "Merge" });
  await merge.getByRole("checkbox", { name: /^Wall\b/ }).check();
  await merge.getByText("All 4 files go into Gate").waitFor();
  await ready(merge);
  await merge.getByRole("checkbox", { name: /^Tower\b/ }).press("Enter");
  await merge.getByRole("radio", { name: "Gate" }).press("Enter");
  await merge.getByRole("checkbox", { name: /^Tower\b/ }).check();
  await merge.getByText("All 5 files go into Gate").waitFor();
  await ready(merge);
  await button(merge, "Merge 3 Assets").press("Enter");
  await panel.getByRole("status").getByText("3 assets were merged into Gate.").waitFor();
  await panel.getByRole("heading", { name: "5 Files" }).waitFor();

  await button(panel, "Split Asset").click();
  const split = panel.getByRole("form", { name: "Split Asset" });
  const name = split.getByLabel("Name of the New Asset");
  await name.fill("Gate Parts");
  await split.getByRole("checkbox", { name: "gate-open.dat" }).check();
  await split.getByText("1 file goes into the new asset").waitFor();
  await ready(split);
  await split.getByRole("checkbox", { name: "gate-broken.dat" }).press("Enter");
  await split.getByRole("checkbox", { name: "gate-broken.dat" }).check();
  await split.getByText("2 files go into the new asset").waitFor();
  await ready(split);
  // In a text field it does what it does everywhere.
  await name.press("Enter");
  await panel.getByRole("status").getByText("2 files were split off into Gate Parts.").waitFor();
  assert.equal(changes.length, 2);
});

test("AC-U145 Escape closes no form that a person fills in", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", [stone("Gate", "gate", "gate-open")]);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const panel = await open(page, "Gate");
  await button(panel, "Split Asset").click();
  const form = panel.getByRole("form", { name: "Split Asset" });
  const name = form.getByLabel("Name of the New Asset");
  await name.fill("Open Gate");
  for (const text of [
    form.getByRole("heading", { name: "Split Asset" }),
    panel.getByRole("heading", { level: 1 }),
    page.getByRole("heading", { name: "Castle" }),
  ]) {
    await text.click();
    await page.keyboard.press("Escape");
    assert.equal(await name.inputValue(), "Open Gate");
  }
  await button(form, "Cancel").click();
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
});

test("AC-U91 two quick clicks on the words of a checkbox both count", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", [stone("Gate", "gate", "gate-open")]);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const panel = await open(page, "Gate");
  await button(panel, "Split Asset").click();
  const form = panel.getByRole("form", { name: "Split Asset" });
  const box = form.getByRole("checkbox", { name: "gate-open.dat" });
  await form.getByText("gate-open.dat").click();
  assert.ok(await box.isChecked());
  await form.getByText("gate-open.dat").dblclick();
  assert.ok(await box.isChecked(), "It was taken away and chosen again.");
});

test("AC-U99 what was done is told until another asset is opened", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", [
    stone("Gate", "gate", "gate-open"),
    stone("Wall", "wall"),
  ]);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const panel = await open(page, "Gate");
  await button(panel, "Split Asset").click();
  const form = panel.getByRole("form", { name: "Split Asset" });
  await form.getByRole("checkbox", { name: "gate-open.dat" }).check();
  await form.getByLabel("Name of the New Asset").fill("Parts");
  await button(form, "Split Asset").click();
  const note = panel.getByText("1 file was split off into Parts.");
  await note.waitFor();
  await open(page, "Wall");
  await open(page, "Gate");
  assert.equal(await note.count(), 0);
});

const STONES = [
  stone("Gate", "gate", "gate-open"),
  stone("Wall", "wall", "wall-low"),
  stone("Tower", "tower"),
];

test("AC-U99 a form keeps what was typed while another asset is open", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", STONES);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const panel = await open(page, "Gate");
  await button(panel, "Split Asset").click();
  const split = panel.getByRole("form", { name: "Split Asset" });
  await split.getByRole("checkbox", { name: "gate-open.dat" }).check();
  await split.getByLabel("Name of the New Asset").fill("Open Gate");
  await open(page, "Wall");
  assert.equal(await split.count(), 0);
  await button(panel, "Merge").click();
  const merge = panel.getByRole("form", { name: "Merge" });
  await choose(merge, "Tower");

  await page.goBack();
  await panel.getByRole("heading", { level: 1, name: "Gate" }).waitFor();
  await split.waitFor();
  assert.equal(await split.getByLabel("Name of the New Asset").inputValue(), "Open Gate");
  assert.ok(await split.getByRole("checkbox", { name: "gate-open.dat" }).isChecked());
  await page.goForward();
  await merge.waitFor();
  assert.equal(await merge.getByRole("searchbox").inputValue(), "Tower");
  await button(merge, "Merge 2 Assets").waitFor();
});

test("AC-U99 a late answer closes only its own form", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", STONES);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const panel = await open(page, "Gate");
  const changes = watchChanges(page);
  await button(panel, "Merge").click();
  const merge = panel.getByRole("form", { name: "Merge" });
  await choose(merge, "Tower");
  const { promise: held, resolve: release } = deferred();
  await page.route("**/merge", async (route) => {
    await held;
    await route.continue();
  });
  await button(merge, "Merge 2 Assets").click();
  await open(page, "Wall");
  await button(panel, "Split Asset").click();
  const name = panel.getByLabel("Name of the New Asset");
  await name.fill("Low Wall");

  // Who goes back sees that it is still sent, and cannot send it again.
  await page.goBack();
  const send = button(merge, "Merge 2 Assets");
  await send.waitFor();
  assert.equal(await send.getAttribute("aria-disabled"), "true");
  await send.click({ force: true });
  await page.goForward();
  await name.waitFor();
  const answer = page.waitForResponse("**/merge");
  release();
  await answer;
  await page.locator('[data-asset][aria-label^="Tower,"]').waitFor({ state: "detached" });
  assert.equal(await name.inputValue(), "Low Wall");
  await panel.getByRole("heading", { level: 1, name: "Wall" }).waitFor();
  assert.equal(changes.length, 1);
  await open(page, "Gate");
  assert.equal(await merge.count(), 0);
});

test("AC-U99 a merge says whose changes are not saved", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", STONES);
  const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
  const panel = await open(page, "Gate");
  await button(panel, "Edit").click();
  const edit = panel.getByRole("form", { name: "Edit Asset" });
  await edit.getByLabel("Description", { exact: true }).fill("A long text.");
  await button(panel, "Close").click();
  await open(page, "Wall");
  await button(panel, "Merge").click();
  const merge = panel.getByRole("form", { name: "Merge" });
  await choose(merge, "Gate");
  await choose(merge, "Tower");
  const lost = merge
    .getByRole("listitem")
    .filter({ hasText: "Its changes are not saved and will be lost." });
  await lost.waitFor();
  await lost.getByRole("button", { name: "Leave Out Gate" }).waitFor();
  // The one that stays keeps them.
  await merge.getByRole("radio", { name: "Gate", exact: true }).check();
  await lost.waitFor({ state: "detached" });
});
