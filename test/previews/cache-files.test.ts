import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import { ulid } from "ulid";

import { draftPath, previewPath, removeDrafts } from "../../src/previews/cache-files.ts";
import { filesUnder, writeTree } from "../support/importing.ts";

test("only what a stop left of a preview is removed from the cache", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "satchel-cache-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const key = "ab".repeat(32);
  const [old, now, later] = [ulid(1000), ulid(2000), ulid(3000)];
  const inCache = (path: string) => relative(folder, path).replaceAll("\\", "/");
  const preview = inCache(previewPath(folder, key));
  const draft = (id: string) => inCache(draftPath(previewPath(folder, key), id));
  assert.equal(preview, `ab/${key}.webp`);
  const kept = [
    preview,
    // This one is being written now.
    draft(later),
    `${key}.webp.${old}.tmp`,
    `notes/${key}.webp.${old}.tmp`,
    `ab/deeper/${key}.webp.${old}.tmp`,
    `ab/${key}.webp.tmp`,
    `ab/${key}.webp.${old}.tmp.txt`,
    `ab/${key.slice(1)}.webp.${old}.tmp`,
    `ab/mine.${old}.tmp`,
  ];
  await writeTree(folder, Object.fromEntries([...kept, draft(old)].map((path) => [path, "x"])));
  await removeDrafts(folder, now);
  assert.deepEqual(await filesUnder(folder), kept.sort());
  // A cache that was never used has nothing to remove.
  await removeDrafts(join(folder, "missing"), now);
});
