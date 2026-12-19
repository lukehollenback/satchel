import type { UseQueryResult } from "@tanstack/react-query";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import type { FacetsView } from "../../../src/api/contract.ts";
import { isToldAbove } from "../api.ts";
import { Glyph } from "../glyph.tsx";
import { LeavingButton } from "../leaving-button.tsx";
import { Judging } from "../policies/policy-result.tsx";
import { MAX_SIZE, MIN_SIZE } from "./shelf-places.ts";
import { mainOf } from "./view.ts";

const CLEAR = "Clear Search and Filters";

export interface ListBarProps {
  /** How much matches. */
  readonly found: UseQueryResult<FacetsView>;
  /** Whether the results of the policy are still to come. It is said once here, for all cells. */
  readonly isJudging: boolean;
  /** What the list is narrowed to. */
  readonly chips: ReactNode;
  /** Says what matches for a person. */
  readonly children: (found: FacetsView) => ReactNode;
  /** Null when there is nothing to clear, or when that is offered in place of the list. */
  readonly onClear: (() => void) | null;
  readonly size: number;
  readonly onSize: (size: number) => void;
}

/** What matches, or null while that is not known, also when it could not be counted again. */
export const countsOf = ({ data, isError }: UseQueryResult<FacetsView>): FacetsView | null =>
  isError ? null : (data ?? null);

/** The line above the cells, which stays in view. */
export function ListBar(props: ListBarProps) {
  const { found, isJudging, chips, children, onClear, size, onSize } = props;
  const isUncounted = found.isError && !isToldAbove(found.error);
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const line = bar.current;
    if (line === null) return;
    const style = mainOf(line).style;
    // It has a second row in a small window, and is higher with large text. What is scrolled to is
    // below it.
    const sizes = new ResizeObserver(() => {
      style.setProperty("--line-height", `${line.offsetHeight}px`);
    });
    sizes.observe(line);
    return () => sizes.disconnect();
  }, []);
  return (
    <div ref={bar} className={isUncounted ? "bar uncounted" : "bar"}>
      {/* Always there, so that a screen reader says what changes in it. */}
      <p role="status">
        {isUncounted && "The number of matches could not be read."}
        {found.data !== undefined && !isUncounted && children(found.data)}{" "}
        {isJudging && <Judging />}
      </p>
      {isUncounted && (
        <LeavingButton onClick={() => void found.refetch()}>Count Again</LeavingButton>
      )}
      {chips}
      {onClear !== null && (
        <button
          type="button"
          className="plain clear"
          aria-label={CLEAR}
          title={CLEAR}
          onClick={onClear}
        >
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
