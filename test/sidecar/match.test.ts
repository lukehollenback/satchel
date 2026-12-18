import assert from "node:assert/strict";
import { test } from "node:test";

import { matchEntries, matchSidecarPaths } from "../../src/sidecar/match.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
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
  assert.deepEqual(result.ignored, ["a.png", "x/a.png", "b.png"]);
});
