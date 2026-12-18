import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { hashFile, hashFolder } from "../../src/archive/hash.ts";

let root: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "satchel-hash-"));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeFolder(
  name: string,
  files: readonly (readonly [string, string])[],
): Promise<string> {
  const folder = join(root, name);
  for (const [path, data] of files) {
    await mkdir(join(folder, path, ".."), { recursive: true });
    await writeFile(join(folder, path), data);
  }
  return folder;
}

test("hashFile returns the sha256 hex of the contents", async () => {
  const file = join(root, "one.bin");
  await writeFile(file, "hello");
  assert.equal(await hashFile(file), createHash("sha256").update("hello").digest("hex"));
});

test("hashFolder is the same whatever order the files were written in", async () => {
  const files = [
    ["b/two.txt", "2"],
    ["a.txt", "1"],
    ["b/c/three.txt", "3"],
  ] as const;
  const first = await makeFolder("order-a", files);
  const second = await makeFolder("order-b", [...files].reverse());
  const a = await hashFolder(first);
  const b = await hashFolder(second);
  assert.deepEqual(a, b);
  assert.equal(a.size, 3);
});

test("hashFolder changes when a file is renamed or edited", async () => {
  const folder = await makeFolder("changes", [
    ["a.txt", "one"],
    ["b.txt", "two"],
  ]);
  const before = (await hashFolder(folder)).sha256;
  await rename(join(folder, "b.txt"), join(folder, "c.txt"));
  const renamed = (await hashFolder(folder)).sha256;
  assert.notEqual(renamed, before);
  await writeFile(join(folder, "c.txt"), "TWO");
  const edited = (await hashFolder(folder)).sha256;
  assert.notEqual(edited, renamed);
  assert.notEqual(edited, before);
});

test("AC-I1 hashFolder ignores the files that macOS adds when a folder is opened", async () => {
  const files = [["sub/a.txt", "one"]] as const;
  const plain = await makeFolder("plain", files);
  const opened = await makeFolder("opened", [
    ...files,
    [".DS_Store", "junk"],
    ["sub/._a.txt", "junk"],
    ["__MACOSX/sub/x", "junk"],
  ]);
  assert.deepEqual(await hashFolder(opened), await hashFolder(plain));
  assert.equal((await hashFolder(opened)).size, 3);
});

test("hashFile and hashFolder stop when their signal is aborted", async () => {
  const folder = await mkdtemp(join(tmpdir(), "satchel-hash-"));
  try {
    const big = join(folder, "big.bin");
    await writeFile(big, Buffer.alloc(64 * 1024 * 1024, 1));
    const controller = new AbortController();
    const hashing = hashFile(big, controller.signal);
    controller.abort();
    await assert.rejects(hashing, { name: "AbortError" });
    await assert.rejects(hashFolder(folder, controller.signal), { name: "AbortError" });
    assert.equal((await hashFolder(folder)).size, 64 * 1024 * 1024, "without a signal it is whole");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
