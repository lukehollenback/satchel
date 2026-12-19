import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { discoverCandidates } from "../../src/import/discover.ts";
import type { RecordedPaths } from "../../src/rules/find-packs.ts";
import { allowReading, CAN_DENY_READING, denyReading } from "../support/access.ts";
import { withFsHook } from "../support/fs-hook.ts";
import { writeTree } from "../support/importing.ts";

const NOTHING: RecordedPaths = { archives: [], folders: [] };

async function discover(
  paths: readonly string[],
  prepare?: (root: string) => Promise<void>,
  recorded = NOTHING,
  cleanUp?: () => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "satchel-discover-"));
  try {
    await writeTree(root, Object.fromEntries(paths.map((path) => [path, "x"])));
    await prepare?.(root);
    return await discoverCandidates(root, recorded);
  } finally {
    await cleanUp?.();
    await rm(root, { recursive: true, force: true });
  }
}

/** Candidates as `kind path`, with the sidecar appended when there is one. */
async function found(paths: readonly string[], recorded = NOTHING): Promise<string[]> {
  const { candidates } = await discover(paths, undefined, recorded);
  return candidates.map(({ kind, path, sidecarPath }) =>
    sidecarPath === null ? `${kind} ${path}` : `${kind} ${path} + ${sidecarPath}`,
  );
}

test("AC-I11 a folder that holds only archives gives one pack per archive", async () => {
  assert.deepEqual(await found(["bundle/a.zip", "bundle/b.7Z", "bundle/more/c.rar"]), [
    "archive bundle/a.zip",
    "archive bundle/b.7Z",
    "archive bundle/more/c.rar",
  ]);
});

test("AC-U59 a sidecar that the listing of its folder missed still makes the folder one pack", async () => {
  for (const above of ["", "bundle/"]) {
    const root = await mkdtemp(join(tmpdir(), "satchel-discover-"));
    try {
      await writeTree(root, { [`${above}set/a.zip`]: "x", [`${above}set/b.zip`]: "x" });
      const afterList = async (path: string): Promise<void> => {
        // It is there as soon as the list is made, and before anything is decided.
        if (path === dirname(join(root, `${above}set`)))
          await writeFile(`${join(path, "set")}.satchel.json`, "x");
      };
      const { candidates } = await withFsHook({ afterList }, () =>
        discoverCandidates(root, NOTHING),
      );
      const path = `${above}set`;
      assert.deepEqual(candidates, [{ path, kind: "folder", sidecarPath: `${path}.satchel.json` }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("AC-U59 only a sidecar with the very name of a folder belongs to it", async () => {
  assert.deepEqual(await found(["Set/a.zip", "set.satchel.json"]), ["archive Set/a.zip"]);
  // With the ending of a sidecar, this name is longer than a disk allows.
  const long = "a".repeat(245);
  assert.deepEqual(await found([`${long}/a.zip`]), [`archive ${long}/a.zip`]);
});

test("AC-I11 a folder with loose images in it is one pack", async () => {
  assert.deepEqual(await found(["bundle/a.zip", "bundle/b.zip", "bundle/hero.png"]), [
    "folder bundle",
  ]);
});

test("AC-I11 a folder with its own sidecar is one pack, and so are folders beside it", async () => {
  assert.deepEqual(await found(["bundle/a.zip", "bundle.satchel.json"]), [
    "folder bundle + bundle.satchel.json",
  ]);
  assert.deepEqual(
    await found(["set/a.zip", "set/tiles/grass.png", "set/tiles.satchel.json"]),
    ["archive set/a.zip", "folder set/tiles + set/tiles.satchel.json"],
    "a folder pack with a sidecar does not turn its parent into a pack",
  );
});

test("AC-I25 a folder with a recorded archive at any depth stays an organizer", async () => {
  const recorded = { archives: ["set/inner/a.zip"], folders: [] };
  const paths = [
    "set/b.zip",
    "set/b.zip.satchel.json",
    "set/readme.txt",
    "set/inner/a.zip",
    "set/inner/notes.txt",
    "set/art/hero.png",
    "set/more/c.zip",
    "set/lost.zip.satchel.json",
    "set.satchel.json",
    "other/a.zip",
    "other/readme.txt",
  ];
  assert.deepEqual(await found(paths, recorded), [
    "folder other",
    "folder set/art",
    "archive set/b.zip + set/b.zip.satchel.json",
    "archive set/inner/a.zip",
    "archive set/more/c.zip",
  ]);
  const { looseFiles, waitingSidecars } = await discover(paths, undefined, recorded);
  assert.deepEqual(looseFiles, ["set.satchel.json", "set/inner/notes.txt", "set/readme.txt"]);
  assert.deepEqual(waitingSidecars, ["set/lost.zip.satchel.json"]);
});

test("AC-I25 a folder that no longer holds a recorded archive is decided anew", async () => {
  const recorded = { archives: ["set/gone.zip"], folders: [] };
  assert.deepEqual(await found(["set/b.zip", "set/readme.txt"], recorded), ["folder set"]);
});

test("AC-I25 a folder that holds a recorded folder pack stays an organizer too", async () => {
  const recorded = { archives: [], folders: ["set/tiles"] };
  assert.deepEqual(await found(["set/tiles/grass.png", "set/readme.txt"], recorded), [
    "folder set/tiles",
  ]);
});

test("AC-I25 a recorded archive that the disk hides still keeps its folder an organizer", async () => {
  if (!CAN_DENY_READING) return;
  let locked = "";
  const { candidates, unreadable } = await discover(
    ["set/b.zip", "set/readme.txt", "set/inner/a.zip"],
    async (root) => {
      locked = join(root, "set/inner");
      denyReading(locked);
    },
    { archives: ["set/inner/a.zip"], folders: [] },
    async () => allowReading(locked),
  );
  assert.deepEqual(
    candidates.map(({ path }) => path),
    ["set/b.zip"],
  );
  assert.deepEqual(unreadable, ["set/inner"]);
});

test("AC-I25 a recorded folder pack stays one when only archives are left in it", async () => {
  const recorded = { archives: [], folders: ["bundle", "set/inner", "empty"] };
  const paths = ["bundle/a.zip", "bundle/more/b.zip", "set/inner/c.zip", "set/d.zip"];
  assert.deepEqual(await found(paths, recorded), [
    "folder bundle",
    "archive set/d.zip",
    "folder set/inner",
  ]);
  const { candidates } = await discover(
    [],
    async (root) => void (await mkdir(join(root, "empty/inner"), { recursive: true })),
    recorded,
  );
  assert.deepEqual(candidates, [], "an empty folder is no pack, also when it was one");
});

test("a folder with loose files deeper down is one pack", async () => {
  assert.deepEqual(await found(["bundle/a.zip", "bundle/art/hero.png"]), ["folder bundle"]);
});

test("an archive is matched with the sidecar beside it", async () => {
  assert.deepEqual(await found(["a.zip", "a.zip.satchel.json", "b.zip", "sub/b.zip"]), [
    "archive a.zip + a.zip.satchel.json",
    "archive b.zip",
    "archive sub/b.zip",
  ]);
});

test("AC-S38 hidden entries, partial downloads, system files and originals are ignored", async () => {
  const result = await discover([
    ".hidden.zip",
    ".cache/a.zip",
    "a.zip.part",
    "b.zip.crdownload",
    "c.TMP",
    "Thumbs.db",
    "e.zip.satchel.original.json",
    "bundle/.DS_Store",
    "bundle/ok.zip.satchel.original-12.json",
    "bundle/desktop.ini",
    "bundle/__MACOSX/x.png",
    "bundle/d.zip.part",
    "bundle/ok.zip",
  ]);
  assert.deepEqual(result.candidates, [
    { path: "bundle/ok.zip", kind: "archive", sidecarPath: null },
  ]);
  assert.deepEqual(result.looseFiles, []);
});

test("loose top-level files, links and sidecars of loose files are listed, not imported", async () => {
  const result = await discover(["notes.txt", "notes.txt.satchel.json"], (root) =>
    symlink(join(root, "notes.txt"), join(root, "link.zip")),
  );
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.looseFiles, ["link.zip", "notes.txt", "notes.txt.satchel.json"]);
  assert.deepEqual(result.waitingSidecars, []);
});

test("AC-A20 a sidecar without its archive waits at any depth, also while that is downloading", async () => {
  const result = await discover([
    "gone.zip.satchel.json",
    "busy.zip.part",
    "busy.zip.satchel.json",
    "set/a.zip",
    "set/a.zip.satchel.json",
    "set/deep/late.7z.satchel.json",
    "pack/hero.png",
    "pack/own.zip.satchel.json",
  ]);
  assert.deepEqual(
    result.candidates.map(({ path }) => path),
    ["pack", "set/a.zip"],
  );
  assert.deepEqual(result.waitingSidecars, [
    "busy.zip.satchel.json",
    "gone.zip.satchel.json",
    "set/deep/late.7z.satchel.json",
  ]);
  assert.deepEqual(result.looseFiles, []);
});

test("an empty folder gives nothing", async () => {
  const result = await discover([], async (root) => {
    await mkdir(join(root, "empty/inner"), { recursive: true });
  });
  assert.deepEqual(result, {
    candidates: [],
    looseFiles: [],
    waitingSidecars: [],
    unreadable: [],
  });
});

test("a missing downloads folder is an error that says what to check", async () => {
  await assert.rejects(discoverCandidates("/nonexistent/downloads", NOTHING), /LIBRARY_ROOT/);
});

test("a folder that cannot be read is reported and does not hide the others", async () => {
  if (!CAN_DENY_READING) return;
  const root = await mkdtemp(join(tmpdir(), "satchel-discover-"));
  const locked = ["lost+found", "bundle/locked", "art/locked"].map((path) => join(root, path));
  try {
    await writeTree(root, {
      "a.zip": "x",
      "bundle/b.zip": "x",
      "art/hero.png": "x",
      "lost+found/c.zip": "x",
      "bundle/locked/d.zip": "x",
      "art/locked/e.zip": "x",
    });
    for (const folder of locked) denyReading(folder);
    const result = await discoverCandidates(root, NOTHING);
    assert.deepEqual(
      result.candidates.map((candidate) => candidate.path),
      // `art` holds loose files, so it is one pack. `bundle` could be one pack or several.
      ["a.zip", "art"],
    );
    assert.deepEqual(result.unreadable, ["bundle/locked", "lost+found"]);
  } finally {
    for (const folder of locked) allowReading(folder);
    await rm(root, { recursive: true, force: true });
  }
});
