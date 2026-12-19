import {
  type KeyboardEvent,
  memo,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import { Judging } from "../policies/policy-result.tsx";
import { formatCount, formatNumber, POLICY_RESULT_LABELS } from "../words.ts";
import { type Beside, useSide } from "./beside.ts";
import { AssetCell } from "./cells.tsx";
import { useFocusBack } from "./focus-back.ts";
import { readArrow } from "./keys.ts";
import { type Cell, type Direction, nextCell, SHOW_ALL_CELLS } from "./layout.ts";
import { isLeft, useKeptPlace } from "./place.ts";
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
import { spanInView, useView } from "./view.ts";

/** More shelves are read when fewer than this many pixels are left below the view. */
const AHEAD = 1500;

interface ActiveCell {
  readonly packId: string;
  readonly assetId: string;
}

export interface ShelvesProps {
  readonly shelves: readonly ShelfView[];
  /** How many packs match, also those that are not read yet. */
  readonly packs: number | null;
  readonly address: Address;
  /** Whether what the policy makes of them is still being read. */
  readonly isJudging: boolean;
  readonly beside: Beside;
  readonly size: number;
  /** Where the view begins, or null for the top. Only its first value counts. */
  readonly start: Anchor | null;
  /** Told after each scroll, for who wants to come back. */
  readonly onMove: (anchor: Anchor | null) => void;
  /** The asset that had the focus in the last list. */
  readonly lastFocus: RefObject<string | null>;
  readonly hasMore: boolean;
  /** Null while no more can be asked for. */
  readonly readMore: (() => void) | null;
}

/** One shelf for each pack. Only those near the view are in the page. */
export function Shelves(props: ShelvesProps) {
  const { shelves, packs, address, isJudging, beside, size, start } = props;
  const { onMove, lastFocus, hasMore, readMore } = props;
  const list = useRef<HTMLUListElement>(null);
  const { view, look } = useView(list);
  const [active, setActive] = useState<ActiveCell | null>(null);
  /** The pack whose shelf has the focus, on a cell, its name or "Show All" (AC-U101). */
  const [focusedPack, setFocusedPack] = useState<string | null>(null);
  const width = view?.width ?? 0;
  const { panel, openedId, openId } = beside;
  const grid = useMemo(() => gridFor(width, size, panel), [width, size, panel]);
  const placed = useMemo(
    () => placeShelves(width === 0 ? [] : shelves, grid, openedId),
    [shelves, width, grid, openedId],
  );
  useSide(list, width === 0 ? null : grid.side);
  const { places, height } = placed;
  const latest = useRef(openId);
  useLayoutEffect(() => {
    latest.current = openId;
  });
  const placing = useMemo(
    () => ({
      anchorAt: (top: number) => {
        const seen = spanInView(list.current as HTMLElement);
        const bottom = top + seen.bottom - seen.top;
        return anchorAt(placed, { top, bottom }, latest.current);
      },
      topOf: (anchor: Anchor) => topOf(placed, anchor),
      topAfter: (anchor: Anchor) => topAfter(placed, anchor),
      hadMore: ({ packIds }: Anchor) => placed.places.length < packIds.length,
    }),
    [placed],
  );
  const isNearEnd = view !== null && view.bottom + AHEAD > height;
  const more = { hasMore, readMore, isNearEnd };
  const preferred = openId ?? "";
  const notePlace = useKeptPlace({ list, placing, width, look, start, onMove, ...more, preferred });
  const keptId = useFocusBack({
    list,
    openId: address.asset,
    notePlace,
    lastFocus,
    hasPlace: start !== null,
    placed,
  });

  /** The shelf of the asset that is open or was open last, for when the focus goes back to it. */
  const keptShelf = useMemo(
    () => places.find(({ cells }) => keptId && cells.some(({ card }) => card.id === keptId)),
    [places, keptId],
  );

  const moveFocus = (event: KeyboardEvent): void => {
    const arrow = readArrow(event);
    if (arrow === null) return;
    event.preventDefault();
    const next = findNext(places, arrow.assetId, arrow.direction);
    if (next === null) return;
    // It may be too far away to be in the page yet.
    flushSync(() => {
      setActive(next);
      setFocusedPack(next.packId);
    });
    const link = list.current?.querySelector<HTMLElement>(`[data-asset="${next.assetId}"]`);
    link?.focus({ preventScroll: true });
    link?.scrollIntoView({ block: "nearest" });
    notePlace();
  };

  /** Near the view, or with something on it that has the focus or may get it back. */
  const isWanted = (place: ShelfPlace): boolean =>
    view !== null &&
    ((place.top < view.bottom && place.top + place.height > view.top) ||
      place.shelf.packId === focusedPack ||
      place === keptShelf);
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
      onBlur={(event) => {
        if (isLeft(event)) setFocusedPack(null);
      }}
    >
      {places.map(
        (place, index) =>
          view !== null &&
          isWanted(place) && (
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
              isJudging={isJudging}
              hasFocus={focusedPack === place.shelf.packId}
              active={active?.packId === place.shelf.packId ? active.assetId : null}
              keptId={place === keptShelf ? keptId : null}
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
  readonly isJudging: boolean;
  /** Whether anything on it has the focus. */
  readonly hasFocus: boolean;
  /** The asset that had the focus last, when it is on this shelf. */
  readonly active: string | null;
  /** The asset that is open or was open last, when it is on this shelf. */
  readonly keptId: string | null;
}

const Shelf = memo(function Shelf(props: ShelfProps) {
  const { place, index, packs, unit, columns, head, from, to, address } = props;
  const { isJudging, hasFocus, active, keptId } = props;
  const { shelf, rows, hasMore, top, height } = place;
  const { packId, name, vendor, collection, total, allowed, notices } = shelf;
  const pack: Address = { page: "pack", id: packId, filter: address.filter };
  // Tab has to lead to a cell of a shelf that has the focus, however far it is scrolled away.
  const focused = hasFocus ? (active ?? place.cells[0]?.card.id) : null;
  const cells = place.cells.filter(
    ({ card, y, h }) =>
      (head + y * unit < to && head + (y + h) * unit > from) ||
      card.id === focused ||
      card.id === keptId,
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
        <h2 className="cut">
          <Link to={pack} className="name" dir="auto" title={name}>
            {name}
          </Link>
        </h2>
        <span className="from">
          {vendor !== null && <Subject glyph="vendor" name={vendor} />}
          {collection !== null && <Subject glyph="collection" name={collection.name} />}
        </span>
        <span className="chip total" title={formatCount(total, "Asset")}>
          <Glyph name="asset" />
          {formatNumber(total)}
          <span className="unseen"> {total === 1 ? "Asset" : "Assets"}</span>
        </span>
        {allowed !== null && (
          <span className="chip allowed">
            <Glyph name="allowed" />
            {formatNumber(allowed)} {POLICY_RESULT_LABELS.allowed}
          </span>
        )}
        {isJudging && <Judging className="allowed" />}
        {notices > 0 && (
          <span className="state warn open-notices" title={formatCount(notices, "Notice")}>
            <Glyph name="action" />
            {formatNumber(notices)}
            <span className="unseen"> {notices === 1 ? "Notice" : "Notices"}</span>
          </span>
        )}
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

interface SubjectProps {
  readonly glyph: "vendor" | "collection";
  readonly name: string;
}

/** Who a pack is from, or what it belongs to. */
function Subject({ glyph, name }: SubjectProps) {
  return (
    <span className="chip" title={name}>
      <Glyph name={glyph} />
      <bdi className="cut">{name}</bdi>
    </span>
  );
}
