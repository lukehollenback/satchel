import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { recordFilePresence } from "../../src/query/assets.ts";
import { recordProvenance } from "../../src/query/fields.ts";
import { getFile } from "../../src/query/pack-files.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { openSite, type Site } from "../support/browser.ts";
import { makeFont } from "../support/fonts.ts";
import {
  boxOf,
  cellsIn,
  endSessionAt,
  focusedCell,
  NO_PREVIEW,
  panelOf,
  plainAssets,
  shelfOf,
  until,
} from "../support/library-page.ts";
import { licenseIdOf, propose } from "../support/licenses.ts";
import { makePng, makeWav } from "../support/media.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PASSWORD = "correct horse";
const PHONE = { width: 390, height: 844 };

const cellOf = (page: Page, name: string | RegExp): Locator =>
  page.locator("[data-asset]").and(page.getByLabel(name));

/** Opens an asset from the library as a person does, and waits for its panel. */
async function openAsset(page: Page, name: string): Promise<Locator> {
  await cellOf(page, name).click();
  const panel = panelOf(page);
  await panel.getByRole("heading", { level: 1, name }).waitFor();
  return panel;
}

async function assetNamed({ ctx }: Site, name: string): Promise<string> {
  const query = ctx.db.selectFrom("assets").select("id").where("name", "=", name);
  return (await query.executeTakeFirstOrThrow()).id;
}

test(
  "AC-U91 the panel keeps its asset after a reload and gives the focus back when it closes",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(30));
    for (const viewport of [DESKTOP, PHONE]) {
      for (const path of ["/", `/?packId=${packId}`]) {
        const page = await site.open(path, { viewport });
        const cell = cellOf(page, /^Stone 4,/);
        await cell.focus();
        const id = await focusedCell(page);
        await page.keyboard.press("Enter");
        const panel = panelOf(page);
        await panel.getByRole("heading", { level: 1, name: "Stone 4" }).waitFor();
        const isInPanel = () =>
          page.evaluate<boolean>('document.activeElement.closest(".side-panel") !== null');
        await until(isInPanel, "the focus in the panel");

        await page.reload();
        await panel.getByRole("heading", { level: 1, name: "Stone 4" }).waitFor();
        assert.equal(new URL(page.url()).searchParams.get("asset"), id);
        // On a phone nothing beside the sheet can be used.
        const isSheet = viewport === PHONE;
        assert.equal(await isInPanel(), isSheet, "A reload leaves the focus alone.");
        // The focus goes back to it, so it has to be there.
        await cell.waitFor();
        await panel.getByRole("button", { name: "Close" }).click();
        await panel.waitFor({ state: "detached" });
        assert.equal(await focusedCell(page), id);

        // Back opens it again, and Escape closes it too.
        await page.goBack();
        await panel.getByRole("heading", { level: 1, name: "Stone 4" }).waitFor();
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
        assert.equal(await focusedCell(page), id);
        await page.close();
      }
    }
  },
);

test("the panel follows from one asset to the next", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(3));
  const page = await site.open("/", { viewport: DESKTOP });
  await openAsset(page, "Stone 0");
  const panel = await openAsset(page, "Stone 2");
  await panel.getByText("Stone-2.dat").first().waitFor();
  assert.equal(await panel.getByText("Stone-0.dat").count(), 0);
  assert.equal(await page.locator("[data-asset][aria-current]").count(), 1);
  await panel.getByRole("link", { name: "Pack Castle", exact: true }).click();
  await page.waitForURL(/\/\?packId=\w{26}&asset=\w{26}$/);
  await panel.getByRole("heading", { level: 1, name: "Stone 2" }).waitFor();
});

test("AC-U93 pixel art is enlarged by whole numbers on every ground", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: {
      "gems.zip": {
        "Gem.png": await makePng(16, 24, "#ff0000"),
        "Pearl.png": await makePng(16, 16),
      },
    },
  });
  for (const deviceScaleFactor of [1, 2]) {
    const page = await site.open("/", { viewport: DESKTOP, deviceScaleFactor });
    const panel = await openAsset(page, "Gem");
    const picture = panel.getByRole("img", { name: "Gem" }).locator("img");
    await picture.waitFor();
    await until(async () => (await boxOf(picture)).width > 100, "the picture at its size");
    const { width, height } = await boxOf(picture);
    const times = (width * deviceScaleFactor) / 16;
    assert.ok(Math.abs(times - Math.round(times)) < 0.01, `${times} times`);
    assert.ok(Math.abs((height * deviceScaleFactor) / 24 - times) < 0.01);
    assert.equal(
      await page.evaluate(`getComputedStyle(document.querySelector(".stage img")).imageRendering`),
      "pixelated",
    );
    await panel.getByText("16 × 24").waitFor();

    const grounds = new Set<string>();
    for (const ground of ["Light", "Dark", "Checks", "Grey"]) {
      const button = panel.getByRole("button", { name: ground, exact: true });
      await button.click();
      assert.equal(await button.getAttribute("aria-pressed"), "true");
      assert.equal(await panel.locator('.grounds [aria-pressed="true"]').count(), 1);
      grounds.add(
        await page.evaluate(
          `(({ backgroundColor, backgroundImage }) => backgroundColor + backgroundImage)(getComputedStyle(document.querySelector(".stage")))`,
        ),
      );
    }
    assert.equal(grounds.size, 4);
    // Its contrast would be another one on each ground.
    assert.equal(await panel.locator(".stage[data-ground]").innerText(), "", "No text is there.");

    // The next asset has the one that was chosen last.
    await panel.getByRole("button", { name: "Dark", exact: true }).click();
    const next = await openAsset(page, "Pearl");
    const dark = next.getByRole("button", { name: "Dark", exact: true });
    assert.equal(await dark.getAttribute("aria-pressed"), "true");
  }
});

test("AC-Q7 an animation plays on the asset page", TEST_TIMEOUT, async (t) => {
  const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffff00"];
  const frames = await Promise.all(
    colors.map(async (color, n) => [`walk_0${n}.png`, await makePng(16, 16, color)] as const),
  );
  const site = await openSite(t, { archives: { "knight.zip": Object.fromEntries(frames) } });
  const seeAll = async (stage: Locator): Promise<void> => {
    const seen = new Set<string>();
    await until(async () => {
      seen.add((await stage.screenshot()).toString("base64"));
      return seen.size >= 3;
    }, "the frames of the animation");
  };
  const open = async (reducedMotion: "reduce" | "no-preference") => {
    const page = await site.open("/", { viewport: DESKTOP, reducedMotion });
    await page.locator("[data-asset]").click();
    const stage = panelOf(page).locator(".stage");
    await stage.locator("img, canvas").first().waitFor();
    return { stage, button: (name: string) => panelOf(page).getByRole("button", { name }) };
  };
  const { stage, button } = await open("no-preference");
  await seeAll(stage);
  await button("Pause").click();
  await stage.locator("canvas").waitFor();
  await stage.locator("img").waitFor({ state: "detached" });
  await button("Play").click();
  await seeAll(stage);

  const calm = await open("reduce");
  await calm.stage.locator("canvas").waitFor();
  assert.equal(await calm.stage.locator("img").count(), 0);
  await calm.button("Play").click();
  await seeAll(calm.stage);
});

test("AC-Q6 a failed preview shows the kind and says why", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: { "mixed.zip": { "Broken.png": "This is no picture.", "Notes.dat": "Some bytes." } },
  });
  const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  const broken = await openAsset(page, "Broken");
  const stage = broken.locator(".stage");
  await stage.getByText("Sprite", { exact: true }).waitFor();
  const answer = await page.evaluate<string>(
    `fetch("/api/v1/assets/${await assetNamed(site, "Broken")}/preview?size=1024")
      .then((response) => response.json()).then(({ error }) => error.message)`,
  );
  await stage.getByText(answer, { exact: true }).waitFor();
});

test("AC-U104 a preview that does not come is told in the panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: { "castle.zip": { "Wall.png": await makePng(16, 16) } },
  });
  const asset = await site.ctx.db
    .selectFrom("assets")
    .select(["id", "pack_id"])
    .executeTakeFirstOrThrow();
  const page = await site.open("about:blank");
  // Nobody ever answers.
  await page.route(/\/preview/, () => {});
  await page.goto(`/?packId=${asset.pack_id}&asset=${asset.id}`);
  await panelOf(page).getByRole("heading").first().waitFor();
  const waiting = panelOf(page).getByText("The picture is not there yet.");
  assert.equal(await waiting.count(), 0, "Not at once, or it would flash.");
  await page.clock.fastForward(1000);
  await waiting.waitFor();
});

test("AC-U94 Copy Path copies the path, also without https", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const path = "Walls/Old (2)/Stone & Moss.dat";
  await addPack(site.ctx, "Castle", [{ name: "Moss", paths: [path] }]);
  for (const isSecure of [true, false]) {
    const page = await site.open("about:blank", { viewport: DESKTOP });
    // As on an address at home, where a browser does not give a page the clipboard.
    if (!isSecure) {
      await page.addInitScript(
        "Object.defineProperty(navigator, 'clipboard', { value: undefined })",
      );
    }
    await page.goto("/");
    const panel = await openAsset(page, "Moss");
    await panel.getByRole("button", { name: "Copy Path" }).click();
    await panel.getByRole("button", { name: "Copied Path" }).waitFor();
    const search = page.getByRole("searchbox");
    await search.focus();
    await page.keyboard.press("ControlOrMeta+V");
    assert.equal(await search.inputValue(), path);
  }
});

test("AC-U94 AC-U162 a name that an agent chose is marked", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(2));
  const id = await assetNamed(site, "Stone 1");
  const agent = withActor(site.ctx, { source: "agent", name: "indexer" });
  await recordProvenance(agent, "asset", [id], ["name"]);
  const page = await site.open("/", { viewport: DESKTOP });
  const named = await openAsset(page, "Stone 1");
  await named.getByText("Name Not Checked").waitFor();
  const other = await openAsset(page, "Stone 0");
  assert.equal(await other.getByText("Name Not Checked").count(), 0);
});

test("the files of an asset are listed with their sizes", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const paths = Array.from({ length: 120 }, (_, n) => `walk/${String(n).padStart(3, "0")}.dat`);
  await addPack(site.ctx, "Castle", [{ name: "Walk", paths }]);
  await site.ctx.db
    .updateTable("files")
    .set({ missing: 1 })
    .where("rel_path", "=", "walk/001.dat")
    .execute();
  const page = await site.open("/", { viewport: DESKTOP });
  const panel = await openAsset(page, "Walk");
  await panel.getByRole("heading", { name: "120 Files" }).waitFor();
  const files = panel.locator(".file-list > li");
  assert.equal(await files.count(), 50);
  assert.match(await files.first().innerText(), /000\.dat.*1 B/s);
  await files.nth(1).getByText("Missing", { exact: true }).waitFor();
  assert.equal(await files.nth(1).getByRole("link").count(), 0);
  await panel.getByRole("button", { name: "Show All 120 Files" }).click();
  await files.nth(119).waitFor();
});

test("AC-U91 the second click of a double-click does nothing else", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(60));
  const page = await site.open("/", { viewport: DESKTOP });
  // The panel comes under the pointer with the first click.
  const { x, y, width } = await boxOf(cellsIn(shelfOf(page, "Castle")).nth(13));
  const id = await cellsIn(shelfOf(page, "Castle")).nth(13).getAttribute("data-asset");
  await page.mouse.dblclick(x + width / 2, y + 10);
  await panelOf(page).getByRole("heading", { level: 1 }).waitFor();
  await page.waitForURL((url) => url.searchParams.get("asset") === id);
  await panelOf(page).getByRole("button", { name: "Close" }).dblclick();
  await panelOf(page).waitFor({ state: "detached" });
  assert.equal(new URL(page.url()).search, "");

  // On a phone "Close" comes to where a cell is, and the second click is on it.
  const phone = await site.open(`/?packId=${packId}`, { viewport: PHONE });
  await phone.locator("[data-asset]").first().click();
  const close = panelOf(phone).getByRole("button", { name: "Close" });
  const place = await boxOf(close);
  await close.click();
  await panelOf(phone).waitFor({ state: "detached" });
  const [left, top] = [place.x + place.width / 2, place.y + place.height / 2];
  const isOnCell = () =>
    phone.evaluate<boolean>(
      `document.elementFromPoint(${left}, ${top})?.closest("[data-asset]") != null`,
    );
  for (let tries = 0; tries < 50 && !(await isOnCell()); tries += 1) {
    await phone.evaluate('document.querySelector("main").scrollTop += 10');
  }
  assert.ok(await isOnCell());
  await phone.mouse.dblclick(left, top);
  await panelOf(phone).getByRole("heading", { level: 1 }).waitFor();
  assert.match(new URL(phone.url()).search, /asset=/);
});

test(
  "AC-U98 audio plays with the controls of the browser and shows its length",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t, {
      archives: {
        "sounds.zip": { "Door Slam.wav": makeWav(3), "Broken.wav": makeWav(1).subarray(0, 30) },
      },
    });
    const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    const panel = await openAsset(page, "Door Slam");
    await panel.getByText("0:03", { exact: true }).waitFor();
    const audio = 'document.querySelector("audio")';
    assert.equal(await page.evaluate(`${audio}.controls`), true);
    await page.evaluate(`${audio}.muted = true`);
    await page.evaluate(`${audio}.play()`);
    await until(() => page.evaluate<boolean>(`${audio}.currentTime > 0.1`), "the sound");
    assert.equal(await page.evaluate(`Math.round(${audio}.duration)`), 3);

    const broken = await openAsset(page, "Broken");
    await broken.getByText("This browser cannot play the file.").waitFor();
    await broken.locator(".stage").getByText("Sound", { exact: true }).waitFor();
  },
);

test("a font shows its sample", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: { "letters.zip": { "Runes.ttf": makeFont("triangle", ["A", "z"]) } },
  });
  const page = await site.open("/", { viewport: DESKTOP });
  const panel = await openAsset(page, "Runes");
  await panel.getByRole("img", { name: "Runes" }).locator("img").waitFor();
  await panel.getByText("Font", { exact: true }).waitFor();
});

test("AC-U144 a sound that cannot be read says why and comes back", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    env: { UI_PASSWORD: PASSWORD },
    archives: { "sounds.zip": { "Door.wav": makeWav(3), "Gone.wav": makeWav(2) } },
  });
  const page = await site.open("/", {
    viewport: DESKTOP,
    expected: [NO_PREVIEW, /401 \(Unauthorized\)/, /410 \(Gone\)/, /net::ERR_FAILED/],
  });
  const dialog = page.getByRole("dialog", { name: "Log In" });
  const logIn = async () => {
    await dialog.getByLabel("Password").fill(PASSWORD);
    await dialog.getByRole("button", { name: "Log In" }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  await logIn();
  const { files } = await getAsset(site.ctx, await assetNamed(site, "Gone"));
  await rm(join(site.root, "library", (await getFile(site.ctx, files[0]?.id ?? "")).path));
  const gone = await openAsset(page, "Gone");
  await gone
    .locator(".stage")
    .getByText(/Gone\.wav" is missing/)
    .waitFor();
  assert.equal(await page.getByText("This browser cannot play the file.").count(), 0);

  // The session ends after the asset was read, so it is the sound that is refused.
  await endSessionAt(page, "**/content");
  await openAsset(page, "Door");
  await logIn();
  await until(
    () => page.evaluate<boolean>('document.querySelector("audio")?.duration > 2.9'),
    "the sound after the login",
  );
});

test("AC-U178 the pack stands at the top and narrows the library", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(3));
  await addPack(site.ctx, "Forest", [{ name: "Oak", paths: ["oak.dat"] }]);
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open("/", { viewport });
    const panel = await openAsset(page, "Stone 1");
    const link = panel.getByRole("link", { name: "Pack Castle", exact: true });
    const [pack, stage] = [await boxOf(link), await boxOf(panel.locator(".stage"))];
    assert.ok(pack.y < stage.y, "It is above the picture.");
    await link.click();
    await page.waitForURL((url) => url.searchParams.get("packId") === packId);
    // A sheet would lie over the library.
    if (viewport === PHONE) await panel.waitFor({ state: "detached" });
    else await panel.getByRole("heading", { level: 1, name: "Stone 1" }).waitFor();
    await cellOf(page, "Oak").waitFor({ state: "detached" });
    await page.close();
  }
});

test("AC-U178 the info of the pack and the license is one press away", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(3));
  const license = await licenseIdOf(site.ctx, "mit");
  await propose(site.ctx, packId, license);
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open("/", { viewport });
    for (const [name, info] of [
      ["Castle", `pack:${packId}`],
      ["MIT License", `license:${license}`],
    ] as const) {
      const panel = await openAsset(page, "Stone 1");
      await panel.getByRole("button", { name: `Info About ${name}`, exact: true }).click();
      const shown = page.locator(".side-panel");
      await shown.getByRole("heading", { level: 1, name, exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("info"), info);
      await page.goBack();
      await panel.getByRole("heading", { level: 1, name: "Stone 1" }).waitFor();
      await panel.getByRole("button", { name: "Close" }).click();
      await panel.waitFor({ state: "detached" });
    }
    await page.close();
  }
});

test("AC-U178 a long name of a pack takes two lines", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", [{ name: "Gate", paths: ["gate.dat"] }]);
  const long = "Great Castle of the Northern Hills and ".repeat(6).trim();
  await addPack(site.ctx, long, [{ name: "Wall", paths: ["wall.dat"] }]);
  for (const viewport of [DESKTOP, PHONE]) {
    const page = await site.open("/", { viewport });
    const nameIn = (panel: Locator, name: string) =>
      panel.getByRole("link", { name: `Pack ${name}`, exact: true }).locator("bdi");
    const gate = await openAsset(page, "Gate");
    const { height: line } = await boxOf(nameIn(gate, "Castle"));
    await gate.getByRole("button", { name: "Close" }).click();
    await gate.waitFor({ state: "detached" });
    const panel = await openAsset(page, "Wall");
    const name = await boxOf(nameIn(panel, long));
    assert.equal(Math.round(name.height), Math.round(2 * line));
    // Only "Info" stands beside it. Its glyph ends where the picture below it ends, so its ground is
    // a little wider.
    const info = await boxOf(panel.getByRole("button", { name: `Info About ${long}` }));
    const stage = await boxOf(panel.locator(".stage"));
    assert.ok(Math.abs(stage.x + stage.width - (info.x + info.width)) < 6, "It has the width.");
    await page.close();
  }
});

test("AC-U161 the panel says once that a license is missing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packs = [
    await addPack(site.ctx, "Castle", [{ name: "Gate", paths: ["gate.dat"], status: "ignored" }]),
    await addPack(site.ctx, "Village", [{ name: "Wall", paths: ["wall.dat"] }]),
  ];
  for (const packId of packs) await refreshPackStatus(site.ctx, packId);
  const isSaidBy = async (name: string) => {
    const id = await assetNamed(site, name);
    const page = await site.open(`/?asset=${id}`, { viewport: DESKTOP });
    const panel = panelOf(page);
    await panel.getByRole("heading", { level: 1, name }).waitFor();
    const missing = panel.getByText("No License", { exact: true });
    await missing.waitFor();
    return {
      card: await panel.locator(".license-card").getByText("No License").count(),
      notice: await panel.locator(".notice").getByText("No License").count(),
      ignored: await panel.getByText("Ignored", { exact: true }).count(),
    };
  };
  // Nothing asks for the license of a pack that was set aside.
  assert.deepEqual(await isSaidBy("Gate"), { card: 1, notice: 0, ignored: 1 });
  assert.deepEqual(await isSaidBy("Wall"), { card: 0, notice: 1, ignored: 0 });
});

test("AC-U170 the asset is a sheet from the bottom on a phone", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", [{ name: "Gate", paths: ["gate.dat", "gate-open.dat"] }]);
  const page = await site.open("/", { viewport: PHONE });
  const panel = await openAsset(page, "Gate");
  const { y, height } = await boxOf(panel);
  assert.equal(Math.round(y + height), PHONE.height);
  assert.ok(y > 0, "What is below it can be touched to close it.");
  // What was chosen in a form is not lost with a tap or a key.
  await panel.getByRole("button", { name: "Split Asset" }).click();
  const box = panel.getByRole("checkbox", { name: "gate-open.dat" });
  await box.check();
  await page.mouse.click(PHONE.width / 2, 5);
  await page.keyboard.press("Escape");
  assert.ok(await box.isChecked());
  await panel.getByRole("button", { name: "Cancel" }).click();
  await page.mouse.click(PHONE.width / 2, 5);
  await panel.waitFor({ state: "detached" });
});

test("AC-U94 the path of a file begins below the folder of all", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", [
    { name: "Gate", paths: ["walls/gate/open.dat", "walls/gate/old/shut.dat"] },
  ]);
  const page = await site.open("/", { viewport: DESKTOP });
  const files = (await openAsset(page, "Gate")).locator(".file-list bdi");
  assert.deepEqual((await files.allInnerTexts()).sort(), ["old/shut.dat", "open.dat"]);
});

test(
  "AC-U161 AC-U162 an asset shows its own notices first, as the Inbox has them",
  TEST_TIMEOUT,
  async (t) => {
    // Real files, because a scan finds out about any that are not on the disk.
    const picture = await makePng(16, 16);
    const site = await openSite(t, {
      archives: { "castle.zip": { "Gate.png": picture, "Wall.png": picture } },
    });
    const id = await assetNamed(site, "Gate");
    const agent = withActor(site.ctx, { source: "agent", name: "indexer" });
    await recordProvenance(agent, "asset", [id], ["name"]);
    const { files, packId } = await getAsset(site.ctx, id);
    const fileIds = files.map((file) => file.id);
    const { path } = await getFile(site.ctx, fileIds[0] ?? "");
    await recordFilePresence(site.ctx, packId, { gone: fileIds, returned: [] });
    await rm(join(site.root, "library", path));

    const inbox = await site.open("/inbox", { viewport: DESKTOP });
    const inInbox = inbox.locator(".notice").filter({ hasText: "File Missing" });
    await inInbox.getByRole("link", { name: "Gate" }).waitFor();
    const page = await site.open(`/?asset=${id}`, {
      viewport: DESKTOP,
      expected: [NO_PREVIEW, /410 \(Gone\)/],
    });
    const notices = panelOf(page).getByRole("list", { name: "Notices" }).locator(".notice");
    const missing = notices.filter({ hasText: "File Missing" });
    await missing.waitFor();
    const titles = await notices.getByRole("heading").allInnerTexts();
    assert.deepEqual(titles.slice(0, 2).sort(), ["File Missing", "Name Not Checked"]);
    assert.ok(titles.includes("No License"), "Those of its pack come after them.");
    for (const part of [".tile", "h2", ".fact"]) {
      assert.equal(
        await missing.locator(part).innerHTML(),
        await inInbox.locator(part).innerHTML(),
        part,
      );
    }
    // The person is there already.
    assert.equal(await missing.getByRole("link").count(), 0);

    await missing.getByRole("button", { name: "Dismiss" }).click();
    await missing.waitFor({ state: "detached" });
    await inbox.reload();
    await inbox.getByRole("heading", { level: 1 }).waitFor();
    await inbox.locator(".notice").first().waitFor();
    assert.equal(await inInbox.count(), 0);
  },
);
