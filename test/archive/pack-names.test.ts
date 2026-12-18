import assert from "node:assert/strict";
import { test } from "node:test";

import { type CreateAt, PackNames } from "../../src/archive/pack-names.ts";

const always: CreateAt<true> = async () => true;

/** A disk that also treats `z` and `s` as the same letter, which the names alone cannot show. */
function pickyDisk(): { taken: Map<string, "file" | "folder">; create: CreateAt<true> } {
  const taken = new Map<string, "file" | "folder">();
  const fold = (path: string) => path.replaceAll("z", "s");
  return {
    taken,
    create: async (path) => {
      if (taken.has(fold(path))) return null;
      taken.set(fold(path), "file");
      return true;
    },
  };
}

test("AC-I19 names that some disks treat as equal are renamed on every disk", async () => {
  for (const [first, second, renamed] of [
    ["\u03c2.png", "\u03c3.png", "\u03c3~2.png"],
    ["stra\u00dfe.png", "STRASSE.png", "STRASSE~2.png"],
    ["Readme", "readme", "readme~2"],
  ] as const) {
    const names = new PackNames(always);
    assert.equal((await names.claimFile(first, always)).path, first);
    assert.equal((await names.claimFile(second, always)).path, renamed);
  }
});

test("AC-I19 a name that only the disk considers taken gets the next suffix", async () => {
  const disk = pickyDisk();
  const names = new PackNames(always);
  assert.equal((await names.claimFile("maze.png", disk.create)).path, "maze.png");
  assert.equal((await names.claimFile("mase.png", disk.create)).path, "mase~2.png");
  assert.equal((await names.claimFile("mase.png", disk.create)).path, "mase~3.png");
});

test("AC-I19 a folder that only the disk considers taken is renamed for all its files", async () => {
  const disk = pickyDisk();
  const names = new PackNames(disk.create);
  await names.claimFile("maze", disk.create);
  assert.equal((await names.claimFile("mase/a", disk.create)).path, "mase~2/a");
  assert.equal((await names.claimFile("mase/b", disk.create)).path, "mase~2/b");
});

test("a released name is free again and other suffixes stay taken", async () => {
  const names = new PackNames(always);
  await names.claimFolder("set", always);
  const second = await names.claimFolder("set", always);
  assert.equal(second.path, "set~2");
  second.release();
  assert.equal((await names.claimFolder("set", always)).path, "set~2");
});

test("a claimed folder is never shared with entries that name it", async () => {
  const names = new PackNames(always);
  await names.claimFolder("set", always);
  assert.equal((await names.claimFile("set/a.png", always)).path, "set~2/a.png");
});

test("AC-I3 many equal names take time in proportion to their number", async () => {
  const names = new PackNames(always);
  const started = performance.now();
  let last = "";
  for (let count = 0; count < 50_000; count += 1) {
    last = (await names.claimFile("a.txt", always)).path;
  }
  assert.equal(last, "a~50000.txt");
  // Trying every suffix from the start took more than a minute for this many.
  assert.ok(performance.now() - started < 5000);
});
