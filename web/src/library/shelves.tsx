import {
  type KeyboardEvent,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import type { Address } from "../address.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { Link } from "../navigation.tsx";
import { formatCount, formatNumber } from "../words.ts";
import { AssetCell } from "./cells.tsx";
import { type Cell, type Direction, nextCell, SHOW_ALL_CELLS } from "./layout.ts";
import {
  type Anchor,
  anchorAt,
  CELL_GAP,
  gridFor,
  placeShelves,
  type ShelfPlace,
  type ShelfView,
  topAfter,
  topOf,
} from "./shelf-places.ts";
import { mainOf, scrolledInto, useView } from "./view.ts";

/** More shelves are read when fewer than this many pixels are left below the view. */
const AHEAD = 1500;

const ARROWS: Readonly<Record<string, Direction>> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

/** What a person can scroll with. */
const SCROLLING_INPUTS = ["wheel", "touchmove", "keydown", "pointerdown"] as const;

interface ActiveCell {
  readonly packId: string;
  readonly assetId: string;
}

export interface ShelvesProps {
  readonly shelves: readonly ShelfView[];
  /** How many packs match, also those that are not read yet. */
  readonly packs: number | null;
  readonly address: Address;
  readonly size: number;
  /** Where the view begins, or null for the top. Only its first value counts. */
  readonly start: Anchor | null;
  /** Told after each scroll, for who wants to come back. */
  readonly onMove: (anchor: Anchor | null) => void;
  readonly hasMore: boolean;
  /** Null while no more can be asked for. */
  readonly readMore: (() => void) | null;
}

/** One shelf for each pack. Only those near the view are in the page. */
export function Shelves(props: ShelvesProps) {
  const { shelves, packs, address, size, start, onMove, hasMore, readMore } = props;
  const list = useRef<HTMLUListElement>(null);
  const { view, look } = useView(list);
  const [active, setActive] = useState<ActiveCell | null>(null);
  /** The pack whose shelf has the focus, on a cell, its name or "Show All" (AC-U101). */
  const [focusedPack, setFocusedPack] = useState<string | null>(null);
  const anchor = useRef(start);
  /** Whether the shelves are not read far enough yet to show the place where a person was. */
  const isSeeking = useRef(start !== null);
  const width = view?.width ?? 0;
  const grid = useMemo(() => gridFor(width, size), [width, size]);
  const placed = useMemo(
    () => placeShelves(width === 0 ? [] : shelves, grid),
    [shelves, width, grid],
  );
  const { places, height } = placed;

  // Whatever changes around it, the shelf that a person looks at stays where it is (AC-U26). When
  // it is gone, the next one takes its place (AC-U102).
  useLayoutEffect(() => {
    const element = list.current;
    if (element === null || width === 0) return;
    const { current } = anchor;
    if (current === null) return;
    const found = topOf(placed, current);
    isSeeking.current &&=
      found === null && hasMore && placed.places.length < current.packIds.length;
    if (isSeeking.current) return;
    const top = found ?? topAfter(placed, current);
    if (found === null) anchor.current = anchorAt(placed, top);
    const move = top - scrolledInto(element);
    if (Math.abs(move) < 1) return;
    mainOf(element).scrollTop += move;
    // Below the last shelves that are read there may be too little to scroll that far (AC-U103).
    isSeeking.current = hasMore && Math.abs(top - scrolledInto(element)) >= 1;
    look();
  }, [placed, width, hasMore, look]);

  useLayoutEffect(() => {
    const element = list.current;
    if (element === null) return;
    const main = mainOf(element);
    const listening = new AbortController();
    const { signal } = listening;
    let hasActed = false;
    const act = (): void => {
      hasActed = true;
    };
    for (const type of SCROLLING_INPUTS)
      main.addEventListener(type, act, { passive: true, signal });
    const follow = (): void => {
      // The browser itself moves when a shorter list takes the place of the last one.
      if (isSeeking.current && !hasActed) return;
      anchor.current = anchorAt(placed, scrolledInto(element));
      isSeeking.current = false;
      onMove(anchor.current);
    };
    onMove(anchor.current);
    main.addEventListener("scroll", follow, { passive: true, signal });
    return () => listening.abort();
  }, [placed, onMove]);

  const isNearEnd = view !== null && view.bottom + AHEAD > height;
  useEffect(() => {
    if (readMore === null || width === 0) return;
    if (isNearEnd || isSeeking.current) readMore();
  }, [readMore, isNearEnd, width]);

  const moveFocus = (event: KeyboardEvent): void => {
    const direction = ARROWS[event.key];
    const id = (event.target as Element).closest<HTMLElement>("[data-asset]")?.dataset.asset;
    const hasModifier = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    if (direction === undefined || id === undefined || hasModifier) return;
    event.preventDefault();
    const next = findNext(places, id, direction);
    if (next === null) return;
    // It may be too far away to be in the page yet.
    flushSync(() => {
      setActive(next);
      setFocusedPack(next.packId);
    });
    const link = list.current?.querySelector<HTMLElement>(`[data-asset="${next.assetId}"]`);
    link?.focus({ preventScroll: true });
    link?.scrollIntoView({ block: "nearest" });
  };

  const isNear = ({ shelf, top, height: own }: ShelfPlace): boolean =>
    view !== null && ((top < view.bottom && top + own > view.top) || focusedPack === shelf.packId);
  return (
    <ul
      ref={list}
      className="shelves"
      aria-label="Packs"
      style={{ height }}
      onKeyDown={moveFocus}
      onFocus={({ target, currentTarget }) => {
        const assetId = target.dataset.asset;
        const index = target.closest<HTMLElement>("[data-shelf]")?.dataset.shelf;
        const packId = places[Number(index)]?.shelf.packId;
        if (!currentTarget.contains(target) || packId === undefined) return;
        setFocusedPack(packId);
        if (assetId !== undefined) setActive({ packId, assetId });
      }}
      onBlur={({ target, currentTarget, relatedTarget }) => {
        // Another window in front does not take the focus from what has it on this page.
        const isKept = document.activeElement === target;
        if (!isKept && !currentTarget.contains(relatedTarget)) setFocusedPack(null);
      }}
    >
      {places.map(
        (place, index) =>
          view !== null &&
          isNear(place) && (
            <Shelf
              key={place.shelf.packId}
              place={place}
              index={index}
              packs={packs}
              unit={grid.unit}
              columns={grid.columns}
              head={grid.head}
              // In steps and not beyond its ends, so a shelf that stays as it is is not drawn again.
              from={Math.max(0, view.top - place.top)}
              to={Math.min(place.height, view.bottom - place.top)}
              address={address}
              hasFocus={focusedPack === place.shelf.packId}
              active={active?.packId === place.shelf.packId ? active.assetId : null}
            />
          ),
      )}
    </ul>
  );
}

/** The cell that an arrow key leads to, also on the shelf above or below. */
function findNext(
  places: readonly ShelfPlace[],
  assetId: string,
  direction: Direction,
): ActiveCell | null {
  const isFrom = ({ card }: Cell): boolean => card.id === assetId;
  const index = places.findIndex(({ cells }) => cells.some(isFrom));
  const place = places[index];
  const from = place?.cells.find(isFrom);
  if (place === undefined || from === undefined) return null;
  let found = nextCell(place.cells, from, direction);
  if (found === null && (direction === "up" || direction === "down")) {
    const other = places[direction === "down" ? index + 1 : index - 1];
    // As if the cell were just outside of that shelf.
    const y = direction === "down" ? -from.h : (other?.rows ?? 0);
    found = other === undefined ? null : nextCell(other.cells, { ...from, y }, direction);
  }
  return found && { packId: found.card.packId, assetId: found.card.id };
}

interface ShelfProps {
  readonly place: ShelfPlace;
  readonly index: number;
  readonly packs: number | null;
  readonly unit: number;
  readonly columns: number;
  readonly head: number;
  /** The part of it that has to be drawn, in pixels from its top. */
  readonly from: number;
  readonly to: number;
  readonly address: Address;
  /** Whether anything on it has the focus. */
  readonly hasFocus: boolean;
  /** The asset that had the focus last, when it is on this shelf. */
  readonly active: string | null;
}

const Shelf = memo(function Shelf(props: ShelfProps) {
  const { place, index, packs, unit, columns, head, from, to, address, hasFocus, active } = props;
  const { shelf, rows, hasMore, top, height } = place;
  const { packId, name, vendor, total, licenseName, licenseState, hasLicenseCopy } = shelf;
  const pack: Address = { page: "pack", id: packId, filter: address.filter };
  // Tab has to lead to a cell of a shelf that has the focus, however far it is scrolled away.
  const kept = hasFocus ? (active ?? place.cells[0]?.card.id) : null;
  const cells = place.cells.filter(
    ({ card, y, h }) => (head + y * unit < to && head + (y + h) * unit > from) || card.id === kept,
  );
  const stop = cells.find(({ card }) => card.id === active) ?? cells[0];
  return (
    <li
      className="shelf"
      style={{ top, height }}
      data-shelf={index}
      // As long as the number is not known, -1 says so.
      aria-setsize={packs ?? -1}
      aria-posinset={index + 1}
    >
      <div className="head" style={{ height: head }}>
        <h2>
          <Link to={pack} dir="auto" title={name}>
            {name}
          </Link>
        </h2>
        {vendor !== null && (
          <span className="vendor" dir="auto" title={vendor}>
            {vendor}
          </span>
        )}
        <span className="total">{formatCount(total, "asset")}</span>
        <span className="license">
          {licenseName !== null && (
            <span className="license-name" dir="auto" title={licenseName}>
              {licenseName}
            </span>
          )}
          <LicenseStateLabel state={licenseState} hasCopy={hasLicenseCopy} />
        </span>
      </div>
      <ul className="cells" aria-label={`Assets of ${name}`}>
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
      {hasMore && (
        <Link
          to={pack}
          className="show-all"
          aria-label={`Show All ${formatNumber(total)} of ${name}`}
          style={{
            left: (columns - SHOW_ALL_CELLS) * unit,
            top: head + (rows - 1) * unit,
            width: SHOW_ALL_CELLS * unit - CELL_GAP,
            height: unit - CELL_GAP,
          }}
        >
          Show All {formatNumber(total)}
        </Link>
      )}
    </li>
  );
});
