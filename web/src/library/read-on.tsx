import { type ReactNode, useCallback } from "react";

import { LeavingButton } from "../leaving-button.tsx";
import { Failed } from "../page.tsx";
import type { List } from "./use-list.ts";

interface More {
  readonly hasMore: boolean;
  /** Null while no more can be asked for. */
  readonly readMore: (() => void) | null;
}

export interface ReadOnProps {
  readonly query: List["query"];
  /** What could not be read, in the words of the page. */
  readonly what: "packs" | "assets";
  readonly children: (more: More) => ReactNode;
}

/** A list that was read, with what reads on, and says it when that failed. */
export function ReadOn({ query, what, children }: ReadOnProps) {
  const { fetchNextPage, hasNextPage, isFetching, isError, isFetchNextPageError } = query;
  const readNext = useCallback(() => void fetchNextPage(), [fetchNextPage]);
  const canReadOn = hasNextPage && !isFetching && !isError;
  return (
    <>
      {isError && !isFetchNextPageError && <Failed query={query} />}
      {children({ hasMore: hasNextPage, readMore: canReadOn ? readNext : null })}
      {isFetchNextPageError && (
        <p role="alert">
          The next {what} could not be read.{" "}
          <LeavingButton onClick={readNext}>Try Again</LeavingButton>
        </p>
      )}
    </>
  );
}
