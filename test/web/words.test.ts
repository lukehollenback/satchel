import assert from "node:assert/strict";
import { test } from "node:test";

import { formatCount, formatNumber, formatSize } from "../../web/src/words.ts";

test("numbers and counts are written for a person", () => {
  assert.equal(formatNumber(1382), "1,382");
  assert.equal(formatCount(0, "pack"), "0 packs");
  assert.equal(formatCount(1, "asset"), "1 asset");
  assert.equal(formatCount(400_000, "asset"), "400,000 assets");
});

test("sizes have one unit and never read 1024 of it", () => {
  const sizes = [0, 1, 1023, 1024, 1536, 1024 ** 2 - 1, 1024 ** 2, 1.25 * 1024 ** 3, 5 * 1024 ** 4];
  assert.deepEqual(sizes.map(formatSize), [
    "0 bytes",
    "1 byte",
    "1,023 bytes",
    "1 KB",
    "1.5 KB",
    "1 MB",
    "1 MB",
    "1.3 GB",
    "5,120 GB",
  ]);
});
