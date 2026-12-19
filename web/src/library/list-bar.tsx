import type { ReactNode } from "react";

import { formatCount } from "../words.ts";
import { FILTERS_ID } from "./filters.tsx";
import { MAX_SIZE, MIN_SIZE } from "./shelf-places.ts";

export interface ListBarProps {
  /** How much was found, for a person. Nothing until it is known. */
  readonly children: ReactNode;
  /** Null when there is nothing to clear, or when that is offered in place of the list. */
  readonly onClear: (() => void) | null;
  readonly size: number;
  readonly onSize: (size: number) => void;
}

/** The line above the cells, which stays in view. */
export function ListBar({ children, onClear, size, onSize }: ListBarProps) {
  return (
    <div className="bar">
      <button type="button" className="plain open-filters" popoverTarget={FILTERS_ID}>
        Filters
      </button>
      {/* Always there, so that a screen reader says what changes in it. */}
      <p role="status">{children}</p>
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
