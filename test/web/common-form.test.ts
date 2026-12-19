import assert from "node:assert/strict";
import { test } from "node:test";

import type { AssetForm } from "../../web/src/asset/asset-form.ts";
import { fieldsToSend } from "../../web/src/common-form.ts";

test("AC-D9 an edit of an asset or a pack sends only what was changed, and nothing as null", () => {
  assert.deepEqual(fieldsToSend({}), {});
  assert.deepEqual(fieldsToSend<AssetForm>({ name: "Gate", tags: ["old"] }), {
    name: "Gate",
    tags: ["old"],
  });
  // None of its own any more.
  assert.deepEqual(fieldsToSend({ licenseId: "" }), { licenseId: null });
  assert.deepEqual(fieldsToSend({ licenseId: "1" }), { licenseId: "1" });
  assert.deepEqual(fieldsToSend({ state: "ignored" }), { isIgnored: true });
  assert.deepEqual(fieldsToSend({ state: "used" }), { isIgnored: false });
});
