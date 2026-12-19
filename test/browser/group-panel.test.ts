import assert from "node:assert/strict";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";

import { getPack } from "../../src/query/pack-details.ts";
import { getPackGroup, renamePackGroup } from "../../src/query/pack-groups.ts";
import { getTagNamed, renameTag } from "../../src/query/tag-edits.ts";
import { openSite } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { editPackShown } from "../support/edits.ts";
import {
  boxOf,
  drawn,
  openerOf,
  plainAssets,
  until,
  untilFocused,
  waitForPacks,
} from "../support/library-page.ts";
import { addPack } from "../support/searchable-packs.ts";
import { button, DESKTOP, field, gone, PHONE } from "../support/side-panels.ts";
import { watchChanges } from "../support/watch-changes.ts";

// The names of collections, vendors and tags, and what becomes of them (spec §11, AC-U191).

const TEST_TIMEOUT = { timeout: 60_000 };

const panelOf = (page: Page): Locator => page.locator(".side-panel");
/** The panel with the info of this one, and not with a form. */
const infoOf = (page: Page, name: string): Locator =>
  panelOf(page).filter({ has: page.getByRole("heading", { level: 1, name, exact: true }) });
const editOf = (page: Page): Locator => button(panelOf(page), "Edit");

/** The library narrowed to these tags, with the panel of the first. */
function pathOf(tags: readonly string[]): string {
  const search = new URLSearchParams({ info: `tag:${tags[0]}` });
  for (const tag of tags) search.append("tag", tag);
  return `/?${search}`;
}

/** Waits until the filter and the panel in the address are these. */
const untilTags = (page: Page, tags: readonly string[], shown: string | null): Promise<void> =>
  until(async () => {
    const { searchParams } = new URL(page.url());
    const isFilter = searchParams.getAll("tag").join() === tags.join();
    return isFilter && searchParams.get("info") === (shown === null ? null : `tag:${shown}`);
  }, `the tags ${tags} with the panel of ${shown}`);

test(
  "AC-U191 a collection and a vendor are renamed and merged in their panel",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const castle = await addPack(ctx, "Castle", plainAssets(2), { collection: "Buildings" });
    const forest = await addPack(ctx, "Forest", plainAssets(2), { collection: "Nature" });
    await editPackShown(ctx, castle, { vendor: "Stone Works" });
    await editPackShown(ctx, forest, { vendor: "Wood Works" });
    for (const [kind, label, other] of [
      ["collection", "Edit Collection", "Nature"],
      ["vendor", "Edit Vendor", "Wood Works"],
    ] as const) {
      const idOf = async (id: string) => (await getPack(ctx, id))[kind]?.id;
      for (const viewport of [PHONE, DESKTOP]) {
        const id = await idOf(castle);
        const page = await site.open(`/?${kind}Id=${id}&info=${kind}:${id}`, {
          viewport,
          expected: [/409 \(Conflict\)/],
        });
        const changes = watchChanges(page);
        const form = page.getByRole("form", { name: label });
        const entries = await page.evaluate("history.length");
        await editOf(page).click();
        await untilFocused(field(form, "Name"), "the name");
        if (viewport === PHONE) {
          await field(form, "Name").fill(`Old ${kind}`);
          await button(form, "Save").click();
          await infoOf(page, `Old ${kind}`).waitFor();
          await untilFocused(editOf(page), "Edit again");
          await page.close();
          continue;
        }
        await field(form, "Name").fill(other.toLowerCase());
        await button(form, "Save").click();
        // Nothing is put together before the person says so.
        await button(form, `Merge With ${other}`).waitFor();
        assert.notEqual(await idOf(castle), await idOf(forest));
        await button(form, `Merge With ${other}`).click();
        await infoOf(page, other).waitFor();
        await waitForPacks(page, ["Castle", "Forest"]);
        await gone(form);
        await untilFocused(editOf(page), "Edit of the other one");
        const left = await idOf(forest);
        const { searchParams } = new URL(page.url());
        assert.equal(searchParams.get(`${kind}Id`), left);
        assert.equal(searchParams.get("info"), `${kind}:${left}`);
        assert.equal(await idOf(castle), left);
        assert.equal(changes.length, 2);
        assert.equal(await page.evaluate("history.length"), entries, "No step in the history.");
        await page.close();
      }
    }
  },
);

test("AC-U191 a tag is renamed, merged and removed in its panel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addPack(ctx, "Castle", plainAssets(3), { tags: ["old", "stone"] });
  await addPack(ctx, "Forest", plainAssets(2), { tags: ["wood"] });
  const tagsOf = async (id: string) => (await getPack(ctx, id)).tags.map((tag) => tag.name).sort();
  const page = await site.open(pathOf(["old", "stone"]), {
    viewport: DESKTOP,
    // A tag that was just removed can be asked for once more before its filter goes.
    expected: [/409 \(Conflict\)/, /404 \(Not Found\) .*\/tags\/named\?/],
  });
  const changes = watchChanges(page);
  const form = page.getByRole("form", { name: "Edit Tag" });
  await infoOf(page, "old").waitFor();
  await editOf(page).click();
  // The server makes a space of the tab, and the address has the name as it is stored.
  await field(form, "Name").fill(" very\told ");
  await button(form, "Save").click();
  await untilTags(page, ["very old", "stone"], "very old");
  await gone(form);
  await infoOf(page, "very old").waitFor();
  await editOf(page).click();
  await field(form, "Name").fill("ancient");
  await button(form, "Save").click();
  await untilTags(page, ["ancient", "stone"], "ancient");
  await gone(form);
  await infoOf(page, "ancient").waitFor();
  await untilFocused(editOf(page), "Edit again");
  await waitForPacks(page, ["Castle"]);

  await editOf(page).click();
  await field(form, "Name").fill("Wood");
  await button(form, "Save").click();
  await button(form, "Merge With wood").click();
  await untilTags(page, ["wood", "stone"], "wood");
  await infoOf(page, "wood").waitFor();
  assert.equal(await form.count(), 0);
  assert.deepEqual(await tagsOf(castle), ["stone", "wood"]);

  await editOf(page).click();
  const sent = changes.length;
  await button(form, "Remove Tag").dblclick();
  await untilFocused(button(form, "Remove From 5 Assets"), "the question");
  assert.equal(changes.length, sent, "The first press only asks, also a double one.");
  await page.keyboard.press("Enter");
  await untilTags(page, ["stone"], null);
  await gone(panelOf(page));
  await untilFocused(page.getByRole("main"), "the page");
  assert.deepEqual(await tagsOf(castle), ["stone"]);

  // Also one that is in the panel and not in the filter.
  await page.goto("/?info=tag:stone");
  await editOf(page).click();
  await button(form, "Remove Tag").click();
  await button(form, "Remove From 3 Assets").click();
  await untilTags(page, [], null);
  await gone(panelOf(page));
  await waitForPacks(page, ["Castle", "Forest"]);
});

test("AC-U191 a tag that is not shown any more is followed too", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(3), { tags: ["old", "stone"] });
  const page = await site.open(pathOf(["old", "stone"]), { viewport: DESKTOP });
  const form = page.getByRole("form", { name: "Edit Tag" });
  await editOf(page).click();
  await field(form, "Name").fill("ancient");
  const held = deferred();
  await page.route(/\/api\/v1\/tags\/[^/?]+$/, async (route) => {
    if (route.request().method() === "PATCH") await held.promise;
    await route.continue();
  });
  await button(form, "Save").click();
  await form.locator('[type="submit"][aria-disabled="true"]').waitFor();
  await button(panelOf(page), "Close").click();
  await gone(panelOf(page));
  held.resolve();
  await untilTags(page, ["ancient", "stone"], null);
  await drawn(page);
  assert.equal(await panelOf(page).count(), 0, "Who closed it does not get it back.");
  await openerOf(page, "tag:ancient").waitFor();
});

test(
  "AC-U130 AC-U191 the keyboard goes on at Edit, whichever answer comes last",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    for (const [name, late, early] of [
      ["ancient", "/tags/named", "/shelves"],
      ["antique", "/facets", "/activity"],
      ["aged", "/activity", "/shelves"],
    ] as const) {
      await addPack(site.ctx, `Castle ${name}`, plainAssets(2), { tags: [`old ${name}`] });
      const page = await site.open(pathOf([`old ${name}`]), { viewport: DESKTOP });
      const form = page.getByRole("form", { name: "Edit Tag" });
      await editOf(page).click();
      await field(form, "Name").fill(name);
      let isSaved = false;
      const answered = page.waitForResponse((answer) => {
        isSaved ||= answer.request().method() === "PATCH";
        return isSaved && new URL(answer.url()).pathname.endsWith(early);
      });
      const held = deferred();
      await page.route(
        (url) => url.pathname.endsWith(late),
        async (route) => {
          await held.promise;
          await route.continue();
        },
      );
      await button(form, "Save").click();
      await answered;
      // The page has done what it does with that answer.
      await drawn(page);
      await drawn(page);
      held.resolve();
      await gone(form);
      await infoOf(page, name).waitFor();
      await untilFocused(editOf(page), `Edit again, with ${late} last`);
      await page.close();
    }
  },
);

test(
  "AC-U177 AC-U191 what is typed during a merge goes along to what is left",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const castle = await addPack(ctx, "Castle", plainAssets(2), {
      collection: "Buildings",
      tags: ["stone"],
    });
    const forest = await addPack(ctx, "Forest", plainAssets(2), {
      collection: "Nature",
      tags: ["wood"],
    });
    await editPackShown(ctx, castle, { vendor: "Stone Works" });
    await editPackShown(ctx, forest, { vendor: "Wood Works" });
    const { collection, vendor } = await getPack(ctx, castle);
    for (const [path, label, other, typed] of [
      [
        `/?collectionId=${collection?.id}&info=collection:${collection?.id}`,
        "Edit Collection",
        "Nature",
        "Wild Nature",
      ],
      [
        `/?vendorId=${vendor?.id}&info=vendor:${vendor?.id}`,
        "Edit Vendor",
        "Wood Works",
        "Great Works",
      ],
      [pathOf(["stone"]), "Edit Tag", "wood", "timber"],
    ] as const) {
      const page = await site.open(path, {
        viewport: DESKTOP,
        expected: [/409 \(Conflict\)/],
      });
      const form = page.getByRole("form", { name: label });
      const name = field(form, "Name");
      await editOf(page).click();
      await name.fill(other);
      await button(form, "Save").click();
      const merge = button(form, `Merge With ${other}`);
      await merge.waitFor();
      const { promise: isTyped, resolve: goOn } = deferred();
      await page.route(/\/api\/v1\/(collections|vendors|tags)\/[^/]+$/, async (route) => {
        if (route.request().method() === "PATCH") await isTyped;
        await route.continue();
      });
      const { promise: isSeen, resolve: readOn } = deferred();
      await page.route(/\/api\/v1\/facets/, async (route) => {
        await isSeen;
        await route.continue();
      });
      const before = page.url();
      await merge.click();
      await name.fill(typed);
      goOn();
      // The form is that of the other one now, and the new state is still being read.
      await until(async () => page.url() !== before, "the address of what is left");
      await untilFocused(name, "the name of what is left");
      assert.equal(await page.getByRole("region", { name: "Changes Not Saved" }).count(), 0);
      readOn();
      await waitForPacks(page, ["Castle", "Forest"]);
      assert.equal(await name.inputValue(), typed);
      await button(form, "Save").click();
      await infoOf(page, typed).waitFor();
      await gone(form);
      await page.close();
    }
    const pack = await getPack(ctx, castle);
    assert.deepEqual(
      [pack.collection?.name, pack.vendor?.name, pack.tags.map((tag) => tag.name)],
      ["Wild Nature", "Great Works", ["timber"]],
    );
  },
);

test(
  "AC-U177 AC-U191 a merge is offered only for the name that was refused",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const castle = await addPack(site.ctx, "Castle", plainAssets(2), { tags: ["stone"] });
    await addPack(site.ctx, "Forest", plainAssets(2), { tags: ["Wood"] });
    const { id: mergeInto } = await getTagNamed(site.ctx, "Wood");
    const page = await site.open(pathOf(["stone"]), {
      viewport: DESKTOP,
      expected: [/409 \(Conflict\)/],
    });
    const form = page.getByRole("form", { name: "Edit Tag" });
    const name = field(form, "Name");
    const merge = button(form, "Merge With Wood");
    const save = form.locator('[type="submit"][aria-disabled="false"]');
    await editOf(page).click();
    const held = deferred();
    const bodies: unknown[] = [];
    await page.route(/\/api\/v1\/tags\/[^/?]+$/, async (route) => {
      if (route.request().method() === "PATCH") {
        bodies.push(route.request().postDataJSON());
        await held.promise;
      }
      await route.continue();
    });
    await name.fill("wood");
    await button(form, "Save").click();
    await name.fill("Wild");
    held.resolve();
    await save.waitFor();
    assert.equal(await merge.count(), 0);
    assert.equal(await name.inputValue(), "Wild");

    await name.fill("wood");
    await button(form, "Save").click();
    await merge.click();
    await infoOf(page, "Wood").waitFor();
    await gone(form);
    const { revision: _, ...sent } = bodies.at(-1) as Record<string, unknown>;
    assert.deepEqual(sent, { name: "Wood", mergeInto }, "What the button says.");
    assert.deepEqual(
      (await getPack(site.ctx, castle)).tags.map((tag) => tag.name),
      ["Wood"],
    );
  },
);

test(
  "AC-D10 AC-U191 a merge with what has another name by now is refused",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const castle = await addPack(ctx, "Castle", plainAssets(2), { tags: ["stone"] });
    await addPack(ctx, "Forest", plainAssets(2), { tags: ["Wood"] });
    const page = await site.open(pathOf(["stone"]), {
      viewport: DESKTOP,
      expected: [/409 \(Conflict\)/],
    });
    const form = page.getByRole("form", { name: "Edit Tag" });
    const merge = button(form, "Merge With Wood");
    await editOf(page).click();
    await field(form, "Name").fill("wood");
    await button(form, "Save").click();
    await merge.waitFor();
    await renameTag(ctx, { ...(await getTagNamed(ctx, "Wood")), name: "Timber" });
    await merge.click();
    await form.getByRole("alert").getByText("nothing was merged").waitFor();
    assert.equal(await merge.count(), 0);
    assert.equal(await field(form, "Name").inputValue(), "wood");
    assert.deepEqual(
      (await getPack(ctx, castle)).tags.map((tag) => tag.name),
      ["stone"],
    );
  },
);

test("AC-U191 a merge that is refused leaves the focus on the name", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addPack(ctx, "Castle", plainAssets(2), { collection: "Buildings" });
  await addPack(ctx, "Forest", plainAssets(2), { collection: "Nature" });
  const id = (await getPack(ctx, castle)).collection?.id ?? "";
  const page = await site.open(`/?info=collection:${id}`, {
    viewport: DESKTOP,
    expected: [/409 \(Conflict\)/],
  });
  const form = page.getByRole("form", { name: "Edit Collection" });
  await editOf(page).click();
  await field(form, "Name").fill("Nature");
  await button(form, "Save").click();
  const merge = button(form, "Merge With Nature");
  await merge.waitFor();
  const { revision } = await getPackGroup(ctx, "collection", id);
  await renamePackGroup(ctx, "collection", { id, revision, name: "Theirs" });
  await merge.focus();
  await page.keyboard.press("Enter");
  await form.getByText("Now: Theirs").waitFor();
  await untilFocused(field(form, "Name"), "the name");
  assert.equal(await field(form, "Name").inputValue(), "Nature");
});

test(
  "AC-U177 AC-U191 a tag that somebody else renamed is saved from its old address",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    await addPack(ctx, "Castle", plainAssets(2), { tags: ["old", "stone"] });
    const page = await site.open(pathOf(["old", "stone"]), {
      viewport: DESKTOP,
      expected: [/409 \(Conflict\)/],
    });
    const form = page.getByRole("form", { name: "Edit Tag" });
    const entries = await page.evaluate("history.length");
    await editOf(page).click();
    await field(form, "Name").fill("mine");
    const { id, revision } = await getTagNamed(ctx, "old");
    await renameTag(ctx, { id, revision, name: "theirs" });
    await button(form, "Save").click();
    await form.getByText("Now: theirs").waitFor();
    await untilTags(page, ["theirs", "stone"], "theirs");
    await waitForPacks(page, ["Castle"]);
    assert.equal(await field(form, "Name").inputValue(), "mine");
    assert.equal(await page.getByRole("region", { name: "Changes Not Saved" }).count(), 0);
    await button(form, "Save").click();
    await untilTags(page, ["mine", "stone"], "mine");
    await gone(form);
    await untilFocused(editOf(page), "Edit again");
    assert.equal((await getTagNamed(ctx, "mine")).id, id);
    assert.equal(await page.evaluate("history.length"), entries, "No step back to the old name.");
  },
);

test("AC-U191 a former name of a tag leads to the present one", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(2), { tags: ["old", "stone"] });
  const page = await site.open(pathOf(["old"]), { viewport: DESKTOP });
  const form = page.getByRole("form", { name: "Edit Tag" });
  await editOf(page).click();
  await field(form, "Name").fill("ancient");
  const held = deferred();
  await page.route(/\/api\/v1\/tags\/[^/?]+$/, async (route) => {
    if (route.request().method() === "PATCH") await held.promise;
    await route.continue();
  });
  const saved = page.waitForResponse((answer) => answer.request().method() === "PATCH");
  await button(form, "Save").click();
  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
  held.resolve();
  await saved;
  await page.goBack();
  for (const part of ["after the rename", "from an old link"]) {
    await untilTags(page, ["ancient"], "ancient");
    await infoOf(page, "ancient").waitFor();
    await waitForPacks(page, ["Castle"]);
    assert.equal(await page.getByText("Nothing Matches").count(), 0, part);
    await page.goto(pathOf(["OLD"]));
  }
  // The panel alone, and the filter alone.
  await page.goto("/?info=tag:OLD");
  await untilTags(page, [], "ancient");
  await page.goto("/?tag=OLD&tag=stone");
  await untilTags(page, ["ancient", "stone"], null);
  await waitForPacks(page, ["Castle"]);
});

test(
  "AC-D22 AC-U191 a tag that more assets have by now is not removed before it is told",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    const { ctx } = site;
    const castle = await addPack(ctx, "Castle", plainAssets(3), { tags: ["stone", "old"] });
    const quarry = await addPack(ctx, "Quarry", plainAssets(5));
    const page = await site.open(`${pathOf(["stone", "old"])}&tagMode=any`, {
      viewport: DESKTOP,
      expected: [/409 \(Conflict\)/],
    });
    const stone = panelOf(page);
    await editOf(page).click();
    await button(stone, "Remove Tag").click();
    const sure = button(stone, "Remove From 3 Assets");
    const { x, y } = await boxOf(sure);
    await editPackShown(ctx, quarry, { tags: ["stone"] });
    await page.mouse.click(x + 20, y + 10);
    await stone.getByRole("alert").getByText("is on 8 assets now").waitFor();
    await untilFocused(button(stone, "Remove Tag"), "the first question");
    // The second of two quick clicks, which was meant for the old number.
    await page.mouse.click(x + 20, y + 10);
    await untilFocused(button(stone, "Remove From 8 Assets"), "the new number");
    assert.equal((await getTagNamed(ctx, "stone")).assets, 8);

    // The library is filtered by one tag then, so all of them and any of them are the same.
    await page.keyboard.press("Enter");
    await untilTags(page, ["old"], null);
    assert.equal(new URL(page.url()).searchParams.get("tagMode"), null);
    const tagsOf = async (id: string) => (await getPack(ctx, id)).tags.map((tag) => tag.name);
    assert.deepEqual([await tagsOf(castle), await tagsOf(quarry)], [["old"], []]);
  },
);

test("AC-U191 a key that is held down answers no second question", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  await addPack(ctx, "Castle", plainAssets(3), { tags: ["stone"] });
  const quarry = await addPack(ctx, "Quarry", plainAssets(5));
  const page = await site.open(pathOf(["stone"]), {
    viewport: DESKTOP,
    expected: [/409 \(Conflict\)/],
  });
  const changes = watchChanges(page);
  const stone = panelOf(page);
  await editOf(page).click();
  await button(stone, "Remove Tag").focus();
  const hold = async (): Promise<void> => {
    for (let n = 0; n < 4; n += 1) {
      await page.keyboard.down("Enter");
      await drawn(page);
    }
  };
  await hold();
  await untilFocused(button(stone, "Remove From 3 Assets"), "the question");
  assert.deepEqual(changes, []);
  await page.keyboard.up("Enter");

  await editPackShown(ctx, quarry, { tags: ["stone"] });
  await hold();
  await stone.getByRole("alert").getByText("is on 8 assets now").waitFor();
  await untilFocused(button(stone, "Remove Tag"), "the first question");
  await hold();
  await untilFocused(button(stone, "Remove Tag"), "the first question, still");
  assert.deepEqual(changes, ["removed"]);
  assert.equal((await getTagNamed(ctx, "stone")).assets, 8);
});

test("AC-U191 a removal and Save wait for each other", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(3), { tags: ["stone", "wood"] });
  const form = (page: Page) => page.getByRole("form", { name: "Edit Tag" });
  const sure = "Remove From 3 Assets";
  for (const [tag, first, other, left] of [
    ["stone", sure, "Save", null],
    ["wood", "Save", sure, "timber"],
  ] as const) {
    const page = await site.open(pathOf([tag]), { viewport: DESKTOP });
    const changes = watchChanges(page);
    const held = deferred();
    await page.route(/\/api\/v1\/tags\/(?!named)/, async (route) => {
      await held.promise;
      await route.continue();
    });
    await editOf(page).click();
    await field(form(page), "Name").fill("timber");
    await button(form(page), "Remove Tag").click();
    await button(form(page), first).click();
    await form(page).locator('[type="submit"][aria-disabled="true"]').waitFor();
    await button(form(page), other).click({ force: true });
    held.resolve();
    await untilTags(page, left === null ? [] : [left], left);
    await gone(form(page));
    assert.equal(changes.length, 1, `Only ${first}.`);
    await page.close();
  }
});

test("AC-U191 the panel of a tag that nothing has says so", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  await addPack(site.ctx, "Castle", plainAssets(2), { tags: ["old"] });
  const page = await site.open(pathOf(["older"]), {
    viewport: DESKTOP,
    // Only the server knows whether it is a former name of another one.
    expected: [/404 \(Not Found\)/],
  });
  await page.getByRole("heading", { name: "Nothing Matches" }).waitFor();
  await panelOf(page).getByRole("alert").waitFor();
  assert.equal(await editOf(page).count(), 0);
  await button(panelOf(page), "Close").click();
  await gone(panelOf(page));
});
