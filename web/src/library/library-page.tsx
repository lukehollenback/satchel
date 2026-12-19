import "../styles/library.css";

import { useCallback, useEffect, useRef, useState } from "react";

import type { FacetsView, Settings, Shelves as ShelvesPart } from "../../../src/api/contract.ts";
import {
  type Address,
  clearFilter,
  filterParams,
  isNarrowed,
  type LibraryFilter,
} from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { LeavingButton } from "../leaving-button.tsx";
import { cameFromHistory, go, Link } from "../navigation.tsx";
import { Failed, Loaded, Page } from "../page.tsx";
import { isJudging } from "../policies/policy-result.tsx";
import { FollowedPolicy } from "../policies/use-policies.ts";
import { useRead, useReadParts } from "../queries.ts";
import { formatCount } from "../words.ts";
import { type Beside, classOfLibrary, useBeside } from "./beside.ts";
import { useCellSize } from "./cell-size.ts";
import { Filters } from "./filters.tsx";
import { FollowedTags } from "./followed-tags.tsx";
import { useLibraryKeys } from "./keys.ts";
import { countsOf, ListBar, NothingMatches } from "./list-bar.tsx";
import { type Anchor, assetsPerShelf } from "./shelf-places.ts";
import { Shelves } from "./shelves.tsx";
import { PanelProvider, useShownPanel } from "./shown-panel.ts";
import { SidePanels } from "./side-panels.tsx";
import { useStart } from "./start-place.ts";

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
  const beside = useBeside(address);
  const panel = useShownPanel(address);
  return (
    <PanelProvider value={panel}>
      <FollowedTags filter={address.filter} />
      <FollowedPolicy filter={address.filter} />
      <Page title="Library" className={classOfLibrary(beside)}>
        <Loaded query={all}>
          {(facets) =>
            facets.total === 0 ? (
              <EmptyLibrary />
            ) : (
              <FullLibrary address={address} all={facets} shelves={shelves} beside={beside} />
            )
          }
        </Loaded>
      </Page>
      <SidePanels panel={panel} />
    </PanelProvider>
  );
}

/** How to begin (AC-U28). */
function EmptyLibrary() {
  const settings = useRead<Settings>("/settings");
  return (
    <div className="nothing">
      <h1 className="unseen">Library</h1>
      <Glyph name="pack" size={48} />
      <h2>Add Your First Pack</h2>
      <p>Put an archive or a folder into the downloads folder, or upload it.</p>
      {settings.data !== undefined && (
        <p>
          <span className="chip">
            <Glyph name="archive" />
            Downloads Folder
          </span>{" "}
          <code>{settings.data.downloadsDir}</code>
        </p>
      )}
      <Link to={{ page: "inbox", filter: {} }} className="act">
        <Glyph name="upload" />
        Upload
      </Link>
    </div>
  );
}

interface FullLibraryProps {
  readonly address: Address;
  /** What the library has without any filter. */
  readonly all: FacetsView;
  readonly shelves: ReturnType<typeof useShelves>;
  readonly beside: Beside;
}

function FullLibrary({ address, all, shelves, beside }: FullLibraryProps) {
  const { filter } = address;
  const isFiltered = isNarrowed(filter);
  const found = useRead<FacetsView>("/facets", filterParams(filter), { keepsLast: true });
  const [size, setSize] = useCellSize();

  const change = (next: LibraryFilter): void => go({ ...address, filter: next });
  const clear = (): void => {
    change(clearFilter(filter));
    // The button is gone now, so the keyboard goes on at the start of the page.
    document.querySelector("main")?.focus();
  };
  const isNothing = found.data?.total === 0 && !found.isError;
  return (
    <>
      <h1 className="unseen">Library</h1>
      <Filters filter={filter} all={all} found={countsOf(found)} onChange={change} />
      <ListBar
        found={found}
        isJudging={isJudging(filter, shelves.query)}
        onClear={isFiltered && !isNothing ? clear : null}
        size={size}
        onSize={setSize}
      >
        {({ total, packs }) => (
          <>
            <strong>{formatCount(total, "Asset")}</strong> in {formatCount(packs, "Pack")}
          </>
        )}
      </ListBar>
      <div className="found">
        {isNothing ? (
          <NothingMatches onClear={clear} />
        ) : (
          <FoundShelves
            address={address}
            shelves={shelves}
            beside={beside}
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
  readonly beside: Beside;
  /** How many match, or null while that is not known. */
  readonly packs: number | null;
  readonly size: number;
}

function FoundShelves({ address, shelves, beside, packs, size }: FoundShelvesProps) {
  const { query, isSamePlace } = shelves;
  // Until the new list is there the last one is shown, and it stays at its own place.
  const list = query.data?.pages[0]?.list ?? "";
  const key = filterOf(list);
  const start = useStart(list, isSamePlace, (from) => lastPlaces.get(filterOf(from)) ?? null);
  const remember = useCallback((anchor: Anchor | null) => void lastPlaces.set(key, anchor), [key]);
  const lastFocus = useRef<string | null>(null);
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
            beside={beside}
            size={size}
            start={start}
            onMove={remember}
            lastFocus={lastFocus}
            hasMore={hasNextPage}
            readMore={canReadOn && !isError ? readNext : null}
          />
          {isFetchNextPageError && (
            <p role="alert">
              The next packs could not be read.{" "}
              <LeavingButton onClick={readNext}>Try Again</LeavingButton>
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
