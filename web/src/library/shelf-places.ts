import type { Shelves } from "../../../src/api/contract.ts";
import { type Cell, fillShelf, packCells, SHOW_ALL_CELLS } from "./layout.ts";

// Where each shelf is, in pixels. It is known for all of them, so that only those near the view
// have to be in the page (spec §11).

export type ShelfView = Shelves["items"][number];

export const MIN_SIZE = 52;
export const MAX_SIZE = 132;
export const DEFAULT_SIZE = 84;
/** Between two cells, and part of the unit. */
export const CELL_GAP = 3;

const SHELF_ROWS = 3;
/** The most that the API gives for one shelf. */
const MAX_PER_SHELF = 200;
/** Three cells are the least that "Show All" leaves room beside. */
const MIN_COLUMNS = 3;
/** With more, not even one row could be filled. Cells are then larger than chosen. */
const MAX_COLUMNS = MAX_PER_SHELF + SHOW_ALL_CELLS;
const SHELF_GAP = 30;
const NARROW = 640;
const HEAD = 46;
/** On a phone the name, the pack and its license are below each other. */
const NARROW_HEAD = 80;

export interface Grid {
  readonly columns: number;
  /** The side of one cell with its gap, in pixels. */
  readonly unit: number;
  /** The height of the line with the name. */
  readonly head: number;
}

/** Cells of nearly the chosen size that fill the whole width. */
export function gridFor(width: number, size: number): Grid {
  const fitting = Math.floor((width + CELL_GAP) / (size + CELL_GAP));
  const columns = Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, fitting));
  const head = width < NARROW ? NARROW_HEAD : HEAD;
  return { columns, unit: (width + CELL_GAP) / columns, head };
}

/** Enough for each size of cells at this width, so that the slider never has to ask again. */
export function assetsPerShelf(screenWidth: number): number {
  return Math.min(MAX_PER_SHELF, gridFor(screenWidth, MIN_SIZE).columns * SHELF_ROWS);
}

interface ShelfCells {
  readonly cells: readonly Cell[];
  readonly rows: number;
  /** Whether the pack has more than is on the shelf. */
  readonly hasMore: boolean;
}

export interface ShelfPlace extends ShelfCells {
  readonly shelf: ShelfView;
  readonly top: number;
  /** Without the gap to the next one. */
  readonly height: number;
}

export interface ShelfPlaces {
  readonly places: readonly ShelfPlace[];
  readonly packIds: readonly string[];
  readonly height: number;
}

/** More shelves, or a move of the slider back to where it was, place nothing twice. */
const placed = new WeakMap<ShelfView, { readonly columns: number } & ShelfCells>();

function cellsOf(shelf: ShelfView, columns: number): ShelfCells {
  const known = placed.get(shelf);
  if (known?.columns === columns) return known;
  const cells = { columns, ...placeCells(shelf, columns) };
  placed.set(shelf, cells);
  return cells;
}

function placeCells({ assets, total }: ShelfView, columns: number): ShelfCells {
  if (total <= assets.length) {
    const { cells, rows } = packCells(null, assets, columns);
    if (rows <= SHELF_ROWS) return { cells, rows, hasMore: false };
  }
  let rows = SHELF_ROWS;
  let cells = fillShelf(assets, columns, rows);
  // A very wide window can hold more than the API gives. Fewer rows then leave no hole (AC-U103).
  while (rows > 1 && cells.length < total && !fills(cells, columns * rows - SHOW_ALL_CELLS)) {
    rows -= 1;
    cells = fillShelf(assets, columns, rows);
  }
  return { cells, rows, hasMore: cells.length < total };
}

const fills = (cells: readonly Cell[], places: number): boolean =>
  cells.reduce((sum, { w, h }) => sum + w * h, 0) === places;

export function placeShelves(
  shelves: readonly ShelfView[],
  { columns, unit, head }: Grid,
): ShelfPlaces {
  let top = 0;
  const places = shelves.map((shelf): ShelfPlace => {
    const cells = cellsOf(shelf, columns);
    const place = { shelf, ...cells, top, height: head + cells.rows * unit };
    top += place.height + SHELF_GAP;
    return place;
  });
  return { places, packIds: shelves.map(({ packId }) => packId), height: top };
}

/** A place in the shelves that stays the same when the shelves above it change. */
export interface Anchor {
  readonly packId: string;
  /** How far the view begins below the top of that shelf, in pixels. Negative between two. */
  readonly offset: number;
  /** All shelves at that time, for when its own is gone, and to know how far they were read. */
  readonly packIds: readonly string[];
}

/** Null at the very top, where new shelves are to be seen and not scrolled past. */
export function anchorAt({ places, packIds }: ShelfPlaces, top: number): Anchor | null {
  if (top <= 0) return null;
  const place = places.find((each) => each.top + each.height > top) ?? places.at(-1);
  return place ? { packId: place.shelf.packId, offset: top - place.top, packIds } : null;
}

/** Where the view has to begin, or null when that shelf is not there. */
export function topOf(
  { places }: ShelfPlaces,
  { packId, offset }: Pick<Anchor, "packId" | "offset">,
): number | null {
  const place = places.find(({ shelf }) => shelf.packId === packId);
  return place === undefined ? null : place.top + Math.min(offset, place.height);
}

/** Where the next shelf is that followed the lost one and is still there, or else the end. */
export function topAfter({ places, height }: ShelfPlaces, { packId, packIds }: Anchor): number {
  const tops = new Map(places.map(({ shelf, top }) => [shelf.packId, top]));
  const next = packIds.slice(packIds.indexOf(packId) + 1).find((id) => tops.has(id));
  return next === undefined ? height : (tops.get(next) ?? 0);
}
