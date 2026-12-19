import assert from "node:assert/strict";
import { test } from "node:test";

import { AddedUploads } from "../../src/uploads/added-uploads.ts";

test("AC-U111 the last 1,000 uploads that were added are known", () => {
  const added = new AddedUploads();
  for (let n = 0; n < 1000; n += 1) added.add(`${n}`);
  assert.ok(added.has("0"));
  added.add("1000");
  assert.deepEqual(
    ["0", "1", "1000"].map((id) => added.has(id)),
    [false, true, true],
  );
});
