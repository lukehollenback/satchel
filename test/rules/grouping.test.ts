import assert from "node:assert/strict";
import { test } from "node:test";

import { type FileGroup, type GroupingFile, groupFiles } from "../../src/rules/grouping.ts";

function file(path: string, size: [number, number] | null = [16, 16], refs: string[] = []) {
  return {
    path,
    width: size ? size[0] : null,
    height: size ? size[1] : null,
    references: refs,
  } satisfies GroupingFile;
}

function numbered(folder: string, stem: string, from: number, to: number, pad = 0): GroupingFile[] {
  const out: GroupingFile[] = [];
  for (let i = from; i <= to; i++) {
    out.push(file(`${folder}${stem}${String(i).padStart(pad, "0")}.png`));
  }
  return out;
}

function ofRule(groups: readonly FileGroup[], rule: FileGroup["rule"]): FileGroup[] {
  return groups.filter((g) => g.rule === rule);
}

test("AC-I5 groups numbered walk frames into one animation", () => {
  const groups = groupFiles(numbered("Hero/", "Walk_", 0, 23, 2));
  assert.equal(groups.length, 1);
  const [group] = groups;
  assert.equal(group?.rule, "animation");
  assert.equal(group?.primary, "Hero/Walk_00.png");
  assert.equal(group?.members.length, 24);
  assert.deepEqual(
    group?.members.map((m) => m.frameIndex),
    Array.from({ length: 24 }, (_, i) => i),
  );
});

test("AC-I5 leaves numbered icons apart", () => {
  const groups = groupFiles(numbered("Icons/", "icon", 1, 48));
  assert.equal(groups.length, 48);
  assert.ok(groups.every((g) => g.rule === "single" && g.members.length === 1));
});

test("AC-I6 splits a run at a gap and at a size change", () => {
  const gap = [...numbered("a/", "Run_", 1, 3), ...numbered("a/", "Run_", 5, 8)];
  const gapGroups = groupFiles(gap);
  assert.deepEqual(
    ofRule(gapGroups, "animation").map((g) => g.members.length),
    [3, 4],
  );
  assert.equal(gapGroups.length, 2);
  // Two frames alone are not enough.
  const short = groupFiles(numbered("a/", "Run_", 1, 2));
  assert.equal(ofRule(short, "animation").length, 0);
  assert.equal(ofRule(short, "single").length, 2);

  const sized = [
    ...numbered("b/", "Run_", 1, 3),
    file("b/Run_4.png", [32, 32]),
    file("b/Run_5.png", [32, 32]),
    file("b/Run_6.png", [32, 32]),
    file("b/Run_7.png", [32, 32]),
  ];
  const sizedGroups = ofRule(groupFiles(sized), "animation");
  assert.deepEqual(sizedGroups.map((g) => g.members.length).sort(), [3, 4]);
  // Every file lands in one of the two animations.
  assert.equal(groupFiles(sized).length, 2);
});

test("AC-I6 sized runs: the 3 small frames and the 4 big ones are separate animations", () => {
  const sized = [
    ...numbered("b/", "Run_", 1, 3),
    file("b/Run_4.png", [32, 32]),
    file("b/Run_5.png", [32, 32]),
  ];
  const groups = groupFiles(sized);
  assert.equal(ofRule(groups, "animation").length, 1);
  assert.equal(ofRule(groups, "single").length, 2);
});

test("AC-I6 needs known, equal dimensions", () => {
  const unknown = numbered("a/", "Run_", 1, 4).map((f) => ({ ...f, width: null, height: null }));
  assert.equal(ofRule(groupFiles(unknown), "animation").length, 0);
});

test("AC-I14 needs an explicit word when the path names icons", () => {
  const skills = groupFiles(numbered("SkillsIcons/", "VampireAttack_", 1, 4));
  assert.equal(skills.length, 4);
  assert.ok(skills.every((g) => g.rule === "single"));

  const crystals = groupFiles(numbered("Icons_Animation/", "Crystal", 1, 12));
  assert.equal(crystals.length, 1);
  assert.equal(crystals[0]?.rule, "animation");
  assert.equal(crystals[0]?.members.length, 12);
});

test("finds the animation word in either of the two nearest folders only", () => {
  const near = groupFiles(numbered("Zombie3/Death/", "", 0, 3, 3));
  assert.equal(near.length, 1);
  const far = groupFiles(numbered("Walk/a/b/", "x", 1, 4));
  assert.equal(far.length, 4);
  const second = groupFiles(numbered("Walk/a/", "x", 1, 4));
  assert.equal(second.length, 1);
});

test("orders ten after nine without zero padding", () => {
  const input = numbered("", "run", 1, 12);
  const [group] = groupFiles([...input].reverse());
  assert.equal(group?.primary, "run1.png");
  assert.deepEqual(
    group?.members.map((m) => m.path),
    numbered("", "run", 1, 12).map((f) => f.path),
  );
});

test("reads parenthesized and separated trailing numbers", () => {
  const groups = groupFiles([
    file("Walk (1).png"),
    file("Walk (2).png"),
    file("Walk (3).png"),
    file("0_Hero_Run Slashing_000.png"),
    file("0_Hero_Run Slashing_001.png"),
    file("0_Hero_Run Slashing_002.png"),
  ]);
  assert.deepEqual(
    ofRule(groups, "animation")
      .map((g) => g.primary)
      .sort(),
    ["0_Hero_Run Slashing_000.png", "Walk (1).png"],
  );
});

test("AC-I15 joins shadow, size and format versions", () => {
  const groups = groupFiles([
    file("PNG/shadow/5.png", [32, 32]),
    file("PNG/without_shadow/5.png", [64, 64]),
    file("PSD/5.psd", [64, 64]),
    file("PNG/shadow/6.png", [32, 32]),
  ]);
  const forms = ofRule(groups, "forms");
  assert.equal(forms.length, 1);
  assert.equal(forms[0]?.primary, "PNG/without_shadow/5.png");
  assert.deepEqual(
    forms[0]?.members.map((m) => [m.path, m.form]),
    [
      ["PNG/without_shadow/5.png", "without_shadow png"],
      ["PNG/shadow/5.png", "shadow png"],
      ["PSD/5.psd", "psd"],
    ],
  );
  assert.equal(ofRule(groups, "single").length, 1);
});

test("forms ignore case and size suffixes, and stay within a media class", () => {
  const groups = groupFiles([
    file("Icons/Sword_64x64.png"),
    file("icons/sword_32px.png"),
    file("Icons/Sword.png"),
    file("Sounds/Sword.wav", null),
  ]);
  assert.equal(ofRule(groups, "forms").length, 1);
  assert.equal(ofRule(groups, "forms")[0]?.members.length, 3);
  assert.equal(ofRule(groups, "single").length, 1);
});

test("groups a sheet with its data file", () => {
  const groups = groupFiles([
    file("fx/boom.png", [128, 128]),
    file("fx/boom.json", null),
    file("fx/Other.png"),
  ]);
  const [sheet] = ofRule(groups, "sheet");
  assert.equal(sheet?.primary, "fx/boom.png");
  assert.deepEqual(
    sheet?.members.map((m) => m.path),
    ["fx/boom.png", "fx/boom.json"],
  );
  assert.equal(groups.length, 2);
});

test("groups a model with referenced and same-named textures and its mtl", () => {
  const groups = groupFiles([
    file("m/tree.obj", null),
    file("m/tree.mtl", null),
    file("m/tree.png"),
    file("tex/bark.png", [8, 8], []),
    file("m/rock.glb", null, ["tex/bark.png"]),
    file("m/unrelated.png"),
  ]);
  const models = ofRule(groups, "model");
  assert.deepEqual(
    models.map((g) => g.primary),
    ["m/rock.glb", "m/tree.obj"],
  );
  assert.deepEqual(
    models[0]?.members.map((m) => m.path),
    ["m/rock.glb", "tex/bark.png"],
  );
  assert.deepEqual(
    models[1]?.members.map((m) => m.path),
    ["m/tree.obj", "m/tree.mtl", "m/tree.png"],
  );
  assert.equal(groups.length, 3);
});

test("each file joins at most one group, and order does not depend on input", () => {
  const input = [
    ...numbered("Hero/", "Walk_", 0, 4),
    file("PNG/a/1.png"),
    file("PSD/1.psd"),
    file("x/boom.png"),
    file("x/boom.json", null),
    file("z.txt", null),
    ...numbered("Icons/", "icon", 1, 5),
  ];
  const forward = groupFiles(input);
  const backward = groupFiles([...input].reverse());
  assert.deepEqual(forward, backward);
  const paths = forward.flatMap((g) => g.members.map((m) => m.path));
  assert.equal(new Set(paths).size, paths.length);
  assert.equal(paths.length, input.length);
});

test("handles non-ASCII folders and names that are only a number", () => {
  const groups = groupFiles([
    ...numbered("Персонаж/Walk/", "", 1, 3),
    file("PNG Sequences/1.png"),
    file("PNG Sequences/2.png"),
  ]);
  assert.equal(ofRule(groups, "animation").length, 1);
  assert.equal(ofRule(groups, "single").length, 2);
});

test("groups 10,000 generated files into the expected groups", () => {
  const input: GroupingFile[] = [];
  for (let p = 0; p < 1000; p++) {
    input.push(...numbered(`pack${p}/Hero/`, "Walk_", 0, 3)); // One animation of 4.
    input.push(...numbered(`pack${p}/Icons/`, "icon", 1, 2)); // Two singles.
    input.push(file(`pack${p}/PNG/shadow/a.png`), file(`pack${p}/PNG/without_shadow/a.png`)); // One forms group.
    input.push(file(`pack${p}/sheet.png`), file(`pack${p}/sheet.json`, null)); // One sheet.
  }
  assert.equal(input.length, 10000);
  const groups = groupFiles(input);
  const paths = groups.flatMap((g) => g.members.map((m) => m.path));
  assert.equal(paths.length, 10000);
  assert.equal(new Set(paths).size, 10000);
  assert.equal(ofRule(groups, "animation").length, 1000);
  assert.equal(ofRule(groups, "forms").length, 1000);
  assert.equal(ofRule(groups, "sheet").length, 1000);
  assert.equal(ofRule(groups, "single").length, 2000);
});

test("AC-I19 case-only twins stay two assets", () => {
  const groups = groupFiles([file("a/Hero.png"), file("a/hero.png")]);
  assert.equal(groups.length, 2);
  assert.ok(groups.every((g) => g.rule === "single"));
  // Three versions where two share a form: the first path keeps the place.
  const forms = groupFiles([file("PNG/Hero.png"), file("PNG/hero.png"), file("PSD/hero.psd")]);
  assert.deepEqual(
    ofRule(forms, "forms").map((g) => g.members.map((m) => m.path)),
    [["PNG/Hero.png", "PSD/hero.psd"]],
  );
  assert.equal(ofRule(forms, "single").map((g) => g.primary)[0], "PNG/hero.png");
});

test("AC-I22 joins background and without background versions", () => {
  const groups = groupFiles([
    file("PNG/background/5.png"),
    file("PNG/without background/5.png"),
    file("Background/Day/1.png"),
    file("Background/Day/2.png"),
  ]);
  const [forms] = ofRule(groups, "forms");
  assert.deepEqual(
    forms?.members.map((m) => [m.path, m.form]),
    [
      ["PNG/background/5.png", "background png"],
      ["PNG/without background/5.png", "without background png"],
    ],
  );
  // A background folder with no without twin is untouched.
  assert.equal(ofRule(groups, "single").length, 2);
  assert.equal(groups.length, 3);
});

test("a number longer than nine digits is not a frame number", () => {
  const ids = ["1234567890123", "1234567890124", "1234567890125"].map((n) => file(`walk/${n}.png`));
  assert.equal(ofRule(groupFiles(ids), "animation").length, 0);
  assert.equal(groupFiles(ids).length, 3);
});

test("pins which file wins when two frames share a number", () => {
  // walk_01 sorts before walk_1, so it takes the first place and cannot continue into 2 and 3.
  // walk_1 joins the run, and walk_01 stays single.
  const groups = groupFiles([
    file("walk_1.png"),
    file("walk_01.png"),
    file("walk_2.png"),
    file("walk_3.png"),
  ]);
  assert.deepEqual(
    ofRule(groups, "animation").map((g) => g.members.map((m) => m.path)),
    [["walk_1.png", "walk_2.png", "walk_3.png"]],
  );
  assert.deepEqual(
    ofRule(groups, "single").map((g) => g.primary),
    ["walk_01.png"],
  );
});

test("pins which image takes a data file shared by two images", () => {
  // The first path in sorted order (png before webp) claims hero.json. The webp stays single.
  const groups = groupFiles([file("hero.webp"), file("hero.json", null), file("hero.png")]);
  assert.deepEqual(
    ofRule(groups, "sheet").map((g) => g.members.map((m) => m.path)),
    [["hero.png", "hero.json"]],
  );
  assert.deepEqual(
    ofRule(groups, "single").map((g) => g.primary),
    ["hero.webp"],
  );
});
