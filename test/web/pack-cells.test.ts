import assert from "node:assert/strict";
import { test } from "node:test";

import type { AssetCardView } from "../../src/api/contract.ts";
import { cellsBetween, packCells } from "../../web/src/library/layout.ts";
import {
  anchorIn,
  packGrid,
  topAfterAnchor,
  topOfAnchor,
} from "../../web/src/library/pack-cells.ts";
import { seededRandom } from "../support/generated-packs.ts";

/** Without the panel of an asset beside the list. */
const gridOf = (columns: number) => ({ columns, allColumns: columns, widest: columns });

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
    { columns: 9, widest: 9, held: null },
  );
  for (let count = 1; count <= parts.length; count += 1) {
    const packed = packGrid(parts.slice(0, count), gridOf(9));
    assert.deepEqual(packed.cells, whole.cells.slice(0, count * 200));
  }
  // Another number of columns begins anew, and the first one is still right afterwards.
  assert.notDeepEqual(packGrid(parts, gridOf(5)).cells, whole.cells);
  assert.deepEqual(packGrid(parts, gridOf(9)).cells, whole.cells);
});

test("the same parts are placed once", () => {
  const parts = partsOf(400, 200);
  assert.equal(packGrid(parts, gridOf(7)), packGrid([...parts], gridOf(7)));
});

test("a part that was read again is placed again, with those after it", () => {
  const [first = assert.fail(), second = assert.fail()] = partsOf(400, 200);
  packGrid([first, second], gridOf(7));
  const shorter = { items: first.items.slice(1) };
  const packed = packGrid([shorter, second], gridOf(7));
  assert.deepEqual(
    packed.cells,
    packCells(null, [...shorter.items, ...second.items], { columns: 7, widest: 7, held: null })
      .cells,
  );
});

test("AC-U95 the asset at the top is found again with cells of another size", () => {
  const parts = partsOf(1000, 200);
  const before = { packed: packGrid(parts, gridOf(12)), unit: 70 };
  const view = { top: 3000, bottom: 3800 };
  const anchor = anchorIn(before, view, []) ?? assert.fail("There is an asset.");
  const first = cellsBetween(before.packed, view.top / before.unit, view.bottom / before.unit);
  assert.ok(first.some(({ card }) => card.id === anchor.assetId));
  for (const columns of [5, 12, 20]) {
    const after = { packed: packGrid(parts, gridOf(columns)), unit: 840 / columns };
    const top = topOfAnchor(after, anchor) ?? assert.fail("It is still there.");
    const cell = after.packed.cells.find(({ card }) => card.id === anchor.assetId);
    assert.ok(cell);
    const [start, end] = [cell.y * after.unit, (cell.y + cell.h) * after.unit];
    assert.ok(start < top + 800 && end > top, "It can be seen.");
  }
});

test("AC-U95 an asset below the line over the cells is kept, and not one that it covers", () => {
  const place = { packed: packGrid(partsOf(1000, 200), gridOf(12)), unit: 70 };
  const view = { top: 3000, bottom: 3800, clear: 3040 };
  const anchor = anchorIn(place, view, []) ?? assert.fail("There is an asset.");
  const cell = place.packed.cells.find(({ card }) => card.id === anchor.assetId) ?? assert.fail();
  assert.ok(cell.y * place.unit >= view.clear, "It is seen whole at the top.");
});

test("AC-U95 an asset that is open keeps its place, and not the one at the top", () => {
  const parts = partsOf(1000, 200);
  const before = { packed: packGrid(parts, gridOf(12)), unit: 70 };
  const seen = cellsBetween(before.packed, 3400 / 70, 3600 / 70);
  const open = seen.at(-1) ?? assert.fail();
  const view = { top: 3000, bottom: 3800 };
  const anchor = anchorIn(before, view, ["gone", open.card.id]) ?? assert.fail();
  assert.equal(anchor.assetId, open.card.id);
  const after = { packed: packGrid(parts, gridOf(8)), unit: 105 };
  const cell = after.packed.cells.find(({ card }) => card.id === open.card.id) ?? assert.fail();
  const top = topOfAnchor(after, anchor) ?? assert.fail();
  assert.ok(Math.abs(cell.y * 105 - top - (open.y * 70 - view.top)) < 0.001);
  // Out of the view, it does not hold the list.
  const far = anchorIn(before, { top: 0, bottom: 300 }, [open.card.id]);
  assert.notEqual(far?.assetId, open.card.id);
});

test("at the very top nothing is kept, so that the head of the page stays in view", () => {
  const place = { packed: packGrid(partsOf(200, 200), gridOf(12)), unit: 70 };
  assert.equal(anchorIn(place, { top: 0, bottom: 800 }, []), null);
  assert.equal(anchorIn(place, { top: -120, bottom: 680 }, []), null);
});

test("AC-U102 when the asset at the top is gone, the next one is there", () => {
  const [{ items } = assert.fail()] = partsOf(600, 600);
  const before = { packed: packGrid([{ items }], gridOf(12)), unit: 70 };
  const anchor = anchorIn(before, { top: 1500, bottom: 2300 }, []) ?? assert.fail();
  const index = items.findIndex(({ id }) => id === anchor.assetId);
  // The one after it is gone too.
  const left = [...items.slice(0, index), ...items.slice(index + 2)];
  const after = { packed: packGrid([{ items: left }], gridOf(12)), unit: 70 };
  assert.equal(topOfAnchor(after, anchor), null);
  const next = after.packed.cells.find(({ card }) => card.id === items[index + 2]?.id);
  assert.ok(next);
  assert.equal(topAfterAnchor(after, anchor), next.y * 70 - anchor.offset);
  const none = { packed: packGrid([{ items: items.slice(0, index) }], gridOf(12)), unit: 70 };
  assert.equal(
    topAfterAnchor(none, anchor),
    none.packed.rows * 70,
    "The end, without any after it.",
  );
});

test("AC-U165 opening and closing an asset places nothing twice", () => {
  const parts = partsOf(1000, 200);
  const closed = { columns: 12, allColumns: 12, widest: 8 };
  const open = { ...closed, columns: 8 };
  const all = packGrid(parts, closed);
  const beside = packGrid(parts, open, "700");
  assert.equal(packGrid(parts, closed), all);
  assert.equal(packGrid(parts, open, "700"), beside);
  // One more part moves none of them, also beside the panel.
  const first = packGrid(parts.slice(0, 4), open, "700");
  assert.deepEqual(first.cells, beside.cells.slice(0, 800));
  // Near the end the view has to scroll as far as before to leave a cell where it was.
  for (const { card, y } of all.cells.slice(-60)) {
    const packed = packGrid(parts, open, card.id);
    const { cells, rows } = packed;
    const cell = cells.find((one) => one.card === card) ?? assert.fail();
    assert.ok(rows - cell.y >= all.rows - y, card.id);
    assert.ok(cellsBetween(packed, cell.y, rows).includes(cell), "It is drawn.");
  }
  // An asset that is not in the list, for example after a merge, holds nothing.
  assert.equal(packGrid(parts, open, "gone").cells.length, 1000);
});
