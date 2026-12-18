import assert from "node:assert/strict";
import { test } from "node:test";

import { readFont } from "../../src/previews/font-file.ts";
import { makeFont, toWoff } from "../support/fonts.ts";

test("AC-Q14 the sample has only characters that the font has", () => {
  assert.equal(readFont(makeFont("block", [" ", "~"])).sample, "AaBbGg 123");
  assert.equal(readFont(makeFont("block", ["A", "Z"])).sample, "ABG");
  assert.equal(readFont(makeFont("block", ["0", "9"])).sample, "123");
  assert.equal(readFont(makeFont("block", ["а", "я"])).sample, "абвгдежз");
  // Fonts of icons use the characters that have no meaning of their own.
  assert.equal([...readFont(makeFont("block", ["\uE000", "\uE0FF"])).sample].length, 8);
  // `&` and `<` would be read as markup.
  assert.equal(readFont(makeFont("block", ["%", "."])).sample, "%'()*+,-");
});

test("a WOFF font becomes the font that it was made from", () => {
  const font = makeFont("block", [" ", "~"]);
  const { bytes, sample } = readFont(toWoff(font));
  assert.deepEqual(bytes, font);
  assert.equal(sample, "AaBbGg 123");
});

test("what is not a font is refused with a reason", () => {
  const font = makeFont("block", [" ", "~"]);
  const growing = toWoff(font);
  growing.writeUInt32BE(0x7fffffff, 44 + 12);
  for (const bytes of [
    Buffer.alloc(0),
    Buffer.from("no font"),
    font.subarray(0, 100),
    toWoff(font).subarray(0, 300),
    growing,
  ]) {
    assert.throws(() => readFont(bytes), /^Error: It is not a font that can be read\.$/);
  }
  assert.throws(() => readFont(makeFont("block", [" ", " "])), /no characters that can be shown/);
});
