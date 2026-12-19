import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";

import type { FacetsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { LeavingButton } from "../leaving-button.tsx";
import { isToldAbove } from "../page.tsx";
import { InTopBar } from "../top-bar.tsx";
import { formatCount } from "../words.ts";
import { FILTERS_ID } from "./filters.tsx";
import { MAX_SIZE, MIN_SIZE } from "./shelf-places.ts";

export interface ListBarProps {
  /** How much matches. */
  readonly found: UseQueryResult<FacetsView>;
  /** Says that for a person. */
  readonly children: (found: FacetsView) => ReactNode;
  /** Null when there is nothing to clear, or when that is offered in place of the list. */
  readonly onClear: (() => void) | null;
  readonly size: number;
  readonly onSize: (size: number) => void;
}

/** The line above the cells, which stays in view. */
export function ListBar({ found, children, onClear, size, onSize }: ListBarProps) {
  const isUncounted = found.isError && !isToldAbove(found.error);
  return (
    <div className="bar">
      <InTopBar>
        <button
          type="button"
          className="round"
          aria-label="Filters"
          title="Filters"
          popoverTarget={FILTERS_ID}
        >
          <Glyph name="filter" size={24} />
        </button>
      </InTopBar>
      {/* Always there, so that a screen reader says what changes in it. */}
      <p role="status">
        {isUncounted && "The number of matches could not be read."}
        {found.data !== undefined && !isUncounted && children(found.data)}
      </p>
      {isUncounted && (
        <LeavingButton onClick={() => void found.refetch()}>Count Again</LeavingButton>
      )}
      {onClear !== null && (
        <button type="button" className="plain" onClick={onClear}>
          Clear Search and Filters
        </button>
      )}
      <label className="size">
        <span>Size</span>
        <input
          type="range"
          aria-label="Size"
          min={MIN_SIZE}
          max={MAX_SIZE}
          value={size}
          onChange={({ target }) => onSize(target.valueAsNumber)}
        />
      </label>
    </div>
  );
}

export interface NothingMatchesProps {
  /** How many assets there are without the search and the filters. */
  readonly total: number;
  readonly onClear: () => void;
}

export function NothingMatches({ total, onClear }: NothingMatchesProps) {
  return (
    <div className="nothing">
      <h2>Nothing Matches</h2>
      <p>
        Try a shorter word, or clear the search and the filters to see all{" "}
        {formatCount(total, "asset")}.
      </p>
      <button type="button" className="act" onClick={onClear}>
        Clear Search and Filters
      </button>
    </div>
  );
}
