import assert from "node:assert/strict";
import { test } from "node:test";

import type { Page, Request } from "playwright-core";

import { ensureLicense } from "../../src/query/licenses.ts";
import { assignPackGroup } from "../../src/query/pack-groups.ts";
import { refreshPackStatus, setPackStatus } from "../../src/query/packs.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { openSite, type Site } from "../support/browser.ts";
import { mergeShown } from "../support/grouping.ts";
import {
  boxOf,
  cellOf,
  cellsIn,
  drawn,
  focusedCell,
  NO_PREVIEW,
  openInfo,
  packPanelOf,
  panelOf,
  plainAssets,
  seen,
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

/**
 * Scrolls by a script, which no person can do. The page is told only with the next frame, and a part
 * of the list that arrives before puts the last place back. Then it scrolls again.
 */
async function scrollTo(page: Page, top: number): Promise<void> {
  await until(async () => {
    await page.evaluate(`document.querySelector("main").scrollTop = ${top}`);
    await drawn(page);
    return page.evaluate<boolean>(`(({ scrollTop, scrollHeight, clientHeight }) =>
      Math.abs(scrollTop - Math.min(${top}, scrollHeight - clientHeight)) < 1
    )(document.querySelector("main"))`);
  }, `the scroll to ${top}`);
}
const assets = (page: Page) => cellsIn(page.getByRole("list", { name: /^Assets of / }));

/** Opens the library with one pack alone, with what waits until every part that the page asks for is there. */
async function openPack(site: Site, packId: string) {
  const page = await site.open("about:blank", { viewport: DESKTOP });
  let asked = 0;
  const running = new Set<Request>();
  const end = (request: Request): void => void running.delete(request);
  page.on("requestfinished", end).on("requestfailed", end);
  page.on("request", (request) => {
    if (!new URL(request.url()).pathname.endsWith("/assets")) return;
    asked += 1;
    running.add(request);
  });
  const untilRead = () =>
    until(async () => {
      const before = asked;
      // The page asks for the next part only when it has drawn this one.
      await drawn(page);
      await drawn(page);
      return running.size === 0 && asked === before && (await assets(page).count()) > 0;
    }, "all parts that are asked for");
  await page.goto(`/?packId=${packId}`);
  return { page, untilRead, countAsked: () => asked };
}

/**
 * Answers every read of a list before the page can draw that it reads, as a fast server does when
 * the browser is busy.
 */
const ANSWER_AT_ONCE = `{
  const { fetch } = window;
  window.fetch = async (address, options) => {
    if (!/\\/(assets|shelves)\\?/.test(address)) return fetch(address, options);
    const request = new XMLHttpRequest();
    request.open("GET", address, false);
    request.send();
    const body = new TextEncoder().encode(request.responseText);
    return { status: request.status, arrayBuffer: async () => body.buffer };
  };
}`;

/** Waits until a scroll has shown other cells than this one. Before they are drawn, there is none. */
const untilGoneFrom = (page: Page, id: string) =>
  until(async () => {
    const shown = await seen(page);
    return shown.length > 20 && !shown.includes(id);
  }, "the cells there");

async function describePack(site: Site, packId: string, about: Record<string, string>) {
  const { vendor = null, ...values } = about;
  await site.ctx.db.updateTable("packs").set(values).where("id", "=", packId).execute();
  await assignPackGroup(site.ctx, "vendor", packId, vendor);
}

test(
  "AC-U95 a pack alone has its line, its info and all of its assets",
  TEST_TIMEOUT,
  async (t) => {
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
    const page = await site.open(`/?packId=${id}`, { viewport: DESKTOP });
    const line = page.locator(".shelf-line");
    await line.getByRole("heading", { level: 2, name: "Castle Walls" }).waitFor();
    assert.equal(await page.locator(".shelf-line").count(), 1);
    assert.match(await page.title(), /^Castle Walls/);
    await assets(page).first().waitFor();
    assert.equal(await assets(page).count(), 1);

    const info = await openInfo(page);
    const source = info.getByRole("link", { name: "Source", exact: true });
    assert.equal(await source.getAttribute("href"), "https://store.example/castle");
    assert.equal(await source.getAttribute("rel"), "noreferrer");
    await info.getByRole("definition").getByText("2.1", { exact: true }).waitFor();
    await info.getByText("Walls for a castle.").waitFor();
    await info.getByText("castle.zip").waitFor();
    await info.getByText("License.txt").waitFor();
    assert.equal(await page.getByRole("link", { name: "← Library" }).count(), 0);
  },
);

test(
  "AC-L16 every term is shown as Yes, No or Not Stated, with its note in the info of the pack",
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
    const page = await site.open(`/?packId=${packId}`, { viewport: DESKTOP });
    const check = async (place: ReturnType<typeof panelOf>, hasNotes: boolean) => {
      const terms = place.locator(".all-terms > div");
      await terms.first().waitFor();
      const shown = new Map(
        (await terms.allInnerTexts()).map((text) => {
          const [label = "", ...rest] = text.split("\n").filter((line) => line.trim() !== "");
          return [label, rest.join(" ").trim()] as const;
        }),
      );
      assert.deepEqual([...shown.keys()].sort(), LICENSE_TERMS.map(({ label }) => label).sort());
      assert.equal(shown.get("Commercial Use"), hasNotes ? "Yes See <b>section 1</b>." : "Yes");
      assert.equal(shown.get("AI Training"), hasNotes ? "No Not for AI." : "No");
      assert.equal(shown.get("Resale as Assets"), "Not Stated");
      for (const value of shown.values()) assert.match(value, /^(Yes|No|Not Stated)/);
      // Never confirmed here, only on the page of the license.
      assert.equal(await place.getByRole("button", { name: /Confirm/ }).count(), 0);
      // It narrows the library, and only a notice leads to the page of the license.
      const link = place.locator(`a[href*="licenseId=${licenseId}"]`);
      assert.match((await link.first().textContent()) ?? "", /^MIT License/);
    };
    const info = await openInfo(page);
    await check(info, true);
    await info.getByText("Not Confirmed", { exact: true }).waitFor();
    await info.getByRole("heading", { name: "License Copy Missing" }).waitFor();
    await assets(page).first().click();
    const panel = panelOf(page);
    await check(panel, false);
    // The notices above the license say it already.
    await panel.getByRole("heading", { name: "License Not Confirmed" }).waitFor();
    await panel.getByRole("heading", { name: "License Copy Missing" }).waitFor();
    for (const state of ["Not Confirmed", "Copy Missing"]) {
      assert.equal(await panel.getByText(state, { exact: true }).count(), 0, state);
    }

    await insertCopy(site.ctx, licenseId, { text: "MIT", takenAt: "2026-12-18T00:00:00.000Z" });
    await confirmShown(site.ctx, licenseId, [packId]);
    await page.reload();
    await panel.getByRole("link", { name: "MIT License" }).waitFor();
    assert.equal(await panel.getByText("Confirmed", { exact: true }).count(), 0);
    assert.equal(await page.getByText("Copy Missing").count(), 0);
  },
);

test(
  "AC-U92 an HTML file of a pack is text or a download and never a page",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t, {
      archives: {
        "castle.zip": {
          "Wall.png": await makePng(16, 16),
          "License.html": "<script>document.title = 'opened'</script>",
          "Readme.txt": "Hello.",
        },
        "drawn.zip": {
          "Gate.svg":
            '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><script/></svg>',
        },
      },
    });
    const packs = await site.ctx.db.selectFrom("packs").select(["id", "name"]).execute();
    const idOf = (name: string) => packs.find((pack) => pack.name.toLowerCase() === name)?.id;
    const page = await site.open(`/?packId=${idOf("castle")}`);
    const tabs: string[] = [];
    page.context().on("page", (tab) => tabs.push(tab.url()));
    await openInfo(page);
    await page.getByRole("button", { name: "License.html" }).click();
    await page
      .getByRole("document")
      .getByText("<script>document.title = 'opened'</script>")
      .waitFor();
    const saved = page.waitForEvent("download");
    await page.getByRole("link", { name: "Save File" }).click();
    assert.equal((await saved).suggestedFilename(), "License.html");
    assert.doesNotMatch(await page.title(), /opened/);
    await page.goto(`/?packId=${idOf("drawn")}`);
    await assets(page).first().click();
    const coming = page.waitForEvent("download");
    await panelOf(page).getByRole("link", { name: "Download Gate.svg" }).click();
    assert.equal((await coming).suggestedFilename(), "Gate.svg");
    assert.deepEqual(tabs, []);
    assert.equal(new URL(page.url()).pathname, "/");
  },
);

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
    await page.goto(`/?packId=${packId}`);
    await assets(page).first().waitFor();
    assert.ok(asked.length < 5, "The rest is read when a person comes near the end.");
    assert.ok(asked.every((url) => url.searchParams.get("limit") === "200"));
    const reached = new Set<string>();
    let top = 0;
    for (let tries = 0; reached.size < 1000; tries += 1) {
      assert.ok(tries < 100, `The end is reached, after ${reached.size}.`);
      await scrollTo(page, top);
      await until(async () => {
        const [isFull, isNear] = await page.evaluate<[boolean, boolean]>(`(() => {
        const main = document.querySelector("main");
        const { top, bottom } = main.getBoundingClientRect();
        const boxes = [...document.querySelectorAll("[data-asset]")].map((cell) => cell.getBoundingClientRect());
        // Below the last cells are a gap and some room, so a place just above the end has none there.
        const end = document.querySelector("ul.cells").getBoundingClientRect().bottom;
        const isAtEnd = end - 10 <= bottom;
        return [
          isAtEnd || boxes.some((box) => box.bottom >= bottom),
          boxes.every((box) => box.top < bottom + ${MARGIN} && box.bottom > top - ${MARGIN}),
        ];
      })()`);
        return isFull && isNear;
      }, `the assets at ${top}`);
      for (const id of await seen(page)) reached.add(id);
      // It can be less far than asked for, while the next part is under way.
      top = 500 + (await page.evaluate<number>('document.querySelector("main").scrollTop'));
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
    const page = await site.open(`/?packId=${packId}`, { viewport: DESKTOP });
    await status(page, "10 Assets").waitFor();
    const choice = (name: string) =>
      page.getByRole("complementary", { name: "Filters" }).getByRole("button", { name });
    await choice("Icons 4").click();
    await status(page, "4 Assets").waitFor();
    // What no asset of the pack is stays there, and cannot be chosen (AC-U217).
    assert.equal(await choice("Sounds 0").getAttribute("aria-disabled"), "true");
    await until(async () => (await assets(page).count()) === 4, "the icons");
    await page.getByRole("searchbox", { name: "Search Library" }).fill("gem 2");
    await status(page, "1 Asset").waitFor();
    await page.waitForURL(new RegExp(`/\\?query=gem\\+2&kind=icon&packId=${packId}$`));
    await page.reload();
    await status(page, "1 Asset").waitFor();
    await page.getByRole("searchbox").fill("nothing at all");
    await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
    await page.getByRole("button", { name: "Clear Search and Filters" }).click();
    // The pack is one of the filters.
    await status(page, "11 Assets in 2 Packs").waitFor();
    assert.equal(new URL(page.url()).search, "");
  },
);

test(
  "AC-U25 the arrow keys reach the assets of a pack that are not in the page yet",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(600));
    const page = await site.open(`/?packId=${packId}`, { viewport: PHONE });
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
    const page = await site.open(`/?packId=${packId}`, { viewport: DESKTOP });
    await assets(page).first().waitFor();
    await scrollTo(page, 2500);
    await until(async () => (await seen(page)).length > 20, "the cells there");
    const [top = assert.fail()] = await seen(page, "whole");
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
    const page = await site.open(`/?packId=${packId}`, { viewport: DESKTOP });
    await assets(page).first().waitFor();
    await scrollTo(page, 2500);
    await until(async () => (await seen(page)).length > 20, "the cells there");
    const [top = assert.fail()] = await seen(page, "whole");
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
  "AC-U25 AC-U95 the keyboard in the bar and the filters moves no list",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    for (let n = 0; n < 12; n += 1) await addPack(site.ctx, `Pack ${n}`, plainAssets(60));
    for (const path of ["/", `/?packId=${packId}`]) {
      const page = await site.open(path, { viewport: DESKTOP });
      const place = () => page.evaluate<number>('document.querySelector("main").scrollTop');
      const slider = page.getByRole("slider", { name: "Size" });
      await until(async () => (await seen(page)).length > 20, "the cells");
      // The first part alone can be too short for that.
      await until(async () => {
        await scrollTo(page, 1200);
        return (await place()) === 1200;
      }, "a list that is long enough");
      await drawn(page);
      await slider.focus();
      assert.equal(await place(), 1200, `The slider on ${path} moves nothing.`);
      for (const key of ["Shift+Tab", "Shift+Tab", "Shift+Tab", "Tab", "Tab", "Tab"]) {
        await page.keyboard.press(key);
        await drawn(page);
        assert.equal(await place(), 1200, `${key} on ${path} moves nothing.`);
      }
      assert.equal(await page.evaluate("document.activeElement.type"), "range");

      const last = (await seen(page, "whole")).at(-1) ?? assert.fail();
      await page.evaluate(`{
      const cell = document.querySelector('[data-asset="${last}"]');
      (cell.matches("a") ? cell : cell.querySelector("a")).focus();
    }`);
      for (let n = 0; n < 12; n += 1) {
        await page.keyboard.press("ArrowUp");
        await until(async () => {
          const id = await focusedCell(page);
          return id !== null && (await seen(page, "whole")).includes(id);
        }, `a focus that can be seen on ${path}`);
      }
      if (path !== "/") {
        const before = await place();
        await page.keyboard.press("Shift+Tab");
        await drawn(page);
        // The line of the pack is at the very top of its assets, and has to come into view.
        assert.equal(
          await page.evaluate('document.activeElement.closest(".shelf-line") !== null'),
          true,
        );
        assert.ok((await place()) < before);
        await page.keyboard.press("Tab");
        await drawn(page);
      }
      await page.close();
    }
  },
);

test("AC-U26 back leads to the place in a pack that a person left", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
  const page = await site.open(`/?packId=${packId}`, { viewport: DESKTOP });
  await until(async () => (await seen(page)).length > 20, "the cells");
  const [first = assert.fail()] = await seen(page);
  await scrollTo(page, 2500);
  await untilGoneFrom(page, first);
  const [top = assert.fail()] = await seen(page);
  const height = (await boxOf(page.locator(`[data-asset="${top}"]`))).y;
  await page.getByRole("link", { name: "Licenses" }).click();
  await page.getByRole("heading", { level: 1, name: "Licenses" }).waitFor();
  await page.goBack();
  await until(async () => (await seen(page)).includes(top), "the asset at the top");
  const back = (await boxOf(page.locator(`[data-asset="${top}"]`))).y;
  assert.ok(Math.abs(back - height) < 3);

  // A search and a link start at the top.
  await page.getByRole("searchbox").fill("stone");
  await page.waitForURL("**/?query=stone&**");
  await until(async () => (await seen(page)).includes(first), "the start of the search");
  await scrollTo(page, 2500);
  await untilGoneFrom(page, first);
  await page.getByRole("button", { name: "Clear Search and Filters" }).click();
  await page.locator(".shelf").getByRole("link", { name: "Castle", exact: true }).click();
  await until(async () => (await seen(page)).includes(first), "the start of the pack");
});

test(
  "AC-U26 back leads to the same place in a pack that has to be read again",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const { page, untilRead } = await openPack(site, packId);
    await until(async () => (await seen(page)).length > 20, "the cells");
    const [first = assert.fail()] = await seen(page);
    // Further than the first part, and than what is read ahead of its end.
    for (const top of [2000, 4000, 5500]) {
      await scrollTo(page, top);
      await untilGoneFrom(page, first);
      await untilRead();
    }
    const [top = assert.fail()] = await seen(page, "whole");
    const cell = page.locator(`[data-asset="${top}"]`);
    const before = await boxOf(cell);
    await page.getByRole("link", { name: "Licenses" }).click();
    await page.getByRole("heading", { level: 1, name: "Licenses" }).waitFor();
    // Another change of the library, after which nothing that was read before is used.
    await addPack(site.ctx, "Forest", plainAssets(1, "Tree"));
    await page.clock.fastForward(5000);
    await page.getByRole("button", { name: "Show Changes" }).click();
    await page.getByRole("button", { name: "Show Changes" }).waitFor({ state: "detached" });
    await page.goBack();
    await until(async () => (await seen(page)).includes(top), "the asset at the top");
    await until(async () => Math.abs((await boxOf(cell)).y - before.y) < 3, "the same height");
  },
);

test(
  "AC-U102 Show Changes keeps the place in a pack, also when the asset there is gone",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const { page, untilRead, countAsked } = await openPack(site, packId);
    await assets(page).first().waitFor();
    await scrollTo(page, 1500);
    await until(async () => (await seen(page)).length > 20, "the cells there");
    // More may be read ahead, and then the number of parts is known.
    await untilRead();
    const shown = await seen(page);
    const [stays = assert.fail(), last = assert.fail()] = [shown.at(40), shown.at(-1)];
    const cell = page.locator(`[data-asset="${stays}"]`);
    const before = await boxOf(cell);
    const asked = countAsked();
    // Everything from the first rows that are in view, whichever of them held the place.
    await mergeShown(site.ctx, last, shown.slice(0, 30));
    await page.clock.fastForward(5000);
    await page.getByRole("button", { name: "Show Changes" }).click();
    await page.locator(`[data-asset="${shown[0]}"]`).waitFor({ state: "detached" });
    await until(async () => (await seen(page)).includes(stays), "those after it");
    const after = await boxOf(cell);
    assert.ok(after.y <= before.y && before.y - after.y < 400, "The next one took its place.");
    await untilRead();
    const parts = countAsked() - asked;
    assert.ok(parts <= 5, `No more is read for that than was there, and not ${parts} parts.`);
  },
);

test("AC-U95 the cells fill the view when something above them closes", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const packId = await addPack(site.ctx, "Castle", plainAssets(600));
  for (const viewport of [PHONE, DESKTOP]) {
    const page = await site.open(`/?packId=${packId}`, { viewport });
    await assets(page).first().waitFor();
    // The line above the cells is higher while it has more to say.
    await page.evaluate('document.querySelector(".bar").style.minHeight = "900px"');
    await scrollTo(page, 300);
    await page.evaluate('document.querySelector(".bar").style.minHeight = ""');
    const { y, height } = await boxOf(page.getByRole("main"));
    await until(
      () =>
        page.evaluate<boolean>(`(() => {
          const cells = [...document.querySelectorAll("[data-asset]")];
          return Math.max(...cells.map((cell) => cell.getBoundingClientRect().bottom)) >= ${y + height};
        })()`),
      `the cells as far as the end of the view at ${viewport.width} px`,
    );
    await page.close();
  }
});

test(
  "AC-U95 an asset that is opened stays in view while the list makes room",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const page = await site.open(`/?packId=${packId}`, { viewport: DESKTOP });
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
  "AC-U29 a hostile name is text and stays inside its box in a pack alone",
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
        const page = await site.open(`/?packId=${packId}`, { viewport });
        await assets(page).first().waitFor();
        const assertInside = async (place: string): Promise<void> => {
          const element = `document.querySelector("${place}")`;
          assert.ok(await page.evaluate(`${element}.scrollWidth <= ${element}.clientWidth`), place);
        };
        const info = await openInfo(page);
        assert.equal(await page.locator("main img, dialog img, b:has-text('bold')").count(), 0);
        await assertInside(".side-panel");
        await info.getByRole("button", { name: "Close" }).click();
        await info.waitFor({ state: "detached" });
        // Away from the bars, which lie over both ends of the page (AC-U169).
        await page.evaluate(
          `document.querySelector("[data-asset]").scrollIntoView({ block: "center" })`,
        );
        await assets(page).first().click();
        await panelOf(page).getByRole("heading", { level: 1 }).waitFor();
        assert.equal(await page.locator("main img, aside img, b:has-text('bold')").count(), 0);
        for (const place of ["main", ".side-panel"]) await assertInside(place);
        await page.close();
      }
    }
  },
);

test(
  "AC-U25 AC-U95 the cell that the arrows reach stays in view when the list changes at once",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const { page, untilRead } = await openPack(site, packId);
    await until(async () => (await seen(page)).length > 20, "the cells");
    await untilRead();
    // At the very top there is no place to go back to.
    await scrollTo(page, 600);
    await drawn(page);
    await untilRead();
    const last = (await seen(page, "whole")).at(-1) ?? assert.fail();
    // All in one task, so the browser has not told the scroll yet when the cells change their size.
    await page.evaluate(`{
      const cell = document.querySelector('[data-asset="${last}"]');
      (cell.matches("a") ? cell : cell.querySelector("a")).focus({ preventScroll: true });
      for (let n = 0; n < 8; n += 1)
        document.activeElement.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      const slider = document.querySelector("input[type=range]");
      const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      set.call(slider, "92");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
    await drawn(page);
    await drawn(page);
    const id = (await focusedCell(page)) ?? assert.fail();
    assert.notEqual(id, last);
    assert.ok((await seen(page, "whole")).includes(id), "What has the focus can be seen whole.");
  },
);

test(
  "AC-U101 the focus stays on an asset of a pack that is scrolled away",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(1000));
    const { page, untilRead } = await openPack(site, packId);
    await until(async () => (await seen(page)).length > 20, "the cells");
    const [first = assert.fail(), second = assert.fail(), third = assert.fail()] = await seen(page);
    await page.evaluate(`{
    const cell = document.querySelector('[data-asset="${first}"]');
    (cell.matches("a") ? cell : cell.querySelector("a")).focus();
  }`);
    // A part that arrives in the moment of a scroll by a script would put the last place back.
    await untilRead();
    for (const top of [1500, 3000]) {
      await scrollTo(page, top);
      await untilGoneFrom(page, first);
      await untilRead();
      assert.equal(await focusedCell(page), first);
    }
    assert.equal(await page.locator(`[data-asset="${third}"]`).count(), 0, "Others are not kept.");
    await page.keyboard.press("ArrowRight");
    await until(async () => (await focusedCell(page)) === second, "the next one");
    await until(async () => (await seen(page)).includes(second), "a view of it");
  },
);

test(
  "AC-U105 a search without an answer keeps the assets of a pack, and a failed count is told",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const all = [...plainAssets(3, "Wall"), ...plainAssets(4, "Pine")];
    const packId = await addPack(site.ctx, "Castle", all);
    const page = await site.open(`/?packId=${packId}`, { expected: [/Failed to load resource/] });
    const untilCells = (count: number) =>
      until(async () => (await assets(page).count()) === count, `${count} cells`);
    await untilCells(7);
    const error = { error: { code: "internal", message: "Something went wrong." } };
    await page.route(/\/(facets|assets)\?.*query=pine/, (route) =>
      route.fulfill({ status: 500, json: error }),
    );
    await page.getByRole("searchbox").fill("pine");
    await status(page, "The number of matches could not be read.").waitFor();
    await page.getByRole("alert").getByText("Something went wrong.").waitFor();
    assert.equal(await assets(page).count(), 7);
    await page.unrouteAll();
    await page.getByRole("button", { name: "Count Again" }).click();
    await status(page, "4 Assets").waitFor();
    await page.getByRole("button", { name: "Try Again" }).click();
    await untilCells(4);
  },
);

test(
  "AC-U162 the info of a pack shows its notices until they are settled",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t, {
      archives: { "castle.zip": { "Wall.png": await makePng(16, 16) } },
    });
    const { id: packId } = await site.ctx.db
      .selectFrom("packs")
      .select("id")
      .executeTakeFirstOrThrow();
    await setPackStatus(site.ctx, packId, "analyzed");
    const { licenseId } = await ensureLicense(site.ctx, {
      name: "Example License",
      url: "https://example.com/license",
    });
    await propose(site.ctx, packId, licenseId);
    const page = await site.open(`/?packId=${packId}&info=pack:${packId}`, { viewport: DESKTOP });
    const notices = page.getByRole("list", { name: "Notices" }).locator(".notice");
    await notices.first().waitFor();
    const titles = () => notices.getByRole("heading").allInnerTexts();
    assert.deepEqual(await titles(), [
      "Not Reviewed",
      "License Not Confirmed",
      "License Copy Missing",
    ]);

    for (const title of ["Not Reviewed", "License Copy Missing"]) {
      const notice = notices.filter({ hasText: title });
      await notice.getByRole("button", { name: "Dismiss" }).click();
      await notice.waitFor({ state: "detached" });
    }
    assert.deepEqual(await titles(), ["License Not Confirmed"]);
    await confirmShown(site.ctx, licenseId, [packId]);
    await page.goto("/inbox");
    await page.getByText("Nothing to Do").waitFor();
    await page.goBack();
    await packPanelOf(page).getByRole("heading", { level: 1, name: "Castle" }).waitFor();
    assert.equal(await notices.count(), 0);
  },
);

test(
  "AC-U169 the bars cover no cell at the top and at the end of a pack",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Castle", plainAssets(150));
    for (const viewport of [PHONE, { width: 1440, height: 900 }]) {
      const page = await site.open(`/?packId=${packId}`, { viewport });
      await assets(page).first().waitFor();
      const line = page.locator(".bar");
      // Scrolled to by the keyboard, which does not know what lies over the page.
      await assets(page).first().focus();
      const [first, above] = [await boxOf(assets(page).first()), await boxOf(line)];
      assert.ok(first.y >= above.y + above.height, `The first one at ${viewport.width} px.`);
      const last = cellOf(page, "Stone 149");
      await until(async () => {
        await scrollTo(page, 1e6);
        return (await last.count()) === 1;
      }, "the last asset");
      const { y, height } = await boxOf(last);
      const tabs = await boxOf(page.getByRole("navigation", { name: "Main" }));
      const end = viewport === PHONE ? tabs.y : viewport.height;
      assert.ok(y + height <= end, `The last one at ${viewport.width} px ends at ${y + height}.`);
      assert.ok(end - y - height < 60, `There is little room below it at ${viewport.width} px.`);
      await page.close();
    }
  },
);

test("AC-U218 a pack that is gone has a chip without its name", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(3));
  const page = await site.open("/?packId=01ARZ3NDEKTSV4RRFFQ69G5FAV", {
    expected: [/404 \(Not Found\)/, NO_PREVIEW],
  });
  await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
  await page
    .getByRole("list", { name: "Filters" })
    .getByRole("button", { name: "Remove No Assets" })
    .click();
  await status(page, "3 Assets in 1 Pack").waitFor();
});

for (const list of ["pack", "library"] as const) {
  const title = `AC-U131 the list of a ${list} is read on also when each part is there at once`;
  test(title, TEST_TIMEOUT, async (t) => {
    const site = await openSite(t);
    const packId = await addPack(site.ctx, "Quarry", plainAssets(2000));
    for (let n = 0; n < 130; n += 1) await addPack(site.ctx, `Pack ${n}`, plainAssets(1));
    // So high that the end is still near when the second part is there.
    const page = await site.open("about:blank", { viewport: { width: 1400, height: 9000 } });
    await page.addInitScript(ANSWER_AT_ONCE);
    await page.goto(list === "pack" ? `/?packId=${packId}` : "/");
    await until(
      () =>
        page.evaluate<boolean>(`(({ scrollHeight, clientHeight }) =>
          scrollHeight >= clientHeight + 2000
        )(document.querySelector("main"))`),
      "enough below the view",
    );
  });
}
