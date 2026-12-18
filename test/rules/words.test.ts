import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EXPLICIT_ANIMATION_WORDS,
  ICON_WORDS,
  isShadowFolder,
  isSizeToken,
  MOTION_WORDS,
  splitWords,
  splitWordsRaw,
} from "../../src/rules/words.ts";

test("splits camel case, digits and separators into lowercase words", () => {
  assert.deepEqual(splitWords("VampireAttack_1"), ["vampire", "attack", "1"]);
  assert.deepEqual(splitWords("0_Hero_Run Slashing_000"), ["0", "hero", "run", "slashing", "000"]);
  assert.deepEqual(splitWords("Icons_PNG&Animation"), ["icons", "png", "animation"]);
  assert.deepEqual(splitWords("Walk (1)"), ["walk", "1"]);
  assert.deepEqual(splitWords("GUIButton.v2"), ["gui", "button", "v", "2"]);
});

test("keeps non-ASCII letters and the original case on request", () => {
  assert.deepEqual(splitWords("Ñandú-Épée"), ["ñandú", "épée"]);
  assert.deepEqual(splitWordsRaw("SkillsIcons"), ["Skills", "Icons"]);
  assert.deepEqual(splitWords("___"), []);
});

test("word lists hold the brief's words", () => {
  assert.ok(
    MOTION_WORDS.has("stuned") &&
      MOTION_WORDS.has("slashing") &&
      MOTION_WORDS.has("loop") &&
      MOTION_WORDS.has("idle"),
  );
  assert.ok(EXPLICIT_ANIMATION_WORDS.has("sequence") && EXPLICIT_ANIMATION_WORDS.has("frames"));
  assert.deepEqual([...ICON_WORDS].sort(), ["icon", "icons"]);
});

test("recognizes shadow folders and size tokens", () => {
  assert.ok(isShadowFolder("shadow") && isShadowFolder("Without_Shadow"));
  assert.ok(!isShadowFolder("Shadowmancer") && !isShadowFolder("png"));
  assert.ok(isSizeToken("64x64") && isSizeToken("32PX") && isSizeToken("2x"));
  assert.ok(!isSizeToken("64") && !isSizeToken("x"));
});
