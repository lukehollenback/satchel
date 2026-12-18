import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { flushFolders } from "../../src/import/flush.ts";
import { withFsHook } from "../support/fs-hook.ts";

test("AC-I28 a refused flush of a folder is expected on Windows and an error elsewhere", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "satchel-flush-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const before = async (): Promise<void> => {
    throw Object.assign(new Error("EPERM: fsync"), { code: "EPERM", syscall: "fsync" });
  };
  await withFsHook({ before }, async () => {
    await flushFolders([folder], "win32");
    await assert.rejects(flushFolders([folder], "linux"), { code: "EPERM" });
  });
  await assert.rejects(flushFolders([join(folder, "gone")], "win32"), { code: "ENOENT" });
});
