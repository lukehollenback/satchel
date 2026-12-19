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

/** The columns of a list, and what the panel of the open asset asks of them (AC-U165). */
export interface Shape {
  readonly columns: number;
  /** The most columns that an asset takes, so that it has the same size with and without the panel. */
  readonly widest: number;
  /** The cell that a person clicked, as it was without the panel. Its place comes before all others. */
  readonly held: Cell | null;
}

/** The last row has room for "Show All". */
export const SHOW_ALL_CELLS = 2;

const BACKGROUND_CELLS = 4;
/** An image takes as many cells along its longer side as the first of these that it fits into. */
const LONGER_SIDES = [64, 192, 512];

/** How many cells an asset takes, in its own proportions and never more than `widest`. */
export function cellSpan(card: AssetCardView, widest: number): Span {
  const { kind, width, height, previewKey } = card;
  if (previewKey === null || kind === "icon" || !width || !height) return { w: 1, h: 1 };
  const place = LONGER_SIDES.findIndex((side) => Math.max(width, height) <= side);
  const bySize = place === -1 ? LONGER_SIDES.length + 1 : place + 1;
  const longer = Math.min(kind === "background" ? BACKGROUND_CELLS : bySize, widest);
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

function isFree(taken: Taken, { w, h }: Span, x: number, y: number): boolean {
  return !taken.slice(y, y + h).some((row) => row?.subarray(x, x + w).includes(1));
}

/** Where the held cell begins. Only what would be below the panel moves, and no further than needed. */
const heldColumn = ({ x, w }: Cell, columns: number): number => Math.min(x, columns - w);

/** What is known about cells that were placed, so that the next page need not begin again. */
class Packing implements Packed {
  readonly cells: Cell[];
  readonly #shape: Shape;
  readonly #taken: Uint8Array[];
  /** The places in `cells` of those that cover each row. */
  readonly #byRow: number[][];
  /** From here on the rows belong to this packing. Those of the one before must stay as they are. */
  readonly #own = new Set<number>();
  /** The first row in which a span may still fit. Places are only ever taken, so it only grows. */
  readonly #firstRow: Map<number, number>;

  constructor(shape: Shape, before: Packing | null) {
    this.#shape = shape;
    this.cells = before === null ? [] : [...before.cells];
    this.#taken = before === null ? [] : [...before.#taken];
    this.#byRow = before === null ? [] : [...before.#byRow];
    this.#firstRow = new Map(before === null ? [] : before.#firstRow);
  }

  get rows(): number {
    return this.#taken.length;
  }

  add(card: AssetCardView): void {
    const { columns, widest, held } = this.#shape;
    const span = cellSpan(card, widest);
    const key = span.w * 100 + span.h;
    const isHeld = held?.card.id === card.id;
    const findIn = (row: number): number | null => {
      if (!isHeld) return findColumn(this.#taken, span, row, columns);
      const column = heldColumn(held, columns);
      return isFree(this.#taken, span, column, row) ? column : null;
    };
    let y = this.#firstRow.get(key) ?? 0;
    let x = findIn(y);
    while (x === null) {
      y += 1;
      x = findIn(y);
    }
    // The held one can leave a hole in the rows before it, which the next ones fill.
    if (!isHeld) this.#firstRow.set(key, y);
    for (let row = y; row < y + span.h; row += 1) {
      this.#ownRow(row);
      this.#taken[row]?.fill(1, x, x + span.w);
      this.#byRow[row]?.push(this.cells.length);
    }
    this.cells.push({ card, x, y, ...span });
  }

  /** The same cells with empty rows below them, until there are that many. */
  withRows(rows: number): Packing {
    const longer = new Packing(this.#shape, this);
    for (let row = this.rows; row < rows; row += 1) longer.#ownRow(row);
    return longer;
  }

  #ownRow(row: number): void {
    if (this.#own.has(row)) return;
    this.#own.add(row);
    this.#taken[row] = this.#taken[row]?.slice() ?? new Uint8Array(this.#shape.columns);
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
  shape: Shape,
): Packed {
  const packing = new Packing(shape, before === null ? null : asPacking(before));
  for (const card of cards) packing.add(card);
  return packing;
}

/** Leaves free rows at the end, so that a view can scroll further than to the last cell. */
export function withRows(packed: Packed, rows: number): Packed {
  return rows <= packed.rows ? packed : asPacking(packed).withRows(rows);
}

/** The cells that cover a part of the rows from `top` to `bottom`, without a look at the others. */
export function cellsBetween(packed: Packed, top: number, bottom: number): readonly Cell[] {
  return bottom <= top ? [] : asPacking(packed).between(top, bottom);
}

/** A few rows in which each card takes the first free place. The held one has its own before. */
class ShelfRows {
  readonly #cells = new Map<AssetCardView, Cell>();
  readonly #taken: readonly Uint8Array[];
  readonly #columns: number;
  /** How many places at the end of the last row are for "Show All". */
  readonly #kept: number;
  #free: number;

  constructor(columns: number, rows: number, kept: number) {
    this.#columns = columns;
    this.#kept = kept;
    this.#taken = Array.from({ length: rows }, () => new Uint8Array(columns));
    this.#taken.at(-1)?.fill(1, columns - kept);
    this.#free = columns * rows - kept;
  }

  get isFull(): boolean {
    return this.#free === 0;
  }

  has(card: AssetCardView): boolean {
    return this.#cells.has(card);
  }

  /** Puts the held cell where it was, or as near to it as "Show All" and the panel leave. */
  hold(held: Cell): void {
    const { y, w, h } = held;
    const isInLastRow = y + h === this.#taken.length;
    const x = heldColumn(held, this.#columns - (isInLastRow ? this.#kept : 0));
    if (x >= 0 && y + h <= this.#taken.length) this.#put(held.card, { w, h }, x, y);
  }

  place(card: AssetCardView, span: Span): boolean {
    for (let y = 0; y + span.h <= this.#taken.length; y += 1) {
      const x = findColumn(this.#taken, span, y, this.#columns);
      if (x === null) continue;
      this.#put(card, span, x, y);
      return true;
    }
    return false;
  }

  #put(card: AssetCardView, { w, h }: Span, x: number, y: number): void {
    for (const row of this.#taken.slice(y, y + h)) row.fill(1, x, x + w);
    this.#free -= w * h;
    this.#cells.set(card, { card, x, y, w, h });
  }

  /** In the order of the list. */
  cellsOf(cards: readonly AssetCardView[]): readonly Cell[] {
    return cards.flatMap((card) => this.#cells.get(card) ?? []);
  }
}

/** All assets in their own size, or null when they need more rows than that. */
export function placeAll(
  cards: readonly AssetCardView[],
  { columns, widest, held }: Shape,
  rows: number,
): Packed | null {
  const shelf = new ShelfRows(columns, rows, 0);
  if (held !== null) shelf.hold(held);
  for (const card of cards) {
    if (!shelf.has(card) && !shelf.place(card, cellSpan(card, widest))) return null;
  }
  const cells = shelf.cellsOf(cards);
  return { cells, rows: Math.max(0, ...cells.map(({ y, h }) => y + h)) };
}

/**
 * Fills a few rows, and keeps the last two places of the last row free for "Show All". An asset that
 * does not fit is skipped. It gets what the smaller ones after it leave free, in a smaller size.
 */
export function fillShelf(
  cards: readonly AssetCardView[],
  { columns, widest, held }: Shape,
  rows: number,
): readonly Cell[] {
  const shelf = new ShelfRows(columns, rows, SHOW_ALL_CELLS);
  if (held !== null) shelf.hold(held);
  const spanOf = (card: AssetCardView): Span => fitHeight(cellSpan(card, widest), rows);
  for (const card of cards) {
    if (shelf.isFull) break;
    if (!shelf.has(card)) shelf.place(card, spanOf(card));
  }
  for (const card of cards) {
    if (shelf.isFull) break;
    if (shelf.has(card)) continue;
    const span = spanOf(card);
    let side = Math.max(span.w, span.h) - 1;
    while (side > 0 && !shelf.place(card, shrink(span, side))) side -= 1;
  }
  return shelf.cellsOf(cards);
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
