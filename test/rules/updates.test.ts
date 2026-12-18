import assert from "node:assert/strict";
import { test } from "node:test";

import { isVersionVariant } from "../../src/rules/updates.ts";

test("AC-I2 treats version and date differences as variants", () => {
  assert.ok(isVersionVariant("pack-v1.2.zip", "pack-v1.3.zip"));
  assert.ok(isVersionVariant("pack.zip", "pack (1).zip"));
  assert.ok(isVersionVariant("pack-2024-01-05.zip", "pack-2025-02-01.zip"));
  assert.ok(isVersionVariant("pack_v1.zip", "pack_v2.zip"));
  assert.ok(isVersionVariant("Pack-V1.zip", "pack_v2.7z"));
  assert.ok(isVersionVariant("dir/pack.zip", "pack (2).zip"));
});

test("AC-I12 does not treat volume numbers as versions", () => {
  assert.ok(!isVersionVariant("pack-vol1.zip", "pack-vol2.zip"));
  assert.ok(!isVersionVariant("pack-1.zip", "pack-2.zip"));
  assert.ok(!isVersionVariant("alpha.zip", "beta.zip"));
  assert.ok(!isVersionVariant("v1.zip", "v2.zip"));
});
