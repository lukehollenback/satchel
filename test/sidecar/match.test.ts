import assert from "node:assert/strict";
import { test } from "node:test";

import { toSafeRelPath } from "../../src/paths.ts";
import { matchEntries, matchSidecarPaths } from "../../src/sidecar/match.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { pick, seededRandom } from "../support/generated-packs.ts";
import { sidecarJson } from "../support/sidecars.ts";

function match(sidecarPaths: readonly string[], filePaths: readonly string[]) {
  const { matched, unmatched, ambiguous } = matchSidecarPaths(sidecarPaths, filePaths);
  return { matched: Object.fromEntries(matched), unmatched, ambiguous };
}

const found = (path: string, file: string) => ({
  matched: { [path]: file },
  unmatched: [],
  ambiguous: [],
});
const ambiguous = (path: string) => ({ matched: {}, unmatched: [], ambiguous: [path] });
const unmatched = (path: string) => ({ matched: {}, unmatched: [path], ambiguous: [] });

test("AC-S5 a path matches after a wrapper folder was dropped or kept", () => {
  assert.deepEqual(
    match(["Pack/PNG/oak.png"], ["PNG/oak.png"]),
    found("Pack/PNG/oak.png", "PNG/oak.png"),
  );
  assert.deepEqual(match(["oak.png"], ["Pack/PNG/oak.png"]), found("oak.png", "Pack/PNG/oak.png"));
});

test("AC-S5 an exact match wins over every longer or shorter path", () => {
  const files = ["oak.png", "a/oak.png", "b/a/oak.png"];
  assert.deepEqual(match(["a/oak.png"], files), found("a/oak.png", "a/oak.png"));
  assert.deepEqual(match(["oak.png"], files), found("oak.png", "oak.png"));
});

test("AC-S5 a path that could be two files is ambiguous, and one that is none is unmatched", () => {
  assert.deepEqual(match(["oak.png"], ["a/oak.png", "b/oak.png"]), ambiguous("oak.png"));
  // One file ends with the path, and the path ends with another file.
  assert.deepEqual(match(["a/oak.png"], ["x/a/oak.png", "oak.png"]), ambiguous("a/oak.png"));
  assert.deepEqual(match(["elm.png"], ["a/oak.png"]), unmatched("elm.png"));
  assert.deepEqual(match(["elm.png", "elm.png"], []), unmatched("elm.png"));
});

test("a suffix only counts at a folder boundary", () => {
  assert.deepEqual(match(["oak.png"], ["big_oak.png"]), unmatched("oak.png"));
  assert.deepEqual(match(["big_oak.png"], ["oak.png"]), unmatched("big_oak.png"));
  assert.deepEqual(match(["b/oak.png"], ["ab/oak.png"]), unmatched("b/oak.png"));
});

test("case is ignored only when that leaves a single file", () => {
  assert.deepEqual(match(["png/OAK.png"], ["PNG/oak.png"]), found("png/OAK.png", "PNG/oak.png"));
  assert.deepEqual(match(["OAK.png"], ["x/PNG/oak.png"]), found("OAK.png", "x/PNG/oak.png"));
  assert.deepEqual(match(["OAK.png"], ["oak.png", "a/Oak.png"]), ambiguous("OAK.png"));
  assert.deepEqual(match(["Oak.png"], ["a/oak.png", "b/Oak.png"]), found("Oak.png", "b/Oak.png"));
});

test("separators, Unicode forms and characters that extraction replaced make no difference", () => {
  assert.deepEqual(match(["PNG\\oak.png"], ["PNG/oak.png"]), found("PNG\\oak.png", "PNG/oak.png"));
  assert.deepEqual(
    match(["Cafe\u0301.png"], ["Caf\u00e9.png"]),
    found("Cafe\u0301.png", "Caf\u00e9.png"),
  );
  assert.deepEqual(match(["what?.png"], ["what_.png"]), found("what?.png", "what_.png"));
  assert.deepEqual(match(["./oak.png"], ["oak.png"]), found("./oak.png", "oak.png"));
});

test("AC-S5 a name that extraction had to change is never matched to its twin", () => {
  const files = ["Hero.dat", "hero~2.dat", "aa_b.dat", "aa_b~2.dat", "x/Elm", "x/elm~3"];
  for (const path of ["hero.dat", "HERO.DAT", "Pack/hero.dat", "aa:b.dat", "x/elm", "ELM"]) {
    assert.deepEqual(match([path], files), ambiguous(path));
  }
  for (const path of ["Hero.dat", "hero~2.dat", "aa_b.dat", "x/Elm"]) {
    assert.deepEqual(match([path], files), found(path, path));
  }
  assert.deepEqual(match(["Pack/Hero.dat"], files), found("Pack/Hero.dat", "Hero.dat"));
  assert.deepEqual(match(["HERO~2.dat"], files), found("HERO~2.dat", "hero~2.dat"));
  assert.deepEqual(
    match(["DIR/oak.dat"], ["dir", "Dir~2/oak.dat", "x~2.dat"]),
    unmatched("DIR/oak.dat"),
  );
});

test("AC-S5 a file that one path names exactly is not there for a looser path", () => {
  const { matched, ...rest } = match(["old/oak.dat", "oak.dat"], ["oak.dat"]);
  assert.deepEqual(matched, { "oak.dat": "oak.dat" });
  assert.deepEqual(rest, { unmatched: ["old/oak.dat"], ambiguous: [] });
  assert.deepEqual(match(["what?.dat", "what_.dat"], ["what_.dat"]), {
    matched: { "what_.dat": "what_.dat" },
    unmatched: ["what?.dat"],
    ambiguous: [],
  });
  assert.deepEqual(match(["a\\oak.dat", "a/oak.dat"], ["a/oak.dat"]).unmatched, []);
});

test("AC-S5 an exact path settles nothing for another path by elimination", () => {
  assert.deepEqual(match(["Hero/idle.dat", "idle.dat"], ["Hero/idle.dat", "Villain/idle.dat"]), {
    matched: { "Hero/idle.dat": "Hero/idle.dat" },
    unmatched: [],
    ambiguous: ["idle.dat"],
  });
  assert.deepEqual(match(["Wrap/a/A/oak.png", "a/A/oak.png"], ["a/A/oak.png", "Oak.png"]), {
    matched: { "a/A/oak.png": "a/A/oak.png" },
    unmatched: ["Wrap/a/A/oak.png"],
    ambiguous: [],
  });
});

test("AC-S5 composed and decomposed spellings are one path", () => {
  const [composed, decomposed] = ["Caf\u00e9.png", "Cafe\u0301.png"];
  assert.deepEqual(match([composed, decomposed], [composed, `sub/${composed}`]), {
    matched: { [composed]: composed, [decomposed]: composed },
    unmatched: [],
    ambiguous: [],
  });
  // It is the name on disk, so a renamed twin does not make it unclear.
  const twins = [composed, "caf\u00e9~2.png"];
  assert.deepEqual(match([decomposed], twins), found(decomposed, composed));
});

test("AC-S5 adding an exact path never makes another path match a file it did not match", () => {
  const names = ["a", "A", "b", "a~2", "caf\u00e9", "cafe\u0301", "x?", "x_"];
  let matches = 0;
  let displaced = 0;
  for (let seed = 0; seed < 5000; seed += 1) {
    const random = seededRandom(seed);
    const path = () =>
      Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(random, names)).join("/");
    const list = (length: number) => [...new Set(Array.from({ length }, path))];
    const files = [...new Set(list(6).map(toSafeRelPath))];
    const paths = list(4);
    const added = pick(random, files);
    const before = matchSidecarPaths(paths, files).matched;
    const after = matchSidecarPaths([...paths, added], files).matched;
    assert.equal(after.get(added), added);
    for (const other of paths) {
      const context = JSON.stringify({ seed, files, paths, added, other });
      const file = after.get(other);
      if (file !== undefined && other !== added) assert.equal(file, before.get(other), context);
      if (before.has(other)) matches += 1;
      if (before.has(other) && file === undefined) displaced += 1;
    }
  }
  assert.ok(matches > 1000 && displaced > 100, `Too few cases: ${matches} and ${displaced}.`);
});

test("AC-S5 two looser paths that reach one file are both ambiguous", () => {
  assert.deepEqual(match(["old/oak.dat", "new/oak.dat", "Elm.dat"], ["oak.dat", "elm.dat"]), {
    matched: { "Elm.dat": "elm.dat" },
    unmatched: [],
    ambiguous: ["old/oak.dat", "new/oak.dat"],
  });
  assert.deepEqual(match(["OAK.dat", "x/oak.dat"], ["oak.dat"]).ambiguous, [
    "OAK.dat",
    "x/oak.dat",
  ]);
});

test("a path that leaves the pack is only text to compare", () => {
  assert.deepEqual(match(["../../etc/passwd"], ["a.png"]), unmatched("../../etc/passwd"));
  assert.deepEqual(match(["__proto__"], ["a.png"]), unmatched("__proto__"));
});

test("matching stays fast when every file has the same name, and when paths are very deep", () => {
  const files = Array.from({ length: 40_000 }, (_, n) => `set ${n}/icons/1.png`);
  const wanted = files.map((path) => `Wrapper/${path.toUpperCase()}`);
  const deep = Array.from({ length: 2000 }, (_, n) => `${"a/".repeat(1000)}${n}.png`);
  const start = performance.now();
  assert.equal(matchSidecarPaths(wanted, files).matched.size, files.length);
  assert.equal(matchSidecarPaths(["1.png", ...deep], files).unmatched.length, deep.length);
  // Comparing every pair would take 1.6 billion steps.
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 3000, `It took ${elapsedMs} ms.`);
});

function entries(assets: readonly Record<string, unknown>[], files: readonly string[]) {
  return matchEntries(parseSidecar(JSON.stringify(sidecarJson({}, assets))), files);
}

test("an entry with several files or marked standalone is a group, any other describes", () => {
  const result = entries(
    [
      { name: "Both", files: ["b.png", "a.png", "b.png"], primary_file: "a.png" },
      { name: "Alone", files: ["c.png"], standalone: true },
      { name: "One", files: ["d.png"] },
      { name: "Half", files: ["e.png", "gone.png"] },
    ],
    ["a.png", "b.png", "c.png", "d.png", "e.png"],
  );
  assert.deepEqual(
    result.groups.map(({ asset, files, primary }) => [asset.name, files, primary]),
    [
      ["Both", ["b.png", "a.png"], "a.png"],
      ["Alone", ["c.png"], null],
    ],
  );
  assert.deepEqual(
    [...result.descriptions].map(([path, { asset }]) => [path, asset.name]),
    [
      ["d.png", "One"],
      ["e.png", "Half"],
    ],
    "With one file left, an entry cannot say what belongs together.",
  );
  assert.deepEqual(result.unmatched, ["gone.png"]);
});

test("a file belongs to the first group that names it, and later claims are ignored whole", () => {
  const result = entries(
    [
      { files: ["a.png"] },
      { files: ["x/a.png"] },
      { files: ["a.png", "b.png"] },
      { files: ["b.png", "c.png"] },
    ],
    ["a.png", "b.png", "c.png"],
  );
  assert.deepEqual(
    result.groups.map((entry) => entry.files),
    [["a.png", "b.png"]],
  );
  assert.equal(result.descriptions.size, 0);
  assert.deepEqual(result.ignored, ["a.png", "b.png"]);
  assert.deepEqual(result.unmatched, ["x/a.png"]);
});

test("an entry whose exact file another entry names loosely still describes it", () => {
  const result = entries(
    [{ files: ["old/oak.dat", "elm.dat"] }, { name: "Oak", files: ["oak.dat"] }],
    ["oak.dat", "elm.dat"],
  );
  assert.equal(result.descriptions.get("oak.dat")?.asset.name, "Oak");
  assert.deepEqual([result.ignored, result.unmatched], [[], ["old/oak.dat"]]);
});

test("AC-S10 an entry across licenses is refused whole and claims none of its files", () => {
  const assets = [
    { files: ["a.dat", "b.dat"] },
    { files: ["a.dat", "c.dat"] },
    { files: ["b.dat"] },
  ];
  const sidecar = parseSidecar(JSON.stringify(sidecarJson({}, assets)));
  const result = matchEntries(sidecar, ["a.dat", "b.dat", "c.dat"], {
    licenseAt: (path) => (path === "b.dat" ? "other" : null),
    groupByPersonAt: () => null,
  });
  assert.deepEqual(
    result.refused.map((entry) => entry.files),
    [["a.dat", "b.dat"]],
  );
  assert.deepEqual(
    result.groups.map((entry) => entry.files),
    [["a.dat", "c.dat"]],
  );
  assert.deepEqual([...result.descriptions.keys()], ["b.dat"]);
  assert.deepEqual(result.ignored, ["a.dat"]);
});

test("AC-S16 an entry changes no asset that a person grouped, and claims none of its files", () => {
  const sidecar = parseSidecar(
    JSON.stringify(
      sidecarJson({}, [
        { files: ["a.dat", "c.dat"] },
        { files: ["b.dat"], standalone: true },
        { files: ["a.dat", "b.dat"], name: "Both" },
        { files: ["c.dat", "d.dat"] },
        { files: ["e.dat"], standalone: true, name: "Alone" },
      ]),
    ),
  );
  const byPerson = [["b.dat", "a.dat"], ["e.dat"]];
  const result = matchEntries(sidecar, ["a.dat", "b.dat", "c.dat", "d.dat", "e.dat"], {
    // It is kept out for the person's group also when its files are under different licenses.
    licenseAt: (path) => (path === "c.dat" || path === "d.dat" ? "other" : null),
    groupByPersonAt: (path) => byPerson.find((group) => group.includes(path)) ?? null,
  });
  const filesOf = (list: typeof result.groups) => list.map((entry) => entry.files);
  assert.deepEqual(filesOf(result.kept), [["a.dat", "c.dat"], ["b.dat"]]);
  assert.deepEqual([result.refused, [...result.beaten]], [[], []]);
  assert.deepEqual(filesOf(result.wholeAssets), [["a.dat", "b.dat"], ["e.dat"]]);
  assert.deepEqual(filesOf(result.groups), [["c.dat", "d.dat"]]);
  assert.deepEqual(result.ignored, ["a.dat", "b.dat"]);
});
