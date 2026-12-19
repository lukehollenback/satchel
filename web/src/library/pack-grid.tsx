import {
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import type { Address } from "../address.ts";
import { type Beside, useSide } from "./beside.ts";
import { AssetCell } from "./cells.tsx";
import { useFocusBack } from "./focus-back.ts";
import { readArrow } from "./keys.ts";
import { cellsBetween, nextCell } from "./layout.ts";
import {
  anchorIn,
  type CellAnchor,
  type PackPart,
  packGrid,
  topAfterAnchor,
  topOfAnchor,
} from "./pack-cells.ts";
import { isLeft, useKeptPlace } from "./place.ts";
import { gridFor } from "./shelf-places.ts";
import { lineEnd, spanInView, useView } from "./view.ts";

/** More assets are read when fewer than this many pixels are left below the view. */
const AHEAD = 2000;

export interface PackGridProps {
  readonly name: string;
  readonly parts: readonly PackPart[];
  readonly address: Address;
  readonly beside: Beside;
  readonly size: number;
  /** Where the view begins, or null for the top. Only its first value counts. */
  readonly start: CellAnchor | null;
  /** Told after each scroll, for who wants to come back. */
  readonly onMove: (anchor: CellAnchor | null) => void;
  /** The asset that had the focus in the last list. */
  readonly lastFocus: RefObject<string | null>;
  readonly hasMore: boolean;
  /** Null while no more can be asked for. */
  readonly readMore: (() => void) | null;
}

interface ActiveCell {
  readonly assetId: string;
  readonly hasFocus: boolean;
}

/** All assets of a pack. Only those near the view are in the page. */
export function PackGrid(props: PackGridProps) {
  const { name, parts, address, beside, size, start } = props;
  const { onMove, lastFocus, hasMore, readMore } = props;
  const list = useRef<HTMLUListElement>(null);
  const { view, look } = useView(list);
  const [active, setActive] = useState<ActiveCell | null>(null);
  const focusedId = active?.hasFocus === true ? active.assetId : null;
  const width = view?.width ?? 0;
  const { panel, openedId, openId } = beside;
  const grid = useMemo(() => gridFor(width, size, panel), [width, size, panel]);
  const { unit } = grid;
  const placed = useMemo(
    () => ({ packed: packGrid(width === 0 ? [] : parts, grid, openedId), unit: grid.unit }),
    [parts, width, grid, openedId],
  );
  useSide(list, width === 0 ? null : grid.side);
  const { packed } = placed;
  const height = packed.rows * unit;
  const preferred = `${openId ?? ""} ${focusedId ?? ""}`;
  const latest = useRef(preferred);
  useLayoutEffect(() => {
    latest.current = preferred;
  });
  const placing = useMemo(
    () => ({
      anchorAt: (top: number) => {
        const seen = spanInView(list.current as HTMLElement);
        const bottom = top + seen.bottom - seen.top;
        const clear = top + Math.max(0, lineEnd(list.current as HTMLElement) - seen.top);
        return anchorIn(placed, { top, bottom, clear }, latest.current.split(" "));
      },
      topOf: (anchor: CellAnchor) => topOfAnchor(placed, anchor),
      topAfter: (anchor: CellAnchor) => topAfterAnchor(placed, anchor),
      hadMore: ({ cells }: CellAnchor) => placed.packed.cells.length < cells.length,
    }),
    [placed],
  );
  const isNearEnd = view !== null && view.bottom + AHEAD > height;
  const more = { hasMore, readMore, isNearEnd };
  const [notePlace, isSeeking] = useKeptPlace({
    list,
    placing,
    width,
    look,
    start,
    onMove,
    ...more,
    preferred,
  });
  const keptId = useFocusBack({
    list,
    openId: address.asset,
    notePlace,
    lastFocus,
    isSeeking,
    placed,
  });

  const moveFocus = (event: KeyboardEvent): void => {
    const arrow = readArrow(event);
    if (arrow === null) return;
    event.preventDefault();
    const from = packed.cells.find(({ card }) => card.id === arrow.assetId);
    const next = from && nextCell(packed.cells, from, arrow.direction);
    if (!next) return;
    // It may be too far away to be in the page yet.
    flushSync(() => setActive({ assetId: next.card.id, hasFocus: true }));
    const link = list.current?.querySelector<HTMLElement>(`[data-asset="${next.card.id}"]`);
    link?.focus({ preventScroll: true });
    link?.scrollIntoView({ block: "nearest" });
    notePlace();
  };
  const noteFocus = ({ target }: FocusEvent<HTMLElement>): void => {
    const assetId = target.dataset.asset;
    if (assetId !== undefined) setActive({ assetId, hasFocus: true });
  };

  const inView =
    view === null ? [] : cellsBetween(packed, Math.max(0, view.top) / unit, view.bottom / unit);
  const shown = new Set(inView.map(({ card }) => card.id));
  const isFurther = [focusedId, keptId].some((id) => id !== null && !shown.has(id));
  const cells = isFurther
    ? packed.cells.filter(({ card: { id } }) => shown.has(id) || id === focusedId || id === keptId)
    : inView;
  const stopId = active?.assetId ?? keptId;
  const stop = cells.find(({ card }) => card.id === stopId) ?? inView[0];
  return (
    <ul
      ref={list}
      className="cells"
      aria-label={`Assets of ${name}`}
      style={{ height }}
      onKeyDown={moveFocus}
      onFocus={noteFocus}
      onBlur={(event) => {
        if (isLeft(event)) setActive((last) => last && { ...last, hasFocus: false });
      }}
    >
      {cells.map((cell) => (
        <AssetCell
          key={cell.card.id}
          cell={cell}
          unit={unit}
          address={address}
          isTabStop={cell === stop}
        />
      ))}
    </ul>
  );
}
