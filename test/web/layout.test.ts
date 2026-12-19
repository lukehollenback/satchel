import assert from "node:assert/strict";
import { test } from "node:test";

import type { AssetCardView } from "../../src/api/contract.ts";
import { ASSET_KINDS } from "../../src/rules/kinds.ts";
import {
  type Cell,
  cellSpan,
  cellsBetween,
  fillShelf,
  nextCell,
  type Packed,
  packCells,
  placeAll,
  type Shape,
} from "../../web/src/library/layout.ts";
import { pick, seededRandom } from "../support/generated-packs.ts";

const RUNS = 1000;
const DIRECTIONS = ["left", "right", "up", "down"] as const;

const CARD: AssetCardView = {
  id: "0",
  packId: "pack",
  name: "Wall",
  kind: "sprite",
  path: "wall.png",
  width: 64,
  height: 64,
  isPixelArt: false,
  previewKey: "key",
  licenseState: "confirmed",
  hasLicenseCopy: true,
  blockedBy: null,
  isAgentNamed: false,
  hasNotice: false,
};

function generatedCards(random: () => number, count: number): readonly AssetCardView[] {
  const side = (): number => Math.ceil(2 ** (random() * 12));
  // Some lists hold only one kind of picture, as most packs do.
  const only =
    random() < 0.3 ? { width: side(), height: side(), kind: pick(random, ASSET_KINDS) } : {};
  return Array.from({ length: count }, (_, n) => ({
    ...CARD,
    id: `${n}`,
    kind: pick(random, ASSET_KINDS),
    width: side(),
    height: side(),
    previewKey: random() < 0.2 ? null : "key",
    ...only,
  }));
}

/** Columns without the panel of an asset beside them. */
const shapeOf = (columns: number): Shape => ({ columns, widest: columns, held: null });

const columnsOf = (random: () => number): number => 3 + Math.floor(random() * 30);
const countOf = (random: () => number): number => Math.floor(random() * 120);

/** Fails when a place is taken twice, or is outside the columns and rows. */
function assertApart(cells: readonly Cell[], columns: number, rows: number, what: string): void {
  const taken = new Set<number>();
  for (const { x, y, w, h } of cells) {
    assert.ok(x >= 0 && y >= 0 && w >= 1 && h >= 1 && x + w <= columns && y + h <= rows, what);
    for (let row = y; row < y + h; row += 1) {
      for (let column = x; column < x + w; column += 1) {
        const place = row * columns + column;
        assert.ok(!taken.has(place), `${what}: ${column}, ${row} is taken twice.`);
        taken.add(place);
      }
    }
  }
}

test("the size of an asset decides how many cells it takes", () => {
  const span = (card: Partial<AssetCardView>, columns = 12) => {
    const { w, h } = cellSpan({ ...CARD, ...card }, columns);
    return `${w}x${h}`;
  };
  assert.equal(span({ width: 64, height: 64 }), "1x1");
  assert.equal(span({ width: 65, height: 65 }), "2x2");
  assert.equal(span({ width: 192, height: 96 }), "2x1");
  assert.equal(span({ width: 170, height: 512 }), "1x3");
  assert.equal(span({ width: 513, height: 513 }), "4x4");
  assert.equal(span({ width: 4000, height: 10 }), "4x1");
  assert.equal(span({ kind: "background", width: 160, height: 90 }), "4x2");
  assert.equal(span({ kind: "icon", width: 512, height: 512 }), "1x1");
  assert.equal(span({ previewKey: null, width: 512, height: 512 }), "1x1");
  assert.equal(span({ width: null, height: null }), "1x1");
  // It is never wider than the page, and keeps its proportions.
  assert.equal(span({ width: 1024, height: 1024 }, 3), "3x3");
});

test("AC-U24 no two cells overlap and each is inside the columns", () => {
  const random = seededRandom(24);
  for (let run = 0; run < RUNS; run += 1) {
    const columns = columnsOf(random);
    const cards = generatedCards(random, countOf(random));
    const { cells, rows } = packCells(null, cards, shapeOf(columns));
    assert.deepEqual(
      cells.map(({ card }) => card),
      cards,
      "Each is there once, in its order.",
    );
    assertApart(cells, columns, rows, `run ${run}`);
    assert.equal(rows, Math.max(0, ...cells.map(({ y, h }) => y + h)));
  }
});

test("AC-U24 adding a page moves no cell", () => {
  const random = seededRandom(25);
  for (let run = 0; run < RUNS; run += 1) {
    const columns = columnsOf(random);
    const cards = generatedCards(random, countOf(random));
    const cut = Math.floor(random() * (cards.length + 1));
    const first = packCells(null, cards.slice(0, cut), shapeOf(columns));
    const before = structuredClone({ cells: first.cells, rows: first.rows });
    const whole = packCells(null, cards, shapeOf(columns));
    // Twice from the same page, because a page can be drawn again.
    for (let time = 0; time < 2; time += 1) {
      const both = packCells(first, cards.slice(cut), shapeOf(columns));
      assert.deepEqual(both.cells, whole.cells, `run ${run}`);
      assert.equal(both.rows, whole.rows);
      assert.deepEqual(cellsBetween(both, 0, both.rows), whole.cells);
    }
    assert.deepEqual({ cells: first.cells, rows: first.rows }, before);
    assert.deepEqual(cellsBetween(first, 0, first.rows), before.cells);
  }
});

test("AC-U24 a shelf never covers its Show All", () => {
  const random = seededRandom(26);
  for (let run = 0; run < RUNS; run += 1) {
    const [columns, rows] = [columnsOf(random), 1 + Math.floor(random() * 4)];
    const cards = generatedCards(random, countOf(random));
    const cells = fillShelf(cards, shapeOf(columns), rows);
    assertApart(cells, columns, rows, `run ${run}`);
    const covering = cells.filter(
      (cell) => cell.y + cell.h === rows && cell.x + cell.w > columns - 2,
    );
    assert.deepEqual(covering, [], `run ${run}`);
    const taken = cells.reduce((sum, { w, h }) => sum + w * h, 0);
    const hasAll = cells.length === cards.length;
    assert.ok(hasAll || taken === columns * rows - 2, `run ${run} has a hole.`);
    const places = cells.map(({ card }) => Number(card.id));
    assert.deepEqual(
      places,
      places.toSorted((a, b) => a - b),
    );
  }
});

test("AC-U24 a shelf of large images is full, also on a phone", () => {
  const icons = Array.from({ length: 50 }, (_, n) => ({ ...CARD, id: `${n}` }));
  const large = { ...CARD, id: "large", width: 900, height: 900 };
  assert.equal(fillShelf(icons, shapeOf(10), 3).length, 28);
  const mixed = fillShelf([large, ...icons], shapeOf(10), 3);
  // The large one is made to fit into the 3 rows.
  assert.deepEqual(mixed[0], { card: large, x: 0, y: 0, w: 3, h: 3 });
  assert.equal(mixed.length, 1 + 28 - 9);
  // None of them fits beside "Show All" in its own size.
  const many = Array.from({ length: 20 }, (_, n) => ({ ...large, id: `${n}` }));
  const phone = fillShelf(many, shapeOf(4), 3);
  assert.deepEqual(phone[0], { card: many[0], x: 0, y: 0, w: 2, h: 2 });
});

test("a shelf that has room for all of its assets shows them as the page of the pack does", () => {
  const random = seededRandom(165);
  for (let run = 0; run < RUNS; run += 1) {
    const shape = shapeOf(columnsOf(random));
    const cards = generatedCards(random, Math.floor(random() * 30));
    const { cells, rows } = packCells(null, cards, shape);
    const all = placeAll(cards, shape, 3);
    assert.deepEqual(all, rows <= 3 ? { cells, rows } : null, `run ${run}`);
  }
});

test("AC-U165 a clicked cell keeps its size and its column when the panel takes some", () => {
  const random = seededRandom(1650);
  for (let run = 0; run < RUNS; run += 1) {
    const all = columnsOf(random);
    const columns = 2 + Math.floor(random() * (all - 2));
    const open = { columns: all, widest: columns, held: null };
    const cards = generatedCards(random, 1 + countOf(random));
    const what = `run ${run}`;

    const before = packCells(null, cards, open).cells;
    const held = pick(random, before);
    const packed = packCells(null, cards, { columns, widest: columns, held });
    assertApart(packed.cells, columns, packed.rows, what);
    assert.deepEqual(
      packed.cells.map(({ card, w, h }) => [card.id, w, h]),
      before.map(({ card, w, h }) => [card.id, w, h]),
      "No cell changes its size, and all are there.",
    );
    const after = packed.cells.find(({ card }) => card === held.card) ?? assert.fail(what);
    assert.equal(after.x, Math.min(held.x, columns - held.w), what);

    const clicked = pick(
      random,
      fillShelf(cards, open, 3).length > 0 ? fillShelf(cards, open, 3) : before,
    );
    const shelf = fillShelf(cards, { columns, widest: columns, held: clicked }, 3);
    assertApart(shelf, columns, 3, what);
    const there = shelf.find(({ card }) => card === clicked.card);
    const isLast = clicked.y + clicked.h === 3;
    const right = columns - (isLast ? 2 : 0) - clicked.w;
    // Two columns are the least, and then the last row has room for "Show All" alone.
    if (right < 0) continue;
    const { x, y, w, h } = there ?? assert.fail(what);
    const kept = [Math.min(clicked.x, right), clicked.y, clicked.w, clicked.h];
    assert.deepEqual([x, y, w, h], kept, what);
  }
});

test("cellsBetween gives what a full scan gives", () => {
  const random = seededRandom(27);
  for (let run = 0; run < RUNS; run += 1) {
    const packed = packCells(
      null,
      generatedCards(random, countOf(random)),
      shapeOf(columnsOf(random)),
    );
    const top = random() * (packed.rows + 4) - 2;
    const bottom = top + random() * 8;
    const scanned = packed.cells.filter(({ y, h }) => y < bottom && y + h > top);
    assert.deepEqual(cellsBetween(packed, top, bottom), scanned, `run ${run}`);
  }
});

test("50,000 cells are placed in under 200 ms", () => {
  const random = seededRandom(28);
  const mixed = generatedCards(random, 50_000).map((card) => ({
    ...card,
    kind: "sprite" as const,
  }));
  // With an odd number of columns, each row has a hole that nothing in the list can fill.
  const pairs = mixed.map((card) => ({ ...card, width: 128, height: 128, previewKey: "key" }));
  for (const cards of [mixed, pairs]) {
    // The best of several, because another program can take the time of one.
    const times = Array.from({ length: 5 }, () => {
      const start = performance.now();
      let packed: Packed | null = null;
      for (let at = 0; at < cards.length; at += 500) {
        packed = packCells(packed, cards.slice(at, at + 500), shapeOf(13));
      }
      assert.equal(packed?.cells.length, 50_000);
      return performance.now() - start;
    });
    assert.ok(Math.min(...times) < 200, `It took ${times.map(Math.round).join(", ")} ms.`);
  }
});

/** The cells that the arrow keys lead to from the first one. */
function reachable(cells: readonly Cell[]): ReadonlySet<Cell> {
  const reached = new Set(cells.slice(0, 1));
  // A set that grows while it is read is read to its end.
  for (const cell of reached) {
    for (const direction of DIRECTIONS) {
      const next = nextCell(cells, cell, direction);
      if (next !== null) reached.add(next);
    }
  }
  return reached;
}

test("AC-U25 the arrow keys reach every cell, and go where they point", () => {
  const random = seededRandom(29);
  for (let run = 0; run < RUNS; run += 1) {
    const columns = columnsOf(random);
    const cards = generatedCards(random, countOf(random));
    const cells =
      run % 2 === 0
        ? fillShelf(cards, shapeOf(columns), 3)
        : packCells(null, cards, shapeOf(columns)).cells;
    assert.equal(reachable(cells).size, cells.length, `run ${run}`);
    for (const from of cells) {
      const [left, right] = [nextCell(cells, from, "left"), nextCell(cells, from, "right")];
      const [up, down] = [nextCell(cells, from, "up"), nextCell(cells, from, "down")];
      assert.ok(left === null || left.x + left.w <= from.x);
      assert.ok(right === null || right.x >= from.x + from.w);
      assert.ok(up === null || up.y + up.h <= from.y);
      assert.ok(down === null || down.y >= from.y + from.h);
      // Up and down find a cell as long as there is one, so nobody leaves a shelf too early.
      assert.equal(down === null, !cells.some(({ y }) => y >= from.y + from.h));
      assert.equal(up === null, !cells.some(({ y, h }) => y + h <= from.y));
    }
  }
});
