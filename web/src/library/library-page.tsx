import "../styles/library.css";

import { useCallback, useEffect, useState } from "react";

import type { FacetsView, Settings, Shelves as ShelvesPart } from "../../../src/api/contract.ts";
import { type Address, filterParams, type LibraryFilter } from "../address.ts";
import { cameFromHistory, go } from "../navigation.tsx";
import { Failed, isToldAbove, Loaded, Page } from "../page.tsx";
import { useRead, useReadParts } from "../queries.ts";
import { formatCount } from "../words.ts";
import { useCellSize } from "./cell-size.ts";
import { FILTERS_ID, Filters } from "./filters.tsx";
import { useLibraryKeys } from "./keys.ts";
import { type Anchor, assetsPerShelf, MAX_SIZE, MIN_SIZE } from "./shelf-places.ts";
import { Shelves } from "./shelves.tsx";

const SHELVES_AT_ONCE = 30;

/** Where a person was in each list, for when they come back from a pack (AC-U26). */
const lastPlaces = new Map<string, Anchor | null>();

/** A window is wider than the screen when the browser is zoomed out. */
const readPerShelf = (): number => assetsPerShelf(Math.max(screen.width, innerWidth));

/** Enough for the widest window so far. It grows on another screen or with another zoom (AC-U103). */
function usePerShelf(): number {
  const [perShelf, setPerShelf] = useState(readPerShelf);
  useEffect(() => {
    const grow = (): void => setPerShelf((before) => Math.max(before, readPerShelf()));
    addEventListener("resize", grow);
    return () => removeEventListener("resize", grow);
  }, []);
  return perShelf;
}

/** The shelves that match, read part by part. */
function useShelves(filter: LibraryFilter) {
  const perShelf = usePerShelf();
  const params = filterParams(filter);
  const key = params.toString();
  params.set("limit", String(SHELVES_AT_ONCE));
  params.set("perShelf", String(perShelf));
  // A new search starts at the top, however a person came to it. Coming back does not, and neither
  // does the same list with more on each shelf.
  const [asked, setAsked] = useState({ key, perShelf, isSamePlace: true });
  if (asked.key !== key) setAsked({ key, perShelf, isSamePlace: cameFromHistory() });
  else if (asked.perShelf !== perShelf) setAsked({ key, perShelf, isSamePlace: true });
  const query = useReadParts<ShelvesPart>("/shelves", params);
  return { query, isSamePlace: asked.isSamePlace };
}

/** The filter of a list that was read, as `lastPlaces` has it. */
function filterOf(list: string): string {
  const params = new URLSearchParams(list);
  params.delete("limit");
  params.delete("perShelf");
  return params.toString();
}

export function LibraryPage({ address }: { readonly address: Address }) {
  const all = useRead<FacetsView>("/facets");
  // Asked for here and not where they are shown, so that they do not wait for the numbers.
  const shelves = useShelves(address.filter);
  useLibraryKeys(address);
  return (
    <Page title="Library" className="library">
      <Loaded query={all}>
        {(facets) =>
          facets.total === 0 ? (
            <EmptyLibrary />
          ) : (
            <FullLibrary address={address} all={facets} shelves={shelves} />
          )
        }
      </Loaded>
    </Page>
  );
}

/** How to begin (AC-U28). */
function EmptyLibrary() {
  const settings = useRead<Settings>("/settings");
  return (
    <div className="nothing">
      <h1>Library</h1>
      <h2>Add Your First Pack</h2>
      <p>
        Put a <code>.zip</code> file or a folder with assets into the downloads folder. Satchel
        imports it by itself, and then offers to show it here.
      </p>
      {settings.data !== undefined && (
        <p>
          The downloads folder is <code>{settings.data.downloadsDir}</code>
        </p>
      )}
    </div>
  );
}

interface FullLibraryProps {
  readonly address: Address;
  /** What the library has without any filter. */
  readonly all: FacetsView;
  readonly shelves: ReturnType<typeof useShelves>;
}

function FullLibrary({ address, all, shelves }: FullLibraryProps) {
  const { filter } = address;
  const params = filterParams(filter);
  const isFiltered = params.size > 0;
  const found = useRead<FacetsView>("/facets", params, { keepsLast: true });
  const [size, setSize] = useCellSize();

  const change = (next: LibraryFilter): void => go({ page: "library", filter: next });
  const clear = (): void => {
    change({});
    // The button is gone now, so the keyboard goes on at the start of the page.
    document.querySelector("main")?.focus();
  };
  const isNothing = found.data?.total === 0 && !found.isError;
  const isUncounted = found.isError && !isToldAbove(found.error);
  return (
    <>
      <h1 className="unseen">Library</h1>
      <Filters filter={filter} all={all} found={found.data ?? null} onChange={change} />
      <div className="bar">
        <button type="button" className="plain open-filters" popoverTarget={FILTERS_ID}>
          Filters
        </button>
        {/* Always there, so that a screen reader says what changes in it. */}
        <p role="status">
          {isUncounted && "The number of matches could not be read."}
          {found.data !== undefined && !isUncounted && (
            <>
              <strong>{formatCount(found.data.total, "asset")}</strong> in{" "}
              {formatCount(found.data.packs, "pack")}
            </>
          )}
        </p>
        {isUncounted && (
          <button type="button" className="plain" onClick={() => void found.refetch()}>
            Count Again
          </button>
        )}
        {isFiltered && !isNothing && (
          <button type="button" className="plain" onClick={clear}>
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
            onChange={({ target }) => setSize(target.valueAsNumber)}
          />
        </label>
      </div>
      <div className="found">
        {isNothing ? (
          <div className="nothing">
            <h2>Nothing Matches</h2>
            <p>
              Try a shorter word, or clear the search and the filters to see all{" "}
              {formatCount(all.total, "asset")}.
            </p>
            <button type="button" className="act" onClick={clear}>
              Clear Search and Filters
            </button>
          </div>
        ) : (
          <FoundShelves
            address={address}
            shelves={shelves}
            packs={found.isError ? null : (found.data?.packs ?? null)}
            size={size}
          />
        )}
      </div>
    </>
  );
}

interface FoundShelvesProps {
  readonly address: Address;
  readonly shelves: ReturnType<typeof useShelves>;
  /** How many match, or null while that is not known. */
  readonly packs: number | null;
  readonly size: number;
}

function FoundShelves({ address, shelves, packs, size }: FoundShelvesProps) {
  const { query, isSamePlace } = shelves;
  // Until the new list is there the last one is shown, and it stays at its own place.
  const list = query.data?.pages[0]?.list ?? "";
  const key = filterOf(list);
  const remember = useCallback((anchor: Anchor | null) => void lastPlaces.set(key, anchor), [key]);
  const { fetchNextPage, hasNextPage, isFetching, isError, isFetchNextPageError } = query;
  const readNext = useCallback(() => void fetchNextPage(), [fetchNextPage]);
  const canReadOn = hasNextPage && !isFetching;
  return (
    <Loaded query={query}>
      {({ pages }) => (
        <>
          {isError && !isFetchNextPageError && <Failed query={query} />}
          <Shelves
            key={list}
            shelves={flatten(pages)}
            packs={packs}
            address={address}
            size={size}
            start={isSamePlace ? (lastPlaces.get(key) ?? null) : null}
            onMove={remember}
            hasMore={hasNextPage}
            readMore={canReadOn && !isError ? readNext : null}
          />
          {isFetchNextPageError && (
            <p role="alert">
              The next packs could not be read.{" "}
              <button type="button" className="plain" onClick={readNext}>
                Try Again
              </button>
            </p>
          )}
        </>
      )}
    </Loaded>
  );
}

type Part = { readonly items: ShelvesPart["items"] };
const flattened = new WeakMap<readonly Part[], ShelvesPart["items"]>();

/** The same list for the same parts, so that nothing is placed anew without a reason. */
function flatten(parts: readonly Part[]): ShelvesPart["items"] {
  const items = flattened.get(parts) ?? parts.flatMap((part) => part.items);
  flattened.set(parts, items);
  return items;
}
