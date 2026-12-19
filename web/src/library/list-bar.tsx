import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";

import type { FacetsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { LeavingButton } from "../leaving-button.tsx";
import { isToldAbove } from "../page.tsx";
import { MAX_SIZE, MIN_SIZE } from "./shelf-places.ts";

const CLEAR = "Clear Search and Filters";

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
      {/* Always there, so that a screen reader says what changes in it. */}
      <p role="status">
        {isUncounted && "The number of matches could not be read."}
        {found.data !== undefined && !isUncounted && children(found.data)}
      </p>
      {isUncounted && (
        <LeavingButton onClick={() => void found.refetch()}>Count Again</LeavingButton>
      )}
      {onClear !== null && (
        <button type="button" className="plain" aria-label={CLEAR} title={CLEAR} onClick={onClear}>
          Clear
        </button>
      )}
      <input
        type="range"
        aria-label="Size"
        title="Size"
        min={MIN_SIZE}
        max={MAX_SIZE}
        value={size}
        onChange={({ target }) => onSize(target.valueAsNumber)}
      />
    </div>
  );
}

/** In place of the list. */
export function NothingMatches({ onClear }: { readonly onClear: () => void }) {
  return (
    <div className="nothing">
      <Glyph name="search" size={48} />
      <h2>Nothing Matches</h2>
      <button type="button" className="act" onClick={onClear}>
        {CLEAR}
      </button>
    </div>
  );
}
