import assert from "node:assert/strict";
import { test } from "node:test";

import type { AssetCardView } from "../../src/api/contract.ts";
import { cellsBetween, packCells } from "../../web/src/library/layout.ts";
import {
  anchorIn,
  packParts,
  topAfterAnchor,
  topOfAnchor,
} from "../../web/src/library/pack-cells.ts";
import { seededRandom } from "../support/generated-packs.ts";

const SIDES = [16, 64, 128, 300, 900];

function partsOf(count: number, perPart: number) {
  const random = seededRandom(7);
  const side = (): number => SIDES[Math.floor(random() * SIDES.length)] ?? 64;
  const cards = Array.from(
    { length: count },
    (_, n): AssetCardView => ({
      id: String(n),
      packId: "pack",
      name: `Wall ${n}`,
      kind: "sprite",
      path: `${n}.png`,
      width: side(),
      height: side(),
      isPixelArt: false,
      previewKey: "key",
      licenseState: "unknown",
      hasLicenseCopy: null,
      blockedBy: null,
      isAgentNamed: false,
      hasNotice: false,
    }),
  );
  return Array.from({ length: Math.ceil(count / perPart) }, (_, n) => ({
    items: cards.slice(n * perPart, (n + 1) * perPart),
  }));
}

test("parts that come one after the other are placed like one list", () => {
  const parts = partsOf(1000, 200);
  const whole = packCells(
    null,
    parts.flatMap(({ items }) => items),
    9,
  );
  for (let count = 1; count <= parts.length; count += 1) {
    const packed = packParts(parts.slice(0, count), 9);
    assert.deepEqual(packed.cells, whole.cells.slice(0, count * 200));
  }
  // Another number of columns begins anew, and the first one is still right afterwards.
  assert.notDeepEqual(packParts(parts, 5).cells, whole.cells);
  assert.deepEqual(packParts(parts, 9).cells, whole.cells);
});

test("the same parts are placed once", () => {
  const parts = partsOf(400, 200);
  assert.equal(packParts(parts, 7), packParts([...parts], 7));
});

test("a part that was read again is placed again, with those after it", () => {
  const [first = assert.fail(), second = assert.fail()] = partsOf(400, 200);
  packParts([first, second], 7);
  const shorter = { items: first.items.slice(1) };
  const packed = packParts([shorter, second], 7);
  assert.deepEqual(packed.cells, packCells(null, [...shorter.items, ...second.items], 7).cells);
});

test("AC-U95 the asset at the top is found again with cells of another size", () => {
  const parts = partsOf(1000, 200);
  const before = { packed: packParts(parts, 12), unit: 70 };
  const view = { top: 3000, bottom: 3800 };
  const anchor = anchorIn(before, view, []) ?? assert.fail("There is an asset.");
  const first = cellsBetween(before.packed, view.top / before.unit, view.bottom / before.unit);
  assert.ok(first.some(({ card }) => card.id === anchor.assetId));
  for (const columns of [5, 12, 20]) {
    const after = { packed: packParts(parts, columns), unit: 840 / columns };
    const top = topOfAnchor(after, anchor) ?? assert.fail("It is still there.");
    const cell = after.packed.cells.find(({ card }) => card.id === anchor.assetId);
    assert.ok(cell);
    const [start, end] = [cell.y * after.unit, (cell.y + cell.h) * after.unit];
    assert.ok(start < top + 800 && end > top, "It can be seen.");
  }
});

test("AC-U95 an asset that is open keeps its place, and not the one at the top", () => {
  const parts = partsOf(1000, 200);
  const before = { packed: packParts(parts, 12), unit: 70 };
  const seen = cellsBetween(before.packed, 3400 / 70, 3600 / 70);
  const open = seen.at(-1) ?? assert.fail();
  const view = { top: 3000, bottom: 3800 };
  const anchor = anchorIn(before, view, ["gone", open.card.id]) ?? assert.fail();
  assert.equal(anchor.assetId, open.card.id);
  const after = { packed: packParts(parts, 8), unit: 105 };
  const cell = after.packed.cells.find(({ card }) => card.id === open.card.id) ?? assert.fail();
  const top = topOfAnchor(after, anchor) ?? assert.fail();
  assert.ok(Math.abs(cell.y * 105 - top - (open.y * 70 - view.top)) < 0.001);
  // Out of the view, it does not hold the list.
  const far = anchorIn(before, { top: 0, bottom: 300 }, [open.card.id]);
  assert.notEqual(far?.assetId, open.card.id);
});

test("at the very top nothing is kept, so that the head of the page stays in view", () => {
  const place = { packed: packParts(partsOf(200, 200), 12), unit: 70 };
  assert.equal(anchorIn(place, { top: 0, bottom: 800 }, []), null);
  assert.equal(anchorIn(place, { top: -120, bottom: 680 }, []), null);
});

test("AC-U102 when the asset at the top is gone, the next one is there", () => {
  const [{ items } = assert.fail()] = partsOf(600, 600);
  const before = { packed: packParts([{ items }], 12), unit: 70 };
  const anchor = anchorIn(before, { top: 1500, bottom: 2300 }, []) ?? assert.fail();
  const index = items.findIndex(({ id }) => id === anchor.assetId);
  // The one after it is gone too.
  const left = [...items.slice(0, index), ...items.slice(index + 2)];
  const after = { packed: packParts([{ items: left }], 12), unit: 70 };
  assert.equal(topOfAnchor(after, anchor), null);
  const next = after.packed.cells.find(({ card }) => card.id === items[index + 2]?.id);
  assert.ok(next);
  assert.equal(topAfterAnchor(after, anchor), next.y * 70 - anchor.offset);
  const none = { packed: packParts([{ items: items.slice(0, index) }], 12), unit: 70 };
  assert.equal(
    topAfterAnchor(none, anchor),
    none.packed.rows * 70,
    "The end, without any after it.",
  );
});
