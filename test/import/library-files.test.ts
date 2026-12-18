import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findOnDisk, pathExists, removeFolderInside } from "../../src/import/library-files.ts";
import { filesUnder, writeTree } from "../support/importing.ts";

async function withFolder(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "satchel-files-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("only a folder strictly inside the expected one is deleted", () =>
  withFolder(async (root) => {
    await writeTree(root, { "in/a/x.txt": "x", "in/b/y.txt": "y", "out/z.txt": "z" });
    const parent = join(root, "in");
    for (const outside of [join(root, "out"), join(parent, "../out"), parent, root]) {
      await assert.rejects(removeFolderInside(parent, outside), /Refused to delete/);
    }
    await symlink(join(root, "out"), join(parent, "link"));
    await assert.rejects(
      removeFolderInside(parent, join(parent, "link/z.txt")),
      /Refused to delete/,
    );
    await removeFolderInside(parent, join(parent, "link"));
    assert.equal(await pathExists(join(parent, "link")), false);

    await removeFolderInside(parent, join(parent, "a"));
    await removeFolderInside(parent, join(parent, "never-existed"));
    assert.deepEqual(await filesUnder(root), ["in/b/y.txt", "out/z.txt"]);
  }));

test("a stored path finds a decomposed name or one with a backslash on disk", () =>
  withFolder(async (root) => {
    const decomposed = "cafe\u0301";
    await writeTree(root, { [`${decomposed}/a.txt`]: "a" });
    const found = await findOnDisk(root, "caf\u00e9/a.txt");
    assert.ok(found !== null && (await pathExists(found)));
    assert.equal(await findOnDisk(root, "caf\u00e9/b.txt"), null);
    if (process.platform !== "win32") {
      await mkdir(join(root, "odd\\folder"));
      assert.equal(await findOnDisk(root, "odd/folder"), join(root, "odd\\folder"));
    }
  }));
