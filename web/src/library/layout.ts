import type { AssetCardView } from "../../../src/api/contract.ts";

// Where each asset is, in cells and not in pixels (spec §11, AC-U24). Assets are put like items into
// a bag: each takes the first free place in the order of the list.

export interface Cell {
  readonly card: AssetCardView;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface Packed {
  readonly cells: readonly Cell[];
  readonly rows: number;
}

export type Direction = "left" | "right" | "up" | "down";

interface Span {
  readonly w: number;
  readonly h: number;
}

/** The last row has room for "Show All". */
export const SHOW_ALL_CELLS = 2;

const BACKGROUND_CELLS = 4;
/** An image takes as many cells along its longer side as the first of these that it fits into. */
const LONGER_SIDES = [64, 192, 512];

/** How many cells an asset takes, in its own proportions and never wider than the page. */
export function cellSpan(card: AssetCardView, columns: number): Span {
  const { kind, width, height, previewKey } = card;
  if (previewKey === null || kind === "icon" || !width || !height) return { w: 1, h: 1 };
  const place = LONGER_SIDES.findIndex((side) => Math.max(width, height) <= side);
  const bySize = place === -1 ? LONGER_SIDES.length + 1 : place + 1;
  const longer = Math.min(kind === "background" ? BACKGROUND_CELLS : bySize, columns);
  const shorter = (ratio: number): number => Math.max(1, Math.round(longer * ratio));
  return width >= height
    ? { w: longer, h: shorter(height / width) }
    : { w: shorter(width / height), h: longer };
}

/** Which places of each row are taken. A row that is not there yet is free. */
type Taken = readonly (Uint8Array | undefined)[];

function findColumn(taken: Taken, { w, h }: Span, y: number, columns: number): number | null {
  let x = 0;
  search: while (x + w <= columns) {
    for (let row = y; row < y + h; row += 1) {
      for (let column = x + w - 1; column >= x; column -= 1) {
        if (taken[row]?.[column]) {
          // Nothing that still covers this place can fit.
          x = column + 1;
          continue search;
        }
      }
    }
    return x;
  }
  return null;
}

/** What is known about cells that were placed, so that the next page need not begin again. */
class Packing implements Packed {
  readonly cells: Cell[];
  readonly #columns: number;
  readonly #taken: Uint8Array[];
  /** The places in `cells` of those that cover each row. */
  readonly #byRow: number[][];
  /** From here on the rows belong to this packing. Those of the one before must stay as they are. */
  readonly #own = new Set<number>();
  /** The first row in which a span may still fit. Places are only ever taken, so it only grows. */
  readonly #firstRow: Map<number, number>;

  constructor(columns: number, before: Packing | null) {
    this.#columns = columns;
    this.cells = before === null ? [] : [...before.cells];
    this.#taken = before === null ? [] : [...before.#taken];
    this.#byRow = before === null ? [] : [...before.#byRow];
    this.#firstRow = new Map(before === null ? [] : before.#firstRow);
  }

  get rows(): number {
    return this.#taken.length;
  }

  add(card: AssetCardView): void {
    const span = cellSpan(card, this.#columns);
    const key = span.w * 100 + span.h;
    let y = this.#firstRow.get(key) ?? 0;
    let x = findColumn(this.#taken, span, y, this.#columns);
    while (x === null) {
      y += 1;
      x = findColumn(this.#taken, span, y, this.#columns);
    }
    this.#firstRow.set(key, y);
    for (let row = y; row < y + span.h; row += 1) {
      this.#ownRow(row);
      this.#taken[row]?.fill(1, x, x + span.w);
      this.#byRow[row]?.push(this.cells.length);
    }
    this.cells.push({ card, x, y, ...span });
  }

  #ownRow(row: number): void {
    if (this.#own.has(row)) return;
    this.#own.add(row);
    this.#taken[row] = this.#taken[row]?.slice() ?? new Uint8Array(this.#columns);
    this.#byRow[row] = this.#byRow[row]?.slice() ?? [];
  }

  between(top: number, bottom: number): readonly Cell[] {
    const first = Math.max(0, Math.floor(top));
    const found: number[] = [];
    for (let row = first; row < Math.min(this.rows, bottom); row += 1) {
      for (const place of this.#byRow[row] ?? []) {
        // One that covers several rows is taken in the first of them.
        if (row === first || this.cells[place]?.y === row) found.push(place);
      }
    }
    return found.sort((a, b) => a - b).flatMap((place) => this.cells[place] ?? []);
  }
}

function asPacking(packed: Packed): Packing {
  if (packed instanceof Packing) return packed;
  throw new Error("Only what packCells returned can be gone on with.");
}

/** Places more assets after those of `before`, which stay where they are and are not changed. */
export function packCells(
  before: Packed | null,
  cards: readonly AssetCardView[],
  columns: number,
): Packed {
  const packing = new Packing(columns, before === null ? null : asPacking(before));
  for (const card of cards) packing.add(card);
  return packing;
}

/** The cells that cover a part of the rows from `top` to `bottom`, without a look at the others. */
export function cellsBetween(packed: Packed, top: number, bottom: number): readonly Cell[] {
  return bottom <= top ? [] : asPacking(packed).between(top, bottom);
}

/**
 * Fills a few rows, and keeps the last two places of the last row free for "Show All". An asset that
 * does not fit is skipped. It gets what the smaller ones after it leave free, in a smaller size.
 */
export function fillShelf(
  cards: readonly AssetCardView[],
  columns: number,
  rows: number,
): readonly Cell[] {
  const taken = Array.from({ length: rows }, () => new Uint8Array(columns));
  taken.at(-1)?.fill(1, columns - SHOW_ALL_CELLS);
  let free = columns * rows - SHOW_ALL_CELLS;
  const cells = new Map<AssetCardView, Cell>();
  const place = (card: AssetCardView, span: Span): boolean => {
    for (let y = 0; y + span.h <= rows; y += 1) {
      const x = findColumn(taken, span, y, columns);
      if (x === null) continue;
      for (const row of taken.slice(y, y + span.h)) row.fill(1, x, x + span.w);
      free -= span.w * span.h;
      cells.set(card, { card, x, y, ...span });
      return true;
    }
    return false;
  };
  for (const card of cards) {
    if (free === 0) break;
    place(card, fitHeight(cellSpan(card, columns), rows));
  }
  for (const card of cards) {
    if (free === 0) break;
    if (cells.has(card)) continue;
    const span = fitHeight(cellSpan(card, columns), rows);
    let side = Math.max(span.w, span.h) - 1;
    while (side > 0 && !place(card, shrink(span, side))) side -= 1;
  }
  return cards.flatMap((card) => cells.get(card) ?? []);
}

function fitHeight(span: Span, rows: number): Span {
  return span.h <= rows
    ? span
    : shrink(span, Math.floor((Math.max(span.w, span.h) * rows) / span.h));
}

/** The same proportions with no side longer than `side`. */
function shrink({ w, h }: Span, side: number): Span {
  const longer = Math.max(w, h);
  if (longer <= side) return { w, h };
  const scaled = (length: number): number => Math.max(1, Math.round((length * side) / longer));
  return { w: scaled(w), h: scaled(h) };
}

/** How far two stretches are apart, or 0 when they share a part. */
const gapBetween = (a: number, aLength: number, b: number, bLength: number): number =>
  Math.max(0, a - (b + bLength), b - (a + aLength));

const sharePart = (a: number, aLength: number, b: number, bLength: number): boolean =>
  a < b + bLength && b < a + aLength;

/**
 * The cell that an arrow key leads to, or null at the edge. Left and right stay in the rows of the
 * cell. Up and down take the nearest, and prefer what is straight above or below.
 */
export function nextCell(cells: readonly Cell[], from: Cell, direction: Direction): Cell | null {
  const isSideways = direction === "left" || direction === "right";
  const isForward = direction === "right" || direction === "down";
  let best: Cell | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const cell of cells) {
    const ahead = isSideways
      ? isForward
        ? cell.x - (from.x + from.w)
        : from.x - (cell.x + cell.w)
      : isForward
        ? cell.y - (from.y + from.h)
        : from.y - (cell.y + cell.h);
    if (ahead < 0) continue;
    if (isSideways && !sharePart(from.y, from.h, cell.y, cell.h)) continue;
    const aside = isSideways ? 0 : gapBetween(from.x, from.w, cell.x, cell.w);
    // Of several that are as near, the one that starts where this one does.
    const shift = isSideways ? Math.abs(cell.y - from.y) : Math.abs(cell.x - from.x);
    const score = (ahead + aside * 3) * 1000 + shift;
    if (score < bestScore) {
      best = cell;
      bestScore = score;
    }
  }
  return best;
}
