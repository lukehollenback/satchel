import assert from "node:assert/strict";
import { test } from "node:test";

import { shelvesQuerySchema } from "../../src/api/contract.ts";
import {
  anchorAt,
  assetsPerShelf,
  CELL_GAP,
  gridFor,
  MAX_SIZE,
  MIN_SIZE,
  placeShelves,
  type ShelfView,
  topAfter,
  topOf,
} from "../../web/src/library/shelf-places.ts";
import { seededRandom } from "../support/generated-packs.ts";

function shelfWith(packId: string, total: number, given = total): ShelfView {
  const assets = Array.from({ length: given }, (_, n) => ({
    id: `${packId}-${n}`,
    packId,
    name: `Wall ${n}`,
    kind: "icon" as const,
    path: `${n}.png`,
    width: 64,
    height: 64,
    isPixelArt: false,
    previewKey: "key",
    licenseState: "unknown" as const,
    hasLicenseCopy: null,
    blockedBy: null,
    isAgentNamed: false,
    hasNotice: false,
  }));
  return {
    packId,
    name: packId,
    vendor: null,
    collection: null,
    licenseId: null,
    licenseName: null,
    licenseState: "unknown",
    notices: 0,
    total,
    allowed: null,
    assets,
  };
}

test("cells fill the whole width at nearly the chosen size", () => {
  for (let width = 300; width <= 2600; width += 37) {
    for (let size = MIN_SIZE; size <= MAX_SIZE; size += 8) {
      const { columns, unit } = gridFor(width, size);
      assert.ok(Math.abs(columns * unit - CELL_GAP - width) < 0.01);
      assert.ok(columns === 3 || unit - CELL_GAP >= size - 0.01);
    }
  }
});

test("a shelf gets enough assets for every size of cells, and not more than the API gives", () => {
  for (const width of [390, 1400, 2560, 3840, 7680]) {
    const perShelf = assetsPerShelf(width);
    shelvesQuerySchema.parse({ perShelf: [String(perShelf)] });
    // Beside the filters, which are there only on a wide screen.
    const beside = width > 900 ? 232 : 0;
    const most = gridFor(width - beside - 40, MIN_SIZE).columns * 3 - 2;
    assert.ok(width > 3840 || perShelf >= most, `${perShelf} of ${most} at ${width}`);
  }
});

test('"Show All" is there only when the pack has more than is shown', () => {
  const grid = gridFor(10 * 87 - CELL_GAP, 84);
  assert.equal(grid.columns, 10);
  const look = (total: number, given?: number) => {
    const { places } = placeShelves([shelfWith("pack", total, given)], grid);
    const [place = assert.fail()] = places;
    return [place.cells.length, place.rows, place.hasMore];
  };
  assert.deepEqual(look(7), [7, 1, false]);
  assert.deepEqual(look(30), [30, 3, false]);
  assert.deepEqual(look(31), [28, 3, true]);
  // Whatever was sent, the number of the pack decides. Rows that it cannot fill are not there.
  assert.deepEqual(look(500, 20), [18, 2, true]);
});

test('AC-U103 no shelf has a hole before "Show All", however wide the window is', () => {
  for (let width = 300; width <= 25_000; width += 170) {
    const grid = gridFor(width, MIN_SIZE);
    const given = assetsPerShelf(width);
    const [place = assert.fail()] = placeShelves([shelfWith("pack", 5000, given)], grid).places;
    assert.ok(place.hasMore);
    assert.equal(place.cells.length, grid.columns * place.rows - 2, `at ${width}`);
    assert.ok(place.rows === 3 || given === 200, `${place.rows} rows at ${width}`);
  }
});

test("AC-U102 the next shelf takes the place of one that is gone", () => {
  const all = ["a", "b", "c", "d", "e"].map((id) => shelfWith(id, 30));
  const grid = gridFor(700, 84);
  const before = placeShelves(all, grid);
  const at = (id: string) => before.places.find(({ shelf }) => shelf.packId === id)?.top ?? 0;
  const anchor = anchorAt(before, at("c") + 40) ?? assert.fail();
  assert.equal(anchor.packId, "c");
  const left = (...ids: string[]) =>
    placeShelves(
      all.filter(({ packId }) => ids.includes(packId)),
      grid,
    );
  const without = left("a", "b", "d", "e");
  assert.equal(topOf(without, anchor), null);
  assert.equal(topAfter(without, anchor), without.places[2]?.top);
  assert.equal(topAfter(left("a", "e"), anchor), left("a", "e").places[1]?.top);
  const start = left("a", "b");
  assert.equal(topAfter(start, anchor), start.height, "Nothing follows, so it is the end.");
});

test("AC-U26 a place is found again after shelves were added above it or changed", () => {
  const random = seededRandom(26);
  const shelves = Array.from({ length: 60 }, (_, n) => shelfWith(`pack ${n}`, 1 + (n % 40)));
  const narrow = placeShelves(shelves, gridFor(700, 84));
  const added = placeShelves([shelfWith("new", 5), ...shelves], gridFor(700, 84));
  for (let run = 0; run < 1000; run += 1) {
    // Below the last shelf there is nothing to come back to.
    const top = random() * (narrow.height - 30);
    const anchor = anchorAt(narrow, top) ?? assert.fail("It is not at the top.");
    assert.ok(Math.abs((topOf(narrow, anchor) ?? 0) - top) < 0.01);
    const above = added.places[0] ?? assert.fail();
    const moved = (added.places[1]?.top ?? 0) - above.top;
    assert.ok(Math.abs((topOf(added, anchor) ?? 0) - top - moved) < 0.01);
    // With other cells, the shelf is still the first that can be seen.
    const large = placeShelves(shelves, gridFor(700, 132));
    assert.equal(anchorAt(large, topOf(large, anchor) ?? 0)?.packId, anchor.packId);
  }
  assert.equal(anchorAt(narrow, 0), null);
  assert.equal(topOf(narrow, { packId: "gone", offset: 0 }), null);
});
