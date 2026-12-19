import {
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import type { Address } from "../address.ts";
import { AssetCell } from "./cells.tsx";
import { useFocusBack } from "./focus-back.ts";
import { readArrow } from "./keys.ts";
import { cellsBetween, nextCell } from "./layout.ts";
import { anchorIn, type PackPart, type PlacedCells, packParts, topOfAnchor } from "./pack-cells.ts";
import { gridFor } from "./shelf-places.ts";
import { mainOf, scrolledInto, useView } from "./view.ts";

/** More assets are read when fewer than this many pixels are left below the view. */
const AHEAD = 2000;

export interface PackGridProps {
  readonly name: string;
  readonly parts: readonly PackPart[];
  readonly address: Address;
  readonly size: number;
  /** Null when there are no more, and while they cannot be asked for. */
  readonly readMore: (() => void) | null;
}

interface ActiveCell {
  readonly assetId: string;
  readonly hasFocus: boolean;
}

/** All assets of a pack. Only those near the view are in the page. */
export function PackGrid({ name, parts, address, size, readMore }: PackGridProps) {
  const list = useRef<HTMLUListElement>(null);
  const { view, look } = useView(list);
  const [active, setActive] = useState<ActiveCell | null>(null);
  const keptId = useFocusBack(list, address.asset);
  const focusedId = active?.hasFocus === true ? active.assetId : null;
  const width = view?.width ?? 0;
  const { columns, unit } = useMemo(() => gridFor(width, size), [width, size]);
  const placed = useMemo(
    () => ({ packed: packParts(width === 0 ? [] : parts, columns), unit }),
    [parts, width, columns, unit],
  );
  const { packed } = placed;
  const height = packed.rows * unit;
  useSteadyView({ list, placed, width, look, preferred: [address.asset ?? null, focusedId] });

  const isNearEnd = view !== null && view.bottom + AHEAD > height;
  useEffect(() => {
    if (isNearEnd && width > 0) readMore?.();
  }, [readMore, isNearEnd, width]);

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
      onBlur={() => setActive((last) => last && { ...last, hasFocus: false })}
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

interface SteadyViewOptions {
  readonly list: RefObject<HTMLElement | null>;
  readonly placed: PlacedCells;
  /** 0 until it is known. */
  readonly width: number;
  readonly look: () => void;
  /** The ids of the assets that matter most, the first one before the others. */
  readonly preferred: readonly (string | null)[];
}

/**
 * When all cells get another place, the first of the preferred ones that can be seen stays where it
 * is, or else the one at the top (AC-U95).
 */
function useSteadyView({ list, placed, width, look, preferred }: SteadyViewOptions): void {
  /** What a person saw last, and with which cells. */
  const seen = useRef<{ readonly placed: PlacedCells; readonly top: number } | null>(null);
  /** What stayed at the last change, and where the view was put for it. */
  const held = useRef<{ readonly assetId: string; readonly top: number } | null>(null);
  const latest = useRef(preferred);
  useLayoutEffect(() => {
    latest.current = preferred;
  });

  useLayoutEffect(() => {
    const element = list.current;
    if (element === null || width === 0) return;
    const main = mainOf(element);
    const before = seen.current;
    // More cells below the others move nothing.
    if (before !== null && before.placed.unit !== placed.unit) {
      const view = { top: before.top, bottom: before.top + main.clientHeight };
      // Until a person scrolls it is the same one, or many small changes would add up to a large one.
      const last = held.current?.top === before.top ? held.current.assetId : null;
      const anchor = anchorIn(before.placed, view, [...latest.current, last]);
      const top = anchor && topOfAnchor(placed, anchor);
      if (top !== null) main.scrollTop += top - scrolledInto(element);
      held.current = anchor && { assetId: anchor.assetId, top: scrolledInto(element) };
      look();
    }
    const follow = (): void => {
      seen.current = { placed, top: scrolledInto(element) };
    };
    follow();
    // Also when what is above the cells opens or closes.
    const sizes = new ResizeObserver(follow);
    if (element.parentElement !== null) sizes.observe(element.parentElement);
    main.addEventListener("scroll", follow, { passive: true });
    return () => {
      sizes.disconnect();
      main.removeEventListener("scroll", follow);
    };
  }, [list, placed, width, look]);
}
