import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discoverCandidates } from "../../src/import/discover.ts";
import { writeTree } from "../support/importing.ts";

async function discover(paths: readonly string[], prepare?: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "satchel-discover-"));
  try {
    await writeTree(root, Object.fromEntries(paths.map((path) => [path, "x"])));
    await prepare?.(root);
    return await discoverCandidates(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Candidates as `kind path`, with the sidecar appended when there is one. */
async function found(paths: readonly string[]): Promise<string[]> {
  const { candidates } = await discover(paths);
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

test("hidden entries, partial downloads and system files are ignored", async () => {
  const result = await discover([
    ".hidden.zip",
    ".cache/a.zip",
    "a.zip.part",
    "b.zip.crdownload",
    "c.TMP",
    "Thumbs.db",
    "bundle/.DS_Store",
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

test("loose top-level files, links and sidecars without a pack are listed, not imported", async () => {
  const result = await discover(["notes.txt", "gone.zip.satchel.json"], (root) =>
    symlink(join(root, "notes.txt"), join(root, "link.zip")),
  );
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.looseFiles, ["gone.zip.satchel.json", "link.zip", "notes.txt"]);
});

test("an empty folder gives nothing", async () => {
  const result = await discover([], async (root) => {
    await mkdir(join(root, "empty/inner"), { recursive: true });
  });
  assert.deepEqual(result, { candidates: [], looseFiles: [], unreadable: [] });
});

test("a missing downloads folder is an error that says what to check", async () => {
  await assert.rejects(discoverCandidates("/nonexistent/downloads"), /LIBRARY_ROOT/);
});

test("a folder that cannot be read is reported and does not hide the others", async () => {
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
    for (const folder of locked) await chmod(folder, 0);
    const result = await discoverCandidates(root);
    assert.deepEqual(
      result.candidates.map((candidate) => candidate.path),
      // `art` holds loose files, so it is one pack. `bundle` could be one pack or several.
      ["a.zip", "art"],
    );
    assert.deepEqual(result.unreadable, ["bundle/locked", "lost+found"]);
  } finally {
    for (const folder of locked) await chmod(folder, 0o755);
    await rm(root, { recursive: true, force: true });
  }
});
