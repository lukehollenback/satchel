import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { Budget } from "../../src/archive/budget.ts";
import { PackFolder } from "../../src/archive/pack-folder.ts";
import { createWorkspace, tree, type Workspace } from "../support/workspace.ts";

const BUDGET = () => new Budget({ maxBytes: 1000, maxFiles: 100 });

let workspace: Workspace;

before(async () => {
  workspace = await createWorkspace();
});

after(() => workspace.dispose());

/**
 * A pack that already holds files which no entry claimed. That is how it looks when the disk
 * treats two names as equal that the code considers different.
 */
async function occupiedPack(): Promise<{ dir: string; pack: PackFolder }> {
  const { dir } = await workspace.sandbox();
  await mkdir(join(dir, "set"));
  await writeFile(join(dir, "set", "keep.txt"), "KEEP");
  await writeFile(join(dir, "note"), "NOTE");
  return { dir, pack: new PackFolder(dir, "", BUDGET()) };
}

async function write(folder: PackFolder, path: string, data: string): Promise<void> {
  const file = await folder.createFile(path);
  await file.writeFile(data);
  await file.close();
}

test("AC-I3 a folder that already exists is never owned, and so never removed", async () => {
  const { dir, pack } = await occupiedPack();
  const own = await pack.createOwnFolder("set");
  await write(own.folder, "a.txt", "A");
  assert.deepEqual(await tree(dir), { note: "NOTE", "set/keep.txt": "KEEP", "set~2/a.txt": "A" });
  await own.remove();
  assert.deepEqual(await tree(dir), { note: "NOTE", "set/keep.txt": "KEEP" });
});

test("AC-I19 files and folders move aside for what the disk already has", async () => {
  const { dir, pack } = await occupiedPack();
  await write(pack, "note", "second");
  await write(pack, "note/a.txt", "inside");
  await write(pack, "set/keep.txt", "other");
  assert.deepEqual(await tree(dir), {
    note: "NOTE",
    "note~2": "second",
    "note~3/a.txt": "inside",
    "set/keep.txt": "KEEP",
    "set/keep~2.txt": "other",
  });
});

test("AC-I3 a path that leaves the pack is refused", async () => {
  const { dir } = await occupiedPack();
  const pack = new PackFolder(join(dir, "set"), "", BUDGET());
  await assert.rejects(pack.createFile("../evil.txt"), { reason: "unsafe_path" });
});
