import assert from "node:assert/strict";
import { test } from "node:test";

import { splitIntoUnits } from "../../web/src/inbox/units.ts";

const split = (paths: readonly string[], unreadable: readonly string[] = []) =>
  splitIntoUnits({
    files: paths.map((path) => ({ path, data: new Blob([path]) })),
    emptyFolders: [],
    unreadable,
  }).map(({ name, files, ...unit }) => [name, files.map(({ path }) => path), unit.unreadable]);

test("AC-U82 an archive and a folder each go with their sidecar", () => {
  assert.deepEqual(
    split([
      "cave.zip.satchel.json",
      "forest/a.png",
      "cave.zip",
      "castle.zip",
      "forest.satchel.json",
      "forest/in/b.png",
      "gone.7z.satchel.json",
    ]),
    [
      ["cave.zip", ["cave.zip.satchel.json", "cave.zip"], []],
      ["forest", ["forest/a.png", "forest.satchel.json", "forest/in/b.png"], []],
      ["castle.zip", ["castle.zip"], []],
      ["gone.7z.satchel.json", ["gone.7z.satchel.json"], []],
    ],
  );
});

test("AC-U82 a name in another Unicode form belongs to the same archive", () => {
  const [composed, decomposed] = ["caf\u00e9.zip", "cafe\u0301.zip.satchel.json"];
  assert.deepEqual(split([composed, decomposed]), [[composed, [composed, decomposed], []]]);
});

test("AC-U86 what cannot be read belongs to the folder that it is in", () => {
  assert.deepEqual(split(["forest/a.png", "cave.zip"], ["forest/locked", "castle.zip"]), [
    ["forest", ["forest/a.png"], ["forest/locked"]],
    ["cave.zip", ["cave.zip"], []],
    ["castle.zip", [], ["castle.zip"]],
  ]);
});
