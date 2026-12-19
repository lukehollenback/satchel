import type { Shelves } from "../../../src/api/contract.ts";
import { type Cell, fillShelf, placeAll, SHOW_ALL_CELLS, type Shape } from "./layout.ts";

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
const NARROW = 640;
interface Spacing {
  /** The height of the line with the name. `library.css` has the same numbers. */
  readonly head: number;
  /** Between two shelves. */
  readonly gap: number;
}

/** Where the list is narrow, the vendor and the collection are below the name. */
const SPACING = { wide: { head: 30, gap: 20 }, narrow: { head: 50, gap: 20 } };
/** In a small window all of the line fits a finger (AC-U169). What it has around it is a gap too. */
const SPACING_FOR_HAND = { wide: { head: 40, gap: 16 }, narrow: { head: 80, gap: 6 } };

/** The panel of an open asset is at least as wide, and this far from the edge of the window. */
const MIN_SIDE = 300;
const SIDE_GAP = 8;

/**
 * Where the panel of an asset is. In a small window it is a sheet `over` the list. In a large one it
 * takes whole columns while it is `beside` the list, and none while it is `closed`.
 */
export type PanelPlace = "over" | "closed" | "beside";

export interface Grid extends Spacing {
  readonly columns: number;
  /** How many there are without the panel. */
  readonly allColumns: number;
  /** The most columns that one asset takes. It is the same with and without the panel (AC-U165). */
  readonly widest: number;
  /** The side of one cell with its gap, in pixels. */
  readonly unit: number;
  /** The width that the panel gets when it is beside the list, in whole pixels. */
  readonly side: number;
}

/**
 * Cells of nearly the chosen size that fill the whole width. That is the width without the panel,
 * which changes neither it nor the size.
 */
export function gridFor(width: number, size: number, panel: PanelPlace): Grid {
  const fitting = Math.floor((width + CELL_GAP) / (size + CELL_GAP));
  const allColumns = Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, fitting));
  const unit = (width + CELL_GAP) / allColumns;
  const left = Math.max(SHOW_ALL_CELLS, allColumns - Math.ceil((MIN_SIDE + SIDE_GAP) / unit));
  const taken = Math.floor((allColumns - left) * unit);
  const isBeside = panel === "beside";
  const spacing = panel === "over" ? SPACING_FOR_HAND : SPACING;
  return {
    columns: isBeside ? left : allColumns,
    allColumns,
    widest: panel === "over" ? allColumns : left,
    unit,
    ...((isBeside ? width - taken : width) < NARROW ? spacing.narrow : spacing.wide),
    side: taken - SIDE_GAP,
  };
}

/** Enough for each size of cells at this width, so that the slider never has to ask again. */
export function assetsPerShelf(screenWidth: number): number {
  return Math.min(MAX_PER_SHELF, gridFor(screenWidth, MIN_SIZE, "closed").columns * SHELF_ROWS);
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
  readonly unit: number;
  readonly head: number;
}

type PlacedShelves = WeakMap<ShelfView, { readonly shape: Shape } & ShelfCells>;

/** Without the panel and with it, so that opening and closing it places nothing twice. */
const withoutPanel: PlacedShelves = new WeakMap();
const withPanel: PlacedShelves = new WeakMap();

function cellsOf(shelf: ShelfView, shape: Shape, placed: PlacedShelves): ShelfCells {
  const known = placed.get(shelf);
  const isSame =
    known?.shape.columns === shape.columns &&
    known.shape.widest === shape.widest &&
    known.shape.held === shape.held;
  if (isSame) return known;
  const cells = { shape, ...placeCells(shelf, shape) };
  placed.set(shelf, cells);
  return cells;
}

/** "Show All" goes below what was clicked when the panel leaves no room beside it. */
function leastRows({ columns, held }: Shape): number {
  if (held === null) return 1;
  const below = held.y + held.h;
  return held.w > columns - SHOW_ALL_CELLS ? below + 1 : below;
}

function placeCells({ assets, total }: ShelfView, shape: Shape): ShelfCells {
  const all = total <= assets.length ? placeAll(assets, shape, SHELF_ROWS) : null;
  if (all !== null) return { ...all, hasMore: false };
  const least = leastRows(shape);
  let rows = Math.max(SHELF_ROWS, least);
  let cells = fillShelf(assets, shape, rows);
  const isFull = (): boolean => fills(cells, shape.columns * rows - SHOW_ALL_CELLS);
  // A very wide window can hold more than the API gives. Fewer rows then leave no hole (AC-U103).
  while (rows > least && cells.length < total && !isFull()) {
    rows -= 1;
    cells = fillShelf(assets, shape, rows);
  }
  return { cells, rows, hasMore: cells.length < total };
}

/** The cells of a shelf. What a person clicked keeps its place when the panel takes columns. */
function cellsInGrid(shelf: ShelfView, grid: Grid, openedId: string | null): ShelfCells {
  const { columns, allColumns, widest } = grid;
  const all = { columns: allColumns, widest, held: null };
  if (columns === allColumns) return cellsOf(shelf, all, withoutPanel);
  const isHere = openedId !== null && shelf.assets.some(({ id }) => id === openedId);
  const before = isHere ? cellsOf(shelf, all, withoutPanel).cells : [];
  const held = before.find(({ card }) => card.id === openedId) ?? null;
  return cellsOf(shelf, { columns, widest, held }, withPanel);
}

const fills = (cells: readonly Cell[], places: number): boolean =>
  cells.reduce((sum, { w, h }) => sum + w * h, 0) === places;

/** `openedId` is the asset whose opening brought the panel, or null without one beside the list. */
export function placeShelves(
  shelves: readonly ShelfView[],
  grid: Grid,
  openedId: string | null = null,
): ShelfPlaces {
  const { unit, head, gap } = grid;
  let top = 0;
  const places = shelves.map((shelf): ShelfPlace => {
    const cells = cellsInGrid(shelf, grid, openedId);
    const place = { shelf, ...cells, top, height: head + cells.rows * unit };
    top += place.height + gap;
    return place;
  });
  return { places, packIds: shelves.map(({ packId }) => packId), height: top, unit, head };
}

/** A place in the shelves that stays the same when the shelves above it change. */
export interface Anchor {
  readonly packId: string;
  /** How far the view begins below the top of that shelf, in pixels. Negative when it is above. */
  readonly offset: number;
  /** The asset that has to stay where it is, with how far its cell is below the top of the shelf. */
  readonly cell: { readonly assetId: string; readonly top: number } | null;
  /** All shelves at that time, for when its own is gone, and to know how far they were read. */
  readonly packIds: readonly string[];
}

/** What can be seen, in pixels from the top of the list. */
interface Seen {
  readonly top: number;
  readonly bottom: number;
}

function topOfCell({ unit, head }: ShelfPlaces, place: ShelfPlace, assetId: string): number | null {
  const cell = place.cells.find(({ card }) => card.id === assetId);
  return cell === undefined ? null : head + cell.y * unit;
}

/**
 * The open asset when its shelf can be seen, or else the shelf at the top. Null at the very top,
 * where new shelves are to be seen and not scrolled past.
 */
export function anchorAt(
  placed: ShelfPlaces,
  { top, bottom }: Seen,
  openId: string | null = null,
): Anchor | null {
  const { places, packIds } = placed;
  const isBelowTop = (place: ShelfPlace): boolean => place.top + place.height > top;
  const toAnchor = (place: ShelfPlace, cell: Anchor["cell"]): Anchor => ({
    packId: place.shelf.packId,
    offset: top - place.top,
    cell,
    packIds,
  });
  if (openId !== null) {
    for (const place of places) {
      if (!isBelowTop(place) || place.top >= bottom) continue;
      const below = topOfCell(placed, place, openId);
      if (below !== null) return toAnchor(place, { assetId: openId, top: below });
    }
  }
  if (top <= 0) return null;
  const place = places.find(isBelowTop) ?? places.at(-1);
  return place === undefined ? null : toAnchor(place, null);
}

/** Where the view has to begin, or null when that shelf is not there. */
export function topOf(
  placed: ShelfPlaces,
  { packId, offset, cell }: Pick<Anchor, "packId" | "offset" | "cell">,
): number | null {
  const place = placed.places.find(({ shelf }) => shelf.packId === packId);
  if (place === undefined) return null;
  const below = cell && topOfCell(placed, place, cell.assetId);
  const moved = cell === null || below === null ? 0 : below - cell.top;
  return place.top + Math.min(offset + moved, place.height);
}

/** Where the next shelf is that followed the lost one and is still there, or else the end. */
export function topAfter({ places, height }: ShelfPlaces, { packId, packIds }: Anchor): number {
  const tops = new Map(places.map(({ shelf, top }) => [shelf.packId, top]));
  const next = packIds.slice(packIds.indexOf(packId) + 1).find((id) => tops.has(id));
  return next === undefined ? height : (tops.get(next) ?? 0);
}
