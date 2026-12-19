import assert from "node:assert/strict";
import { test } from "node:test";

import { fieldsToSend } from "../../web/src/asset/asset-form.ts";

test("AC-D9 an edit of an asset sends only what was changed, and nothing as null", () => {
  assert.deepEqual(fieldsToSend({}), {});
  assert.deepEqual(fieldsToSend({ name: "Gate", tags: ["old"] }), { name: "Gate", tags: ["old"] });
  // The license of the pack again.
  assert.deepEqual(fieldsToSend({ licenseId: "" }), { licenseId: null });
  assert.deepEqual(fieldsToSend({ licenseId: "1" }), { licenseId: "1" });
  assert.deepEqual(fieldsToSend({ state: "ignored" }), { isIgnored: true });
  assert.deepEqual(fieldsToSend({ state: "used" }), { isIgnored: false });
});
