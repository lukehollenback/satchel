import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discoverCandidates } from "../../src/import/discover.ts";
import { type ChosenFiles, splitIntoUnits } from "../../web/src/inbox/units.ts";
import { writeTree } from "../support/importing.ts";

type Unreadable = ChosenFiles["unreadable"];

const splitAll = (paths: readonly string[], unreadable: Unreadable = []) =>
  splitIntoUnits({
    files: paths.map((path) => ({ path, data: new Blob([path]) })),
    emptyFolders: [],
    unreadable,
  });

/** Each unit with the paths of its files in the upload, and what of it could not be read. */
const split = async (paths: readonly string[], unreadable: Unreadable = []) =>
  (await splitAll(paths, unreadable)).map((unit) => [
    unit.name,
    unit.files.map(({ path }) => path),
    unit.unreadable,
  ]);

const lockedFolder = (path: string) => ({ path, isFolder: true });
const lockedFile = (path: string) => ({ path, isFolder: false });

test("AC-U82 an archive and a folder each go with their sidecar", async () => {
  assert.deepEqual(
    await split([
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

test("AC-U82 a name in another Unicode form belongs to the same archive", async () => {
  const [composed, decomposed] = ["caf\u00e9.zip", "cafe\u0301.zip.satchel.json"];
  assert.deepEqual(await split([composed, decomposed]), [[composed, [composed, decomposed], []]]);
});

test("AC-U82 what Satchel does not take is a unit too, so that its reason is told", async () => {
  assert.deepEqual(await split(["notes.txt", "notes.txt.satchel.json", ".hidden.zip"]), [
    ["notes.txt", ["notes.txt", "notes.txt.satchel.json"], []],
    [".hidden.zip", [".hidden.zip"], []],
  ]);
});

test("AC-U124 a folder that only organizes is split at any depth", async () => {
  const units = await splitAll([
    "all/north/walls.zip",
    "all/north/walls.zip.satchel.json",
    "all/doors.7z",
    "all/north/tiles/grass.png",
    "all/north/tiles/in/a.zip",
    "all/north/tiles.satchel.json",
    "all/deep/er/late.rar.satchel.json",
  ]);
  assert.deepEqual(
    units.map(({ name, path, files }) => [name, path, files.map((file) => file.path)]),
    [
      ["walls.zip", "all/north/walls.zip", ["walls.zip", "walls.zip.satchel.json"]],
      ["doors.7z", "all/doors.7z", ["doors.7z"]],
      ["tiles", "all/north/tiles", ["tiles/grass.png", "tiles/in/a.zip", "tiles.satchel.json"]],
      ["late.rar.satchel.json", "all/deep/er/late.rar.satchel.json", ["late.rar.satchel.json"]],
    ],
  );
});

test("AC-U124 junk is left out beside archives, and kept in a folder that is one pack", async () => {
  assert.deepEqual(
    await split([
      "all/.DS_Store",
      "all/a.zip",
      "all/__MACOSX/x.png",
      "all/b.zip.part",
      "all/in/Thumbs.db",
      "forest/.DS_Store",
      "forest/a.png",
      "only/.DS_Store",
    ]),
    [
      ["a.zip", ["a.zip"], []],
      ["forest", ["forest/.DS_Store", "forest/a.png"], []],
    ],
  );
});

test("AC-U124 a folder with a loose file or a sidecar of its own stays one", async () => {
  assert.deepEqual(await split(["all/a.zip", "all/in/b.zip", "all/in/readme.txt"]), [
    ["all", ["all/a.zip", "all/in/b.zip", "all/in/readme.txt"], []],
  ]);
  assert.deepEqual(await split(["all/a.zip", "all/b.zip", "all.satchel.json"]), [
    ["all", ["all/a.zip", "all/b.zip", "all.satchel.json"], []],
  ]);
});

test("AC-U124 the page splits a drop as the import finds packs on a disk", async () => {
  const trees = [
    ["bundle/a.zip", "bundle/b.7Z", "bundle/more/c.rar"],
    ["bundle/a.zip", "bundle/hero.png"],
    ["bundle/a.zip", "bundle/art/hero.png"],
    ["bundle/a.zip", "bundle.satchel.json"],
    ["Set/a.zip", "set.satchel.json"],
    ["set/a.zip", "set/tiles/grass.png", "set/tiles.satchel.json", "set/tiles/in/b.zip"],
    ["set/a.zip", "set/a.zip.satchel.json", "set/deep/late.7z.satchel.json"],
    ["set/ok.zip", "set/.DS_Store", "set/__MACOSX/x.png", "set/d.zip.part"],
    ["pack/hero.png", "pack/own.zip.satchel.json", "a.zip", "b.zip.satchel.json"],
  ];
  for (const paths of trees) {
    const root = await mkdtemp(join(tmpdir(), "satchel-units-"));
    try {
      await writeTree(root, Object.fromEntries(paths.map((path) => [path, "x"])));
      const found = await discoverCandidates(root, { archives: [], folders: [] });
      const packs = [...found.candidates.map(({ path }) => path), ...found.waitingSidecars];
      const units = await splitAll(paths);
      assert.deepEqual(units.map(({ path }) => path).sort(), packs.sort(), paths.join(", "));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("AC-U125 the first of two with the same name is sent, and the other names both", async () => {
  const same = async (...paths: readonly string[]) =>
    (await splitAll(paths)).map(({ path, sameNameAs }) => [path, sameNameAs]);
  assert.deepEqual(await same("all/north/walls.zip", "all/south/walls.zip", "walls.zip"), [
    ["all/north/walls.zip", null],
    ["all/south/walls.zip", "all/north/walls.zip"],
    ["walls.zip", "all/north/walls.zip"],
  ]);
  assert.deepEqual(await same("north/Walls.zip", "south/walls.ZIP"), [
    ["north/Walls.zip", null],
    ["south/walls.ZIP", "north/Walls.zip"],
  ]);
  const [composed, decomposed] = ["north/caf\u00e9.zip", "south/cafe\u0301.zip"];
  assert.deepEqual(await same(composed, decomposed), [
    [composed, null],
    ["south/caf\u00e9.zip", composed],
  ]);
  assert.deepEqual(
    await same("north/a?.zip", "south/a_.zip"),
    [
      ["north/a?.zip", null],
      ["south/a_.zip", "north/a?.zip"],
    ],
    "Both get the name that every disk can hold.",
  );
  assert.deepEqual(
    await same("north/a.zip.satchel.json", "south/a.zip"),
    [
      ["north/a.zip.satchel.json", null],
      ["south/a.zip", "north/a.zip.satchel.json"],
    ],
    "The sidecar would be used for an archive that it was not beside.",
  );
});

test("AC-U125 one that cannot be read is in nobody's way", async () => {
  const folders = ["north/tiles/a.png", "north/tiles.satchel.json", "south/tiles/b.png"];
  const units = await splitAll(
    [...folders, "south/tiles.satchel.json"],
    [lockedFolder("north/tiles/in")],
  );
  assert.deepEqual(
    units.map(({ path, sameNameAs }) => [path, sameNameAs]),
    [
      ["north/tiles", null],
      ["south/tiles", null],
    ],
  );
});

test("AC-U86 what cannot be read belongs to the folder that it is in", async () => {
  assert.deepEqual(
    await split(
      ["forest/a.png", "cave.zip"],
      [lockedFolder("forest/locked"), lockedFile("castle.zip")],
    ),
    [
      ["forest", ["forest/a.png"], ["forest/locked"]],
      ["cave.zip", ["cave.zip"], []],
      ["castle.zip", [], ["castle.zip"]],
    ],
  );
});

test("AC-U86 only what cannot be read is refused when the rest of its folder is certain", async () => {
  assert.deepEqual(
    await split(
      ["all/a.zip", "all/tiles/grass.png", "all/tiles.satchel.json"],
      [lockedFile("all/b.zip"), lockedFolder("all/tiles/in"), lockedFolder("all/.Trashes")],
    ),
    [
      ["a.zip", ["a.zip"], []],
      ["tiles", ["tiles/grass.png", "tiles.satchel.json"], ["all/tiles/in"]],
      ["b.zip", [], ["all/b.zip"]],
    ],
  );
});

test("AC-U86 a folder that could be one pack or several is refused, and the others go on", async () => {
  assert.deepEqual(
    await split(["all/a.zip", "all/in/b.zip", "other/c.zip"], [lockedFolder("all/in/locked")]),
    [
      ["all", ["all/a.zip", "all/in/b.zip"], ["all/in/locked"]],
      ["c.zip", ["c.zip"], []],
    ],
  );
});
