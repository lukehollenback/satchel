import "../styles/library.css";
import "../styles/pack.css";

import { type ReactNode, useCallback } from "react";

import type { FacetsView, PackAssets, PackDetailsView } from "../../../src/api/contract.ts";
import { type Address, filterParams, type LibraryFilter } from "../address.ts";
import { AssetPanel } from "../asset/asset-panel.tsx";
import { go, Link } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { useRead, useReadParts } from "../queries.ts";
import { formatCount } from "../words.ts";
import { useCellSize } from "./cell-size.ts";
import { Filters } from "./filters.tsx";
import { useLibraryKeys } from "./keys.ts";
import { ListBar, NothingMatches } from "./list-bar.tsx";
import { PackGrid } from "./pack-grid.tsx";
import { PackHead } from "./pack-head.tsx";

const ASSETS_AT_ONCE = 200;

export interface PackPageProps {
  readonly id: string;
  readonly address: Address;
}

function useAssets(id: string, filter: LibraryFilter) {
  const params = filterParams(filter);
  params.set("limit", String(ASSETS_AT_ONCE));
  return useReadParts<PackAssets>(`/packs/${id}/assets`, params);
}

/** One pack with all of its assets (spec §11, AC-U95). */
export function PackPage({ id, address }: PackPageProps) {
  const pack = useRead<PackDetailsView>(`/packs/${id}`);
  const all = useRead<FacetsView>("/facets", new URLSearchParams({ packId: id }));
  // Asked for here and not where they are shown, so that they do not wait for the pack.
  const assets = useAssets(id, address.filter);
  useLibraryKeys(address);
  const back = (
    <Link to={{ page: "library", filter: address.filter }} className="back">
      Back to Library
    </Link>
  );
  return (
    <>
      <Page title={pack.data?.name ?? "Pack"} className={pack.data ? "library" : "page"}>
        {pack.data === undefined && back}
        <Loaded query={pack}>
          {(details) => (
            <Loaded query={all}>
              {(facets) => (
                <OpenPack
                  pack={details}
                  back={back}
                  address={address}
                  all={facets}
                  assets={assets}
                />
              )}
            </Loaded>
          )}
        </Loaded>
      </Page>
      <AssetPanel address={address} />
    </>
  );
}

interface OpenPackProps {
  readonly pack: PackDetailsView;
  readonly back: ReactNode;
  readonly address: Address;
  /** What the pack has without any filter. */
  readonly all: FacetsView;
  readonly assets: ReturnType<typeof useAssets>;
}

function OpenPack({ pack, back, address, all, assets }: OpenPackProps) {
  const { filter } = address;
  const params = filterParams(filter);
  const isFiltered = params.size > 0;
  params.set("packId", pack.id);
  const found = useRead<FacetsView>("/facets", params, { keepsLast: true });
  const [size, setSize] = useCellSize();
  const change = (next: LibraryFilter): void => go({ ...address, filter: next });
  const clear = (): void => {
    change({});
    // The button is gone now, so the keyboard goes on at the start of the page.
    document.querySelector("main")?.focus();
  };
  const isNothing = found.data?.total === 0;
  return (
    <>
      {/* All of them are in one collection, so there is none to choose. */}
      <Filters
        filter={filter}
        all={{ ...all, collections: [] }}
        found={found.data ?? null}
        onChange={change}
      />
      <PackHead pack={pack} back={back} />
      <ListBar onClear={isFiltered && !isNothing ? clear : null} size={size} onSize={setSize}>
        {found.data !== undefined && <strong>{formatCount(found.data.total, "asset")}</strong>}
      </ListBar>
      <div className="found">
        {all.total === 0 ? (
          <div className="nothing">
            <h2>No Assets</h2>
            <p>This pack has no assets that can be shown.</p>
          </div>
        ) : isNothing ? (
          <NothingMatches total={all.total} onClear={clear} />
        ) : (
          <FoundAssets name={pack.name} address={address} query={assets} size={size} />
        )}
      </div>
    </>
  );
}

interface FoundAssetsProps {
  readonly name: string;
  readonly address: Address;
  readonly query: ReturnType<typeof useAssets>;
  readonly size: number;
}

function FoundAssets({ name, address, query, size }: FoundAssetsProps) {
  const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } = query;
  const readNext = useCallback(() => void fetchNextPage(), [fetchNextPage]);
  const canReadOn = hasNextPage && !isFetching && !isFetchNextPageError;
  return (
    <Loaded query={query}>
      {({ pages }) => (
        <>
          <PackGrid
            // Another list begins at its own top.
            key={pages[0]?.list}
            name={name}
            parts={pages}
            address={address}
            size={size}
            readMore={canReadOn ? readNext : null}
          />
          {isFetchNextPageError && (
            <p role="alert">
              The next assets could not be read.{" "}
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
