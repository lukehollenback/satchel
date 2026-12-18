import assert from "node:assert/strict";
import { test } from "node:test";

import { toPrintable } from "../src/printable.ts";

test("control characters cannot reach the terminal", () => {
  assert.equal(toPrintable("\x1b[2Ja\x07b\x7fc\x9bd\0"), "\uFFFD[2Ja\uFFFDb\uFFFDc\uFFFDd\uFFFD");
});

test("line breaks cannot forge a second line", () => {
  assert.equal(toPrintable("a\r\nb\nc\u2028d\u2029e\x85f"), "a b c d e f");
});

test("bidirectional controls cannot reorder a line", () => {
  assert.equal(toPrintable("a\u202eb\u2066c\u200fd\u061ce"), "a\uFFFDb\uFFFDc\uFFFDd\uFFFDe");
});

test("ordinary text of any script is left alone", () => {
  assert.equal(toPrintable("Café → 森.zip 🌲"), "Café → 森.zip 🌲");
});
