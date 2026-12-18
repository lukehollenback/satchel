import assert from "node:assert/strict";
import { test } from "node:test";

import type { FileGroup, GroupRule } from "../../src/rules/grouping.ts";
import { deriveName } from "../../src/rules/naming.ts";

function group(primary: string, rule: GroupRule = "single"): FileGroup {
  return { rule, primary, members: [{ path: primary, frameIndex: null, form: null }] };
}

const SINGLES: [string, string, string][] = [
  ["PNG/oak_tree.png", "Forest", "Oak Tree"],
  ["02 - Game Screen.png", "Menus", "Game Screen"],
  ["DurableWoodenDoor.png", "Props", "Durable Wooden Door"],
  ["PNG/without_shadow/12.png", "Magic Books", "Magic Books 12"],
  ["Potions/7.png", "Loot", "Potions 7"],
];

for (const [path, pack, expected] of SINGLES) {
  test(`AC-I16 names ${path} in ${pack} as ${expected}`, () => {
    assert.equal(deriveName(group(path), pack), expected);
  });
}

test("AC-I16 names an animation by its motion plus the nearest meaningful folder", () => {
  assert.equal(
    deriveName(group("Zombie3/Death/Death_000.png", "animation"), "Undead"),
    "Zombie 3 Death",
  );
  assert.equal(
    deriveName(group("Wizard/PNG/Wizard_Run_0.png", "animation"), "Heroes"),
    "Wizard Run",
  );
});

test("AC-I16 never names an asset with only a number", () => {
  assert.equal(deriveName(group("12.png"), "Loot"), "Loot 12");
  assert.equal(deriveName(group("PNG Sequences/64x64/3.png"), "Loot"), "Loot 3");
  assert.equal(deriveName(group("Walk/1.png", "animation"), "Heroes"), "Walk");
  assert.equal(deriveName(group("1.png", "animation"), "Heroes"), "Heroes");
  assert.equal(deriveName(group("Иконки/5.png"), "Pack"), "Иконки 5");
});

test("keeps acronyms and drops one extension", () => {
  assert.equal(deriveName(group("GUI/UIButton.png"), "Menus"), "UI Button");
  assert.equal(deriveName(group("Walk (1).png", "animation"), "Heroes"), "Heroes Walk");
});
