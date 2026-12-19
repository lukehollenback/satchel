import "../styles/library.css";
import "../styles/pack.css";

import { type ReactNode, useCallback, useRef, useState } from "react";

import type { FacetsView, PackAssets, PackDetailsView } from "../../../src/api/contract.ts";
import {
  type Address,
  clearFilter,
  filterParams,
  isNarrowed,
  type LibraryFilter,
  policyParams,
} from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { LeavingButton } from "../leaving-button.tsx";
import { cameFromHistory, go, Link } from "../navigation.tsx";
import { Failed, Loaded, Page } from "../page.tsx";
import { isJudging, type Judged, judgedOf } from "../policies/policy-result.tsx";
import { FollowedPolicy } from "../policies/use-policies.ts";
import { useRead, useReadParts } from "../queries.ts";
import { formatCount, STATUS_LABELS } from "../words.ts";
import { type Beside, classOfLibrary, useBeside } from "./beside.ts";
import { useCellSize } from "./cell-size.ts";
import { Filters } from "./filters.tsx";
import { FollowedTags } from "./group-head.tsx";
import { useLibraryKeys } from "./keys.ts";
import { countsOf, ListBar, NothingMatches } from "./list-bar.tsx";
import type { CellAnchor } from "./pack-cells.ts";
import { PackGrid } from "./pack-grid.tsx";
import { PackHead } from "./pack-head.tsx";
import { type ShownPanel, useShownPanel } from "./shown-panel.ts";
import { SidePanels } from "./side-panels.tsx";
import { useStart } from "./start-place.ts";

const ASSETS_AT_ONCE = 200;

export interface PackPageProps {
  readonly id: string;
  readonly address: Address;
}

/** Where a person was in each list, for when they come back (AC-U26). */
const lastPlaces = new Map<string, CellAnchor | null>();
const keyOfPlace = (packId: string, list: string): string => `${packId} ${list}`;

/**
 * What narrows the assets of one pack. All of them are in its collection, which is only in the
 * address for the way back to the library, and the pack can have another one by now.
 */
function filterOfAssets({ filter: { collectionId: _, ...filter } }: Address): LibraryFilter {
  return filter;
}

function useAssets(id: string, filter: LibraryFilter) {
  const params = filterParams(filter);
  params.set("limit", String(ASSETS_AT_ONCE));
  const list = params.toString();
  // A link and a new search start at the top. Only back and forward lead to where one was.
  const [asked, setAsked] = useState(() => ({ list, isSamePlace: cameFromHistory() }));
  if (asked.list !== list) setAsked({ list, isSamePlace: cameFromHistory() });
  const query = useReadParts<PackAssets>(`/packs/${id}/assets`, params);
  return { query, isSamePlace: asked.isSamePlace };
}

/** One pack with all of its assets (spec §11, AC-U95). */
export function PackPage({ id, address }: PackPageProps) {
  const pack = useRead<PackDetailsView>(`/packs/${id}`, policyParams(address.filter), {
    keepsLast: true,
  });
  const all = useRead<FacetsView>("/facets", new URLSearchParams({ packId: id }));
  // Asked for here and not where they are shown, so that they do not wait for the pack.
  const assets = useAssets(id, filterOfAssets(address));
  useLibraryKeys(address);
  const beside = useBeside(address);
  const panel = useShownPanel(address);
  const policy = judgedOf(address.filter, pack);
  const back = (
    <Link to={{ page: "library", filter: address.filter }} className="back">
      ← Library
    </Link>
  );
  return (
    <>
      <FollowedTags filter={address.filter} />
      <FollowedPolicy filter={address.filter} />
      <Page
        title={pack.data?.name ?? "Pack"}
        className={pack.data ? classOfLibrary(beside) : "page"}
      >
        {pack.data === undefined && back}
        <Loaded query={pack}>
          {(details) => (
            <Loaded query={all}>
              {(facets) => (
                <OpenPack
                  pack={details}
                  policy={policy}
                  problem={<Failed query={pack} />}
                  back={back}
                  address={address}
                  panel={panel}
                  all={facets}
                  assets={assets}
                  beside={beside}
                />
              )}
            </Loaded>
          )}
        </Loaded>
      </Page>
      <SidePanels
        panel={panel}
        pack={pack.data === undefined ? null : { pack: pack.data, policy }}
      />
    </>
  );
}

interface OpenPackProps {
  readonly pack: PackDetailsView;
  readonly policy: Judged;
  /** Why the pack could not be read again. */
  readonly problem: ReactNode;
  readonly back: ReactNode;
  readonly address: Address;
  readonly panel: ShownPanel;
  /** What the pack has without any filter. */
  readonly all: FacetsView;
  readonly assets: ReturnType<typeof useAssets>;
  readonly beside: Beside;
}

function OpenPack(props: OpenPackProps) {
  const { pack, policy, problem, back, address, panel, all, assets, beside } = props;
  const filter = filterOfAssets(address);
  const { collectionId } = address.filter;
  const isFiltered = isNarrowed(filter);
  const params = filterParams(filter);
  params.set("packId", pack.id);
  const found = useRead<FacetsView>("/facets", params, { keepsLast: true });
  const [size, setSize] = useCellSize();
  const change = (next: LibraryFilter): void =>
    go({
      ...address,
      filter: { ...next, ...(collectionId === undefined ? {} : { collectionId }) },
    });
  const clear = (): void => {
    change(clearFilter(filter));
    // The button is gone now, so the keyboard goes on at the start of the page.
    document.querySelector("main")?.focus();
  };
  const isNothing = found.data?.total === 0 && !found.isError;
  return (
    <>
      {/* All of them are in one collection, so there is none to choose. */}
      <Filters
        filter={filter}
        all={{ ...all, collections: [] }}
        found={countsOf(found)}
        onChange={change}
      />
      <PackHead pack={pack} policy={policy} panel={panel} problem={problem} back={back} />
      <ListBar
        found={found}
        isJudging={isJudging(filter, assets.query)}
        onClear={isFiltered && !isNothing ? clear : null}
        size={size}
        onSize={setSize}
      >
        {({ total }) => <strong>{formatCount(total, "Asset")}</strong>}
      </ListBar>
      <div className="found">
        {all.total === 0 ? (
          <div className="nothing">
            <Glyph name="asset" size={48} />
            <h2>{pack.status === "ignored" ? STATUS_LABELS.ignored : "No Assets"}</h2>
          </div>
        ) : isNothing ? (
          <NothingMatches onClear={clear} />
        ) : (
          <FoundAssets pack={pack} address={address} assets={assets} beside={beside} size={size} />
        )}
      </div>
    </>
  );
}

interface FoundAssetsProps {
  readonly pack: PackDetailsView;
  readonly address: Address;
  readonly assets: ReturnType<typeof useAssets>;
  readonly beside: Beside;
  readonly size: number;
}

function FoundAssets({ pack: { id, name }, address, assets, beside, size }: FoundAssetsProps) {
  const { query, isSamePlace } = assets;
  // Until the new list is there the last one is shown, and it stays at its own place.
  const list = query.data?.pages[0]?.list ?? "";
  const key = keyOfPlace(id, list);
  const start = useStart(list, isSamePlace, (from) => lastPlaces.get(keyOfPlace(id, from)) ?? null);
  const remember = useCallback(
    (anchor: CellAnchor | null) => void lastPlaces.set(key, anchor),
    [key],
  );
  const lastFocus = useRef<string | null>(null);
  const { fetchNextPage, hasNextPage, isFetching, isError, isFetchNextPageError } = query;
  const readNext = useCallback(() => void fetchNextPage(), [fetchNextPage]);
  const canReadOn = hasNextPage && !isFetching && !isError;
  return (
    <Loaded query={query}>
      {({ pages }) => (
        <>
          {isError && !isFetchNextPageError && <Failed query={query} />}
          <PackGrid
            // Another list begins at its own place.
            key={list}
            name={name}
            parts={pages}
            address={address}
            beside={beside}
            size={size}
            start={start}
            onMove={remember}
            lastFocus={lastFocus}
            hasMore={hasNextPage}
            readMore={canReadOn ? readNext : null}
          />
          {isFetchNextPageError && (
            <p role="alert">
              The next assets could not be read.{" "}
              <LeavingButton onClick={readNext}>Try Again</LeavingButton>
            </p>
          )}
        </>
      )}
    </Loaded>
  );
}
