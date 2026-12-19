import assert from "node:assert/strict";
import { test } from "node:test";

import type { Page } from "playwright-core";

import { ensureLicense } from "../../src/query/licenses.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { openSite, type Site } from "../support/browser.ts";
import {
  boxOf,
  cellsIn,
  focusedCell,
  NO_PREVIEW,
  panelOf,
  plainAssets,
  until,
} from "../support/library-page.ts";
import { confirmShown, editShown, insertCopy, propose } from "../support/licenses.ts";
import { makePng } from "../support/media.ts";
import { addPack } from "../support/searchable-packs.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 844 };
const MARGIN = 400;

const status = (page: Page, text: string) =>
  page.getByRole("main").getByRole("status").filter({ hasText: text });
const scrollTo = (page: Page, top: number) =>
  page.evaluate(`document.querySelector("main").scrollTop = ${top}`);
const assets = (page: Page) => cellsIn(page.getByRole("list", { name: /^Assets of / }));

/** The assets that a person can see a part of, in the order of the page. */
const seen = (page: Page) =>
  page.evaluate<readonly string[]>(`(() => {
    const view = document.querySelector("main").getBoundingClientRect();
    const bar = document.querySelector(".bar").getBoundingClientRect().bottom;
    return [...document.querySelectorAll("[data-asset]")]
      .filter((cell) => {
        const { top, bottom } = cell.getBoundingClientRect();
        return bottom > bar && top < view.bottom;
      })
      .map((cell) => cell.dataset.asset);
  })()`);

async function describePack(site: Site, packId: string, values: Record<string, string>) {
  await site.ctx.db.updateTable("packs").set(values).where("id", "=", packId).execute();
}

test("AC-U95 the page of a pack shows what is known about it", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: {
      "castle.zip": {
        "Walls/Wall.png": await makePng(16, 16),
        "License.txt": "Use it as you like.",
        "readme.html": "<h1>Read me</h1><script>document.title = 'opened'</script>",
      },
    },
  });
  const { id } = await site.ctx.db.selectFrom("packs").select("id").executeTakeFirstOrThrow();
  await describePack(site, id, {
    name: "Castle Walls",
    vendor: "Stone Works",
    version: "2.1",
    source_url: "https://store.example/castle",
    description: "Walls for a castle.",
  });
  const page = await site.open(`/packs/${id}`, { viewport: DESKTOP });
  const main = page.getByRole("main");
  await page.getByRole("heading", { level: 1, name: "Castle Walls" }).waitFor();
  for (const text of ["Stone Works", "Version 2.1", "No license found"]) {
    await main.getByText(text, { exact: true }).first().waitFor();
  }
  const store = main.getByRole("link", { name: "Open the Store Page" });
  assert.equal(await store.getAttribute("href"), "https://store.example/castle");
  assert.equal(await store.getAttribute("rel"), "noreferrer");
  await assets(page).first().waitFor();
  assert.equal(await assets(page).count(), 1);

  await main.getByText("About This Pack").click();
  await main.getByText("Walls for a castle.").waitFor();
  await main.getByText("castle.zip").waitFor();
  await main.getByText("License.txt").waitFor();
  await page.getByRole("link", { name: "Back to Library" }).click();
  await page.waitForURL((url) => url.pathname === "/");
});

test(
  "AC-L16 every term is shown as Yes, No or Not stated with its note",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1));
    const { licenseId: curatedId } = await ensureLicense(site.ctx, { name: "MIT License" });
    // The catalog keeps its own one, and the person gets a copy with these terms.
    const licenseId = await editShown(site.ctx, curatedId, {
      commercial_use: { value: "yes", note: "See <b>section 1</b>." },
      ai_training: { value: "no", note: "Not for AI." },
      resale_as_asset: { value: "unknown", note: null },
    });
    await propose(site.ctx, packId, licenseId);
    await refreshPackStatus(site.ctx, packId);
    const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
    const check = async (place: ReturnType<typeof panelOf>) => {
      const terms = place.locator(".terms > div");
      await terms.first().waitFor();
      const shown = new Map(
        (await terms.allInnerTexts()).map((text) => {
          const [label = "", ...rest] = text.split("\n").filter((line) => line.trim() !== "");
          return [label, rest.join(" ").trim()] as const;
        }),
      );
      assert.deepEqual([...shown.keys()].sort(), LICENSE_TERMS.map(({ label }) => label).sort());
      assert.equal(shown.get("Allows Commercial Use"), "Yes See <b>section 1</b>.");
      assert.equal(shown.get("Allows AI Training"), "No Not for AI.");
      assert.equal(shown.get("Allows Resale as Assets"), "Not stated");
      for (const value of shown.values()) assert.match(value, /^(Yes|No|Not stated)/);
      // Never confirmed here, only on the page of the license.
      await place.getByText("Not confirmed", { exact: true }).first().waitFor();
      await place.getByText("Copy missing", { exact: true }).first().waitFor();
      assert.equal(await place.getByRole("button", { name: /Confirm/ }).count(), 0);
      const link = place.getByRole("link", { name: /^MIT License/ }).first();
      assert.equal(await link.getAttribute("href"), `/licenses/${licenseId}`);
    };
    await page.getByText("About This Pack").click();
    await check(page.locator(".pack-head"));
    await assets(page).first().click();
    await check(panelOf(page));

    await insertCopy(site.ctx, licenseId, { text: "MIT", takenAt: "2026-12-18T00:00:00.000Z" });
    await confirmShown(site.ctx, licenseId, [packId]);
    await page.reload();
    await panelOf(page).getByText("Confirmed", { exact: true }).waitFor();
    assert.equal(await page.getByText("Copy missing").count(), 0);
  },
);

test("AC-U92 an HTML file of a pack is downloaded and not opened", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: {
      "castle.zip": {
        "Wall.png": await makePng(16, 16),
        "License.html": "<script>document.title = 'opened'</script>",
        "Readme.txt": "Hello.",
      },
      "drawn.zip": {
        "Gate.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><script/></svg>',
      },
    },
  });
  const packs = await site.ctx.db.selectFrom("packs").select(["id", "name"]).execute();
  const idOf = (name: string) => packs.find((pack) => pack.name.toLowerCase() === name)?.id;
  const page = await site.open(`/packs/${idOf("castle")}`);
  const tabs: string[] = [];
  page.context().on("page", (tab) => tabs.push(tab.url()));
  await page.getByText("About This Pack").click();
  for (const name of ["License.html", "Readme.txt"]) {
    const coming = page.waitForEvent("download");
    await page.getByRole("link", { name: `Download ${name}` }).click();
    assert.equal((await coming).suggestedFilename(), name);
  }
  await page.goto(`/packs/${idOf("drawn")}`);
  await assets(page).first().click();
  const coming = page.waitForEvent("download");
  await panelOf(page).getByRole("link", { name: "Download Gate.svg" }).click();
  assert.equal((await coming).suggestedFilename(), "Gate.svg");
  assert.deepEqual(tabs, []);
  assert.match(page.url(), /\/packs\//);
});

test(
  "AC-U95 the assets are read 200 at a time, and only those near the view are in the page",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const page = await site.open("about:blank", { viewport: DESKTOP });
    const asked: URL[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/assets")) asked.push(url);
    });
    await page.goto(`/packs/${packId}`);
    await assets(page).first().waitFor();
    assert.ok(asked.length < 5, "The rest is read when a person comes near the end.");
    assert.ok(asked.every((url) => url.searchParams.get("limit") === "200"));
    const reached = new Set<string>();
    for (let top = 0; reached.size < 1000; top += 500) {
      assert.ok(top < 20_000, `The end is reached, after ${reached.size}.`);
      await scrollTo(page, top);
      await until(async () => {
        const [isFull, isNear] = await page.evaluate<[boolean, boolean]>(`(() => {
        const main = document.querySelector("main");
        const { top, bottom } = main.getBoundingClientRect();
        const boxes = [...document.querySelectorAll("[data-asset]")].map((cell) => cell.getBoundingClientRect());
        const isAtEnd = main.scrollTop + main.clientHeight >= main.scrollHeight - 1;
        return [
          isAtEnd || boxes.some((box) => box.bottom >= bottom),
          boxes.every((box) => box.top < bottom + ${MARGIN} && box.bottom > top - ${MARGIN}),
        ];
      })()`);
        return isFull && isNear;
      }, `the assets at ${top}`);
      for (const id of await seen(page)) reached.add(id);
      if (top > 8000) await until(async () => asked.length === 5, "the last part");
    }
    assert.equal(asked.length, 5);
  },
);

test(
  "the search and the filters narrow the pack and stay in the address",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const gems = plainAssets(4, "Gem").map((asset) => ({ ...asset, kind: "icon" as const }));
    const packId = await addPack(site.ctx, "Castle", [...plainAssets(6), ...gems]);
    await addPack(site.ctx, "Other", [{ name: "Horn", paths: ["horn.dat"], kind: "audio_sfx" }]);
    const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
    await status(page, "10 assets").waitFor();
    const choice = (name: string) =>
      page.getByRole("complementary", { name: "Filters" }).getByRole("button", { name });
    await choice("Icons 4").click();
    await status(page, "4 assets").waitFor();
    // What no asset of the pack is cannot be chosen.
    assert.equal(await choice("Sounds").count(), 0);
    await until(async () => (await assets(page).count()) === 4, "the icons");
    await page.getByRole("searchbox", { name: "Search this pack" }).fill("gem 2");
    await status(page, "1 asset").waitFor();
    await page.waitForURL(new RegExp(`/packs/${packId}\\?query=gem\\+2&kind=icon$`));
    await page.reload();
    await status(page, "1 asset").waitFor();
    await page.getByRole("searchbox").fill("nothing at all");
    await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
    await page.getByRole("button", { name: "Clear Search and Filters" }).click();
    await status(page, "10 assets").waitFor();
    assert.equal(new URL(page.url()).search, "");
  },
);

test(
  "AC-U25 the arrow keys reach the assets of a pack that are not in the page yet",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(600));
    const page = await site.open(`/packs/${packId}`, { viewport: PHONE });
    await assets(page).first().focus();
    const first = await focusedCell(page);
    for (let n = 0; n < 40; n += 1) {
      await page.keyboard.press("ArrowDown");
      const box = await boxOf(page.locator("[data-asset]:focus"));
      assert.ok(box.y >= 0 && box.y + box.height <= PHONE.height, `step ${n}`);
    }
    assert.notEqual(await focusedCell(page), first);
    // The focus stays where it was while the list is scrolled far away from it.
    const last = await focusedCell(page);
    await scrollTo(page, 0);
    await until(async () => (await seen(page)).includes(first ?? ""), "the start");
    assert.equal(await focusedCell(page), last);
  },
);

test(
  "AC-U95 the asset at the top stays in view when the cells change their size",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
    await assets(page).first().waitFor();
    await scrollTo(page, 2500);
    await until(async () => (await seen(page)).length > 20, "the cells there");
    const [top = assert.fail()] = await seen(page);
    const size = page.getByRole("slider", { name: "Size" });
    for (const value of ["132", "52", "100"]) {
      await size.fill(value);
      await until(async () => (await seen(page)).includes(top), `the asset at size ${value}`);
    }
    // A window of another width too.
    await page.setViewportSize({ width: 1000, height: 700 });
    await until(async () => (await seen(page)).includes(top), "the asset in a small window");
  },
);

test(
  "AC-U95 many small changes of the size do not add up to another place",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
    await assets(page).first().waitFor();
    await scrollTo(page, 2500);
    await until(async () => (await seen(page)).length > 20, "the cells there");
    const [top = assert.fail()] = await seen(page);
    const cell = page.locator(`[data-asset="${top}"]`);
    const before = await boxOf(cell);
    const size = page.getByRole("slider", { name: "Size" });
    for (const key of ["ArrowRight", "ArrowLeft"]) {
      for (let step = 0; step < 20; step += 1) await size.press(key);
      await until(async () => (await seen(page)).includes(top), `the asset after ${key}`);
    }
    await until(async () => Math.abs((await boxOf(cell)).y - before.y) < 3, "the same height");
  },
);

test(
  "AC-U95 an asset that is opened stays in view while the list makes room",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const page = await site.open(`/packs/${packId}`, { viewport: DESKTOP });
    await assets(page).first().waitFor();
    await scrollTo(page, 2500);
    await until(async () => (await seen(page)).length > 20, "the cells there");
    const shown = await seen(page);
    const id = shown.at(-30) ?? assert.fail();
    const cell = page.locator(`[data-asset="${id}"]`);
    const before = await boxOf(cell);
    await cell.click();
    await panelOf(page).getByRole("heading", { level: 1 }).waitFor();
    await until(async () => Math.abs((await boxOf(cell)).y - before.y) < 3, "the same height");
    await page.keyboard.press("Escape");
    await panelOf(page).waitFor({ state: "detached" });
    await until(async () => (await seen(page)).includes(id), "the asset after closing");
    assert.equal(await focusedCell(page), id);
  },
);

test(
  "AC-U29 a hostile name is text and stays inside its box on the page of a pack",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    for (const name of [
      "W".repeat(300),
      '<img src=x onerror="document.title=1"><b>bold</b>',
      `${"קסם עתיק ".repeat(30)}!`,
    ]) {
      const packId = await addPack(site.ctx, name, [
        { name, paths: [`${name.replaceAll("/", "")}.dat`] },
      ]);
      await describePack(site, packId, { vendor: name, description: name, version: name });
      for (const viewport of [DESKTOP, PHONE]) {
        const page = await site.open(`/packs/${packId}`, { viewport });
        await page.getByRole("heading", { level: 1 }).first().waitFor();
        await page.getByText("About This Pack").click();
        await assets(page).first().click();
        await panelOf(page).getByRole("heading", { level: 1 }).waitFor();
        assert.equal(await page.locator("main img, aside img, b:has-text('bold')").count(), 0);
        for (const place of ["main", ".asset"]) {
          const element = `document.querySelector("${place}")`;
          assert.ok(await page.evaluate(`${element}.scrollWidth <= ${element}.clientWidth`), place);
        }
        await page.close();
      }
    }
  },
);

test("a pack that is gone says so", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/packs/01ARZ3NDEKTSV4RRFFQ69G5FAV", {
    expected: [/404 \(Not Found\)/, NO_PREVIEW],
  });
  await page.getByRole("main").getByRole("alert").waitFor();
  await page.getByRole("link", { name: "Back to Library" }).waitFor();
});
