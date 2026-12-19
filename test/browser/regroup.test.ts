import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import type { Context } from "../../src/context.ts";
import { writeFields } from "../../src/query/fields.ts";
import { setAssetStatus } from "../../src/query/regroup.ts";
import { openSite } from "../support/browser.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import { panelOf, until } from "../support/library-page.ts";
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
  await form.getByRole("searchbox", { name: "Find assets of this pack" }).fill(name);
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
  await split.getByLabel("Name of the new asset").fill("Gate Parts");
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
  await told.getByText("What a person had written and Gate does not have:").waitFor();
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
  await split.getByLabel("Name of the new asset").fill("Open Gate");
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
  assert.equal(await split.getByLabel("Name of the new asset").inputValue(), "Open Gate");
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
    .getByText(/under different licenses/)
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
  await form.getByLabel("Name of the new asset").fill("Open Gate");
  await page.context().clearCookies();
  await button(form, "Split Asset").click();
  await logIn();
  await form
    .getByRole("alert")
    .getByText(/session had ended/)
    .waitFor();
  assert.equal(await form.getByLabel("Name of the new asset").inputValue(), "Open Gate");
  await button(form, "Split Asset").click();
  await panel.getByRole("status").getByText("1 file was split off into Open Gate.").waitFor();
});
