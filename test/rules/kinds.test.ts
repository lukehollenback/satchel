import assert from "node:assert/strict";
import { test } from "node:test";

import type { FileGroup, GroupRule } from "../../src/rules/grouping.ts";
import { ASSET_KINDS, deriveKind, isNonAsset } from "../../src/rules/kinds.ts";

function kind(
  path: string,
  pack: string,
  width: number | null = null,
  height: number | null = null,
  durationMs: number | null = null,
  rule: GroupRule = "single",
): string {
  const group: FileGroup = {
    rule,
    primary: path,
    members: [{ path, frameIndex: null, form: null }],
  };
  return deriveKind({ group, width, height, durationMs, packName: pack });
}

const ROWS: [string, number | null, number | null, number | null, string, string][] = [
  ["Tiles/grass.png", 32, 32, null, "Forest", "tileset"],
  ["PNG/7.png", 64, 64, null, "Skill Icons", "icon"],
  ["Background/Day/1.png", 576, 324, null, "City", "background"],
  ["GUI/button.png", 90, 30, null, "Menus", "ui"],
  ["rock_normal.png", 1024, 1024, null, "Rocks", "texture"],
  ["hero.png", 48, 64, null, "Heroes", "sprite"],
  ["wide.png", 1920, 1080, null, "Scenes", "background"],
  ["step.wav", null, null, 400, "Sounds", "audio_sfx"],
  ["town.ogg", null, null, 95_000, "Sounds", "audio_music"],
  ["notes.xyz", null, null, null, "Sounds", "other"],
];

for (const [path, w, h, ms, pack, expected] of ROWS) {
  test(`derives ${expected} for ${path}`, () => {
    assert.equal(kind(path, pack, w, h, ms), expected);
  });
}

test("lists the spec kinds in order", () => {
  assert.deepEqual(
    [...ASSET_KINDS],
    [
      "sprite",
      "spritesheet",
      "tileset",
      "background",
      "icon",
      "texture",
      "material",
      "model",
      "animation",
      "hdri",
      "audio_sfx",
      "audio_music",
      "font",
      "ui",
      "vfx",
      "shader",
      "other",
    ],
  );
});

test("checks the file name before folders, folders before the pack", () => {
  assert.equal(kind("Tiles/ui_icon.png", "Backgrounds", 16, 16), "icon");
  assert.equal(kind("Tiles/a/b.png", "Backgrounds", 16, 16), "tileset");
  assert.equal(kind("a/b.png", "Backgrounds", 16, 16), "background");
});

test("decides from file type and group rule", () => {
  assert.equal(kind("a/theme.mp3", "P", null, null, 1000), "audio_music");
  assert.equal(kind("Music/a.mp3", "P", null, null, 1000), "audio_music");
  assert.equal(kind("a.ttf", "P"), "font");
  assert.equal(kind("a.glb", "P", null, null, null, "model"), "model");
  assert.equal(kind("sky.hdr", "P"), "hdri");
  assert.equal(kind("Walk_0.png", "P", 16, 16, null, "animation"), "animation");
  assert.equal(kind("boom.png", "P", 16, 16, null, "sheet"), "spritesheet");
  assert.equal(kind("tiles.png", "P", 16, 16, null, "sheet"), "tileset");
  assert.equal(kind("a.png", "P", null, null), "sprite");
  assert.equal(kind("tall.png", "P", 1600, 1500), "sprite");
});

test("flags files that are not assets", () => {
  for (const path of [
    "Thumbs.db",
    "a/desktop.ini",
    "x.URL",
    "x.lnk",
    "x.webloc",
    "readme.txt",
    "a.md",
    "a.rtf",
    "a.html",
    "a.htm",
  ]) {
    assert.ok(isNonAsset(path), path);
  }
  for (const path of ["a.png", "a.json", "license"]) {
    assert.ok(!isNonAsset(path), path);
  }
});

test("AC-I22 ignores background version folders and negated words", () => {
  const twins: FileGroup = {
    rule: "forms",
    primary: "PNG/background/18.png",
    members: [
      { path: "PNG/background/18.png", frameIndex: null, form: null },
      { path: "PNG/without background/18.png", frameIndex: null, form: null },
    ],
  };
  assert.equal(
    deriveKind({ group: twins, width: 64, height: 64, durationMs: null, packName: "Axe Icons" }),
    "icon",
  );
  assert.equal(
    kind("CharacterIcons/Characters_WithBackground/Human_40.png", "Pack", 64, 64),
    "icon",
  );
  assert.equal(kind("Axe icons (without bg).psd", "Pack", 64, 64), "icon");
  assert.equal(kind("Background/Day/1.png", "City", 576, 324), "background");
});

test("texture-map words count only at the end of a file name", () => {
  assert.equal(kind("Exhaust/Normal_flight/fire1.png", "Pack", 16, 16), "sprite");
  assert.equal(kind("Normal_flight.png", "Pack", 16, 16), "sprite");
  assert.equal(kind("rock_normal.png", "Pack", 16, 16), "texture");
  assert.equal(kind("Textures/rock.png", "Pack", 16, 16), "texture");
});
