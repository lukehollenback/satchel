import assert from "node:assert/strict";
import { test } from "node:test";

import {
  beginsAtWord,
  naturalSortKey,
  searchWords,
  searchWordsOfPaths,
  wordRuns,
} from "../../src/rules/search-words.ts";

test("AC-Q1 names split on _ - . digits and camel case", () => {
  assert.equal(searchWords("Stone_wall02.png"), "stone wall 02 png stonewall02");
  assert.equal(searchWords("stone-wall"), "stone wall stonewall");
  assert.equal(searchWords("StoneWall"), "stone wall stonewall");
  assert.equal(searchWords("HUDPanel"), "hud panel hudpanel");
  assert.equal(searchWords("icon12"), "icon 12 icon12");
  assert.equal(searchWords("Trees/Oak.Tall.png"), "trees oak tall png");
});

test("words that are already apart get no joined form", () => {
  assert.equal(searchWords("Stone Wall 2"), "stone wall 2");
  assert.equal(searchWords("  \"*' -- "), "");
  // The marks that follow an emoji or stand alone are no word.
  assert.equal(searchWords("Heart \u2764\ufe0f"), "heart");
  assert.equal(searchWords("\u2764\ufe0f \u0301"), "");
});

test("composed, decomposed and full-width letters give the same words", () => {
  assert.equal(searchWords("E\u0301pe\u0301e"), searchWords("\u00c9p\u00e9e"));
  assert.equal(searchWords("\uff33\uff54\uff4f\uff4e\uff45"), "stone");
});

test("a run keeps its words in order and knows its joined form", () => {
  assert.deepEqual(wordRuns("Big stone_wall.png"), [
    { words: ["big"], joined: null },
    { words: ["stone", "wall"], joined: "stonewall" },
    { words: ["png"], joined: null },
  ]);
});

test("the paths of many frames give each word once", () => {
  assert.equal(
    searchWordsOfPaths(["Hero/Walk_1.png", "Hero/Walk_2.png"]),
    "hero walk 1 png walk1 2 walk2",
  );
});

test("a name is found from the beginning of any of its words, however it separates them", () => {
  for (const typed of ["", "stone", "WALL", "wall 02", "wall02", "stonewall", "stone-w", "02 p"]) {
    assert.ok(beginsAtWord("Big stone_wall 02 Pack", typed), typed);
  }
  for (const typed of ["tone", "wall stone", "stone wall 3", "packs"]) {
    assert.ok(!beginsAtWord("Big stone_wall 02 Pack", typed), typed);
  }
  assert.ok(beginsAtWord("!!!", ""));
  // A text without a letter or digit has no words, so the whole name begins with it or it does not.
  for (const typed of ["%", "_", '"', "☆"]) assert.ok(!beginsAtWord("Stone", typed), typed);
  assert.ok(beginsAtWord("☆☆ Stars", "☆"));
});

test("a natural sort key puts 2 before 12 and ignores case and leading zeros", () => {
  const names = ["Icon 12", "icon 2", "Icon 100", "icon 1", "Apple", "Icon"];
  assert.deepEqual(
    names.sort((a, b) => (naturalSortKey(a) < naturalSortKey(b) ? -1 : 1)),
    ["Apple", "Icon", "icon 1", "icon 2", "Icon 12", "Icon 100"],
  );
  assert.equal(naturalSortKey("Walk 007"), naturalSortKey("walk 7"));
  assert.notEqual(naturalSortKey("Walk 0"), naturalSortKey("walk"));
});
