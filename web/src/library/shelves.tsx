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

interface ActiveCell {
  readonly packId: string;
  readonly assetId: string;
  readonly hasFocus: boolean;
}

export interface ShelvesProps {
  readonly shelves: readonly ShelfView[];
  /** How many packs match, also those that are not read yet. */
  readonly packs: number;
  readonly address: Address;
  readonly size: number;
  /** Where the view begins, or null for the top. */
  readonly start: Anchor | null;
  /** Told after each scroll, for who wants to come back. */
  readonly onMove: (anchor: Anchor | null) => void;
  /** Null when there are no more, and while they cannot be asked for. */
  readonly readMore: (() => void) | null;
}

/** One shelf for each pack. Only those near the view are in the page. */
export function Shelves(props: ShelvesProps) {
  const { shelves, packs, address, size, start, onMove, readMore } = props;
  const list = useRef<HTMLUListElement>(null);
  const { view, look } = useView(list);
  const [active, setActive] = useState<ActiveCell | null>(null);
  const anchor = useRef(start);
  const width = view?.width ?? 0;
  const grid = useMemo(() => gridFor(width, size), [width, size]);
  const placed = useMemo(
    () => placeShelves(width === 0 ? [] : shelves, grid),
    [shelves, width, grid],
  );
  const { places, height } = placed;

  // Another search is another list, which begins at its top.
  useLayoutEffect(() => {
    if (list.current === null || anchor.current !== null) return;
    mainOf(list.current).scrollTop = 0;
    look();
  }, [look]);

  // Whatever changes around it, the shelf that a person looks at stays where it is (AC-U26).
  useLayoutEffect(() => {
    const element = list.current;
    if (element === null || width === 0) return;
    const main = mainOf(element);
    const top = anchor.current === null ? null : topOf(placed, anchor.current);
    const move = top === null ? 0 : top - scrolledInto(element);
    if (Math.abs(move) < 1) return;
    main.scrollTop += move;
    look();
  }, [placed, width, look]);

  useLayoutEffect(() => {
    const element = list.current;
    if (element === null) return;
    const main = mainOf(element);
    const follow = (): void => {
      anchor.current = anchorAt(placed, scrolledInto(element));
      onMove(anchor.current);
    };
    main.addEventListener("scroll", follow, { passive: true });
    return () => main.removeEventListener("scroll", follow);
  }, [placed, onMove]);

  const isNearEnd = view !== null && view.bottom + AHEAD > height;
  useEffect(() => {
    if (readMore === null || width === 0) return;
    // The shelf to go back to may be further down than what is read.
    const isSeeking = anchor.current !== null && topOf(placed, anchor.current) === null;
    if (isNearEnd || isSeeking) readMore();
  }, [readMore, isNearEnd, placed, width]);

  const moveFocus = (event: KeyboardEvent): void => {
    const direction = ARROWS[event.key];
    const id = (event.target as Element).closest<HTMLElement>("[data-asset]")?.dataset.asset;
    const hasModifier = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    if (direction === undefined || id === undefined || hasModifier) return;
    event.preventDefault();
    const next = findNext(places, id, direction);
    if (next === null) return;
    // It may be too far away to be in the page yet.
    flushSync(() => setActive(next));
    const link = list.current?.querySelector<HTMLElement>(`[data-asset="${next.assetId}"]`);
    link?.focus({ preventScroll: true });
    link?.scrollIntoView({ block: "nearest" });
  };

  const isNear = ({ shelf, top, height: own }: ShelfPlace): boolean =>
    view !== null &&
    ((top < view.bottom && top + own > view.top) ||
      (active?.hasFocus === true && active.packId === shelf.packId));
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
        if (!currentTarget.contains(target) || !assetId || !packId) return;
        setActive({ packId, assetId, hasFocus: true });
      }}
      onBlur={() => setActive((last) => last && { ...last, hasFocus: false })}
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
              active={active?.packId === place.shelf.packId ? active : null}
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
  return found && { packId: found.card.packId, assetId: found.card.id, hasFocus: true };
}

interface ShelfProps {
  readonly place: ShelfPlace;
  readonly index: number;
  readonly packs: number;
  readonly unit: number;
  readonly columns: number;
  readonly head: number;
  /** The part of it that has to be drawn, in pixels from its top. */
  readonly from: number;
  readonly to: number;
  readonly address: Address;
  /** The cell that had the focus last, when it is on this shelf. */
  readonly active: ActiveCell | null;
}

const Shelf = memo(function Shelf(props: ShelfProps) {
  const { place, index, packs, unit, columns, head, from, to, address, active } = props;
  const { shelf, rows, hasMore, top, height } = place;
  const { packId, name, vendor, total, licenseName, licenseState, hasLicenseCopy } = shelf;
  const pack: Address = { page: "pack", id: packId, filter: address.filter };
  const cells = place.cells.filter(
    ({ card, y, h }) =>
      (head + y * unit < to && head + (y + h) * unit > from) ||
      (active?.hasFocus === true && card.id === active.assetId),
  );
  const stop = cells.find(({ card }) => card.id === active?.assetId) ?? cells[0];
  return (
    <li
      className="shelf"
      style={{ top, height }}
      data-shelf={index}
      aria-setsize={packs}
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
