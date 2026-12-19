import assert from "node:assert/strict";
import { test } from "node:test";

import { compareLines, type LineBlock } from "../../web/src/licenses/compare-lines.ts";
import { pick, seededRandom } from "../support/generated-packs.ts";

const short = (blocks: readonly LineBlock[]) =>
  blocks.map(({ kind, lines }) => `${kind}: ${lines.join(" ")}`);

/** One side of a comparison, put together again. */
const sideOf = (blocks: readonly LineBlock[], missing: "added" | "removed"): string =>
  blocks
    .filter(({ kind }) => kind !== missing)
    .flatMap(({ lines }) => lines)
    .join("\n");

test("AC-U34 only the lines that went and came are named as such", () => {
  assert.deepEqual(short(compareLines("a\nb\nc\nd", "a\nx\nc\nd\ne")), [
    "same: a",
    "removed: b",
    "added: x",
    "same: c d",
    "added: e",
  ]);
  assert.deepEqual(short(compareLines("a\nb", "a\nb")), ["same: a b"]);
  assert.deepEqual(short(compareLines("a", "b")), ["removed: a", "added: b"]);
  // How a system ends its lines is no change of a license.
  assert.deepEqual(short(compareLines("a\r\nb\rc", "a\nb\nc")), ["same: a b c"]);
});

test("AC-U34 a comparison holds both texts in full", () => {
  const random = seededRandom(34);
  for (let n = 0; n < 500; n += 1) {
    const text = () =>
      Array.from({ length: Math.floor(random() * 14) + 1 }, () =>
        pick(random, ["a", "b", "c", ""]),
      ).join("\n");
    const [before, after] = [text(), text()];
    const blocks = compareLines(before, after);
    assert.equal(sideOf(blocks, "added"), before);
    assert.equal(sideOf(blocks, "removed"), after);
    for (const [index, { kind, lines }] of blocks.entries()) {
      assert.ok(lines.length > 0);
      assert.notEqual(kind, blocks[index + 1]?.kind, "Neighbors of one kind are one block.");
    }
  }
});

test("AC-U34 long texts that have nothing in common are compared too", { timeout: 20_000 }, () => {
  const lines = (word: string) => Array.from({ length: 30_000 }, (_, n) => `${word} ${n}`);
  const [before, after] = [lines("old"), lines("new")];
  const blocks = compareLines(["first", ...before].join("\n"), ["first", ...after].join("\n"));
  assert.deepEqual(blocks, [
    { kind: "same", lines: ["first"] },
    { kind: "removed", lines: before },
    { kind: "added", lines: after },
  ]);
});
