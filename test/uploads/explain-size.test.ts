import assert from "node:assert/strict";
import { test } from "node:test";

import { explainSize } from "../../src/uploads/explain-size.ts";

const GB = 1024 ** 3;

test("AC-U90 the size is left out when it would be written like the limit", () => {
  const explain = (...sizes: number[]) =>
    explainSize(
      sizes.map((size) => ({ size })),
      20 * GB,
    );
  assert.equal(explain(10 * GB, 10 * GB), null);
  assert.equal(
    explain(20 * GB, 1),
    "This has more than the limit of 20 GB. EXTRACT_MAX_BYTES raises it.",
  );
  assert.equal(
    explain(23 * GB),
    "This has 23 GB, more than the limit of 20 GB. EXTRACT_MAX_BYTES raises it.",
  );
});
