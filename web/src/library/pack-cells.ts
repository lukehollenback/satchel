import type { AssetCardView } from "../../../src/api/contract.ts";
import { type Cell, cellsBetween, type Packed, packCells } from "./layout.ts";

// Where the assets of one pack are, however many there are, and what stays in view when all of them
// get another place (AC-U95).

export interface PackPart {
  readonly items: readonly AssetCardView[];
}

interface PlacedPart {
  readonly columns: number;
  /** What was placed before this part. Null for the first one. */
  readonly before: PackPart | null;
  /** All cells up to the end of this part. */
  readonly packed: Packed;
}

const placed = new WeakMap<PackPart, PlacedPart>();

/** How many of the parts are placed already, one after the other and for as many columns. */
function countPlaced(parts: readonly PackPart[], columns: number): number {
  for (let count = parts.length; count > 0; count -= 1) {
    const part = parts[count - 1];
    const known = part && placed.get(part);
    if (known?.columns === columns && known.before === (parts[count - 2] ?? null)) return count;
  }
  return 0;
}

/** Places the parts of a list. One more part does not begin again (AC-U24). */
export function packParts(parts: readonly PackPart[], columns: number): Packed {
  const count = countPlaced(parts, columns);
  const last = parts.at(-1);
  const from = parts[count - 1];
  const before = (from && placed.get(from)?.packed) ?? null;
  if (last === undefined || count === parts.length) return before ?? packCells(null, [], columns);
  // All at once, because each call copies what is there.
  const cards = parts.slice(count).flatMap(({ items }) => items);
  const packed = packCells(before, cards, columns);
  placed.set(last, { columns, before: parts.at(-2) ?? null, packed });
  return packed;
}

/** The cells and how large they are. */
export interface PlacedCells {
  readonly packed: Packed;
  /** The side of one cell with its gap, in pixels. */
  readonly unit: number;
}

/** An asset and where it is in the view. */
export interface CellAnchor {
  readonly assetId: string;
  /** From the top of the view to the top of the cell, in pixels. Negative when that is above it. */
  readonly offset: number;
  /** All cells at that time, in the order of the list, for when its own is gone. */
  readonly cells: readonly Cell[];
}

const isSeen = ({ y, h }: Cell, unit: number, top: number, bottom: number): boolean =>
  (y + h) * unit > top && y * unit < bottom;

/**
 * What has to stay where it is. The first of the preferred assets that can be seen, or else the one
 * at the top. Null at the very top, where the head of the page is to stay in view.
 */
export function anchorIn(
  { packed, unit }: PlacedCells,
  { top, bottom }: { readonly top: number; readonly bottom: number },
  preferred: readonly (string | null | undefined)[],
): CellAnchor | null {
  const toAnchor = ({ card, y }: Cell): CellAnchor => ({
    assetId: card.id,
    offset: y * unit - top,
    cells: packed.cells,
  });
  for (const id of preferred) {
    const cell = id ? packed.cells.find(({ card }) => card.id === id) : undefined;
    if (cell && isSeen(cell, unit, top, bottom)) return toAnchor(cell);
  }
  if (top <= 0) return null;
  const inView = cellsBetween(packed, top / unit, bottom / unit);
  // One that begins in the view rather than one whose end is all that can be seen.
  const first = inView.find(({ y }) => y * unit >= top) ?? inView[0];
  return first === undefined ? null : toAnchor(first);
}

/** Where the view has to begin for that, or null when the asset is not there. */
export function topOfAnchor(
  { packed, unit }: PlacedCells,
  { assetId, offset }: Pick<CellAnchor, "assetId" | "offset">,
): number | null {
  const cell = packed.cells.find(({ card }) => card.id === assetId);
  if (cell === undefined) return null;
  // A cell that got smaller is not left above the view.
  return cell.y * unit - Math.max(offset, unit / 2 - cell.h * unit);
}

/** Where the next asset is that followed the lost one and is still there, or else the end. */
export function topAfterAnchor(
  { packed, unit }: PlacedCells,
  { assetId, offset, cells }: CellAnchor,
): number {
  const ids = new Set(packed.cells.map(({ card }) => card.id));
  const lost = cells.findIndex(({ card }) => card.id === assetId);
  const next = cells.slice(lost + 1).find(({ card }) => ids.has(card.id));
  const top = next && topOfAnchor({ packed, unit }, { assetId: next.card.id, offset });
  return top ?? packed.rows * unit;
}
