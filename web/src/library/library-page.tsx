import "../styles/library.css";

import type { FacetsView, PackDetailsView, Settings } from "../../../src/api/contract.ts";
import {
  type Address,
  clearFilter,
  filterParams,
  isNarrowed,
  type LibraryFilter,
  onlyPackOf,
} from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { go, Link } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { isJudging } from "../policies/policy-result.tsx";
import { FollowedPolicy } from "../policies/use-policies.ts";
import { useRead } from "../queries.ts";
import { formatCount } from "../words.ts";
import { type Beside, classOfLibrary, useBeside } from "./beside.ts";
import { useCellSize } from "./cell-size.ts";
import { Chips } from "./chips.tsx";
import { Filters } from "./filters.tsx";
import { FollowedTags } from "./followed-tags.tsx";
import { FoundShelves } from "./found-shelves.tsx";
import { useLibraryKeys } from "./keys.ts";
import { countsOf, ListBar, NothingMatches } from "./list-bar.tsx";
import { EmptyPack, OnePack, pathOfDetails } from "./one-pack.tsx";
import { PanelProvider, useShownPanel } from "./shown-panel.ts";
import { SidePanels } from "./side-panels.tsx";
import { type AssetsPart, areShelves, type List, packOfPart, useList } from "./use-list.ts";
import { useNames } from "./use-names.ts";

/** All packs, or as many as the filter leaves. One alone shows all of its assets (spec §11). */
export function LibraryPage({ address }: { readonly address: Address }) {
  const { filter } = address;
  const all = useRead<FacetsView>("/facets");
  // Asked for here and not where they are shown, so that they do not wait for the numbers.
  const list = useList(filter);
  const packId = onlyPackOf(filter);
  const pack = useRead<PackDetailsView>(pathOfDetails(packId ?? ""), undefined, {
    isNeeded: packId !== null,
  });
  useLibraryKeys(address);
  const beside = useBeside(address);
  const panel = useShownPanel(address);
  return (
    <PanelProvider value={panel}>
      <FollowedTags filter={filter} />
      <FollowedPolicy filter={filter} />
      <Page title={pack.data?.name ?? "Library"} className={classOfLibrary(beside)}>
        <Loaded query={all}>
          {(facets) =>
            // A pack that is set aside can be looked at, also when there is nothing else.
            facets.total === 0 && packId === null ? (
              <EmptyLibrary />
            ) : (
              <FullLibrary address={address} all={facets} list={list} pack={pack} beside={beside} />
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
  readonly list: List;
  /** The only pack of the filter. */
  readonly pack: ReturnType<typeof useRead<PackDetailsView>>;
  readonly beside: Beside;
}

function FullLibrary({ address, all, list, pack, beside }: FullLibraryProps) {
  const { filter } = address;
  const found = useRead<FacetsView>("/facets", filterParams(filter), { keepsLast: true });
  const [size, setSize] = useCellSize();
  const nameOf = useNames(filter, all);

  const change = (next: LibraryFilter): void => go({ ...address, filter: next });
  const clear = (): void => {
    change(clearFilter(filter));
    // The button is gone now, so the keyboard goes on at the start of the page.
    document.querySelector("main")?.focus();
  };
  const isNothing = found.data?.total === 0 && !found.isError;
  // Whether it has any is only known with the pack, and it is no match that is missing then.
  const isPackUnknown = pack.fetchStatus === "fetching" && pack.data === undefined;
  return (
    <>
      <h1 className="unseen">Library</h1>
      <Filters
        filter={filter}
        all={all}
        found={countsOf(found)}
        nameOf={nameOf}
        onChange={change}
      />
      <ListBar
        found={found}
        isJudging={isJudging(filter, list.query)}
        onClear={isNarrowed(filter) && !isNothing ? clear : null}
        size={size}
        onSize={setSize}
        chips={<Chips filter={filter} nameOf={nameOf} onChange={change} />}
      >
        {({ total, packs }) => (
          <>
            <strong>{formatCount(total, "Asset")}</strong> in {formatCount(packs, "Pack")}
          </>
        )}
      </ListBar>
      <div className="found">
        {!isNothing ? (
          <Found
            address={address}
            list={list}
            found={countsOf(found)}
            beside={beside}
            size={size}
          />
        ) : pack.data?.assets === 0 ? (
          <EmptyPack pack={pack.data} />
        ) : (
          !isPackUnknown && <NothingMatches onClear={clear} />
        )}
      </div>
    </>
  );
}

interface FoundProps {
  readonly address: Address;
  readonly list: List;
  /** What matches, or null while that is not known. */
  readonly found: FacetsView | null;
  readonly beside: Beside;
  readonly size: number;
}

/** The last list stays until the next one is there, also when only one of them is of one pack. */
function Found({ list, found, ...props }: FoundProps) {
  return (
    <Loaded query={list.query}>
      {({ pages }) => {
        const [first] = pages;
        if (areShelves(pages)) {
          return <FoundShelves {...props} list={list} parts={pages} packs={found?.packs ?? null} />;
        }
        if (first === undefined) return null;
        const packId = packOfPart(first);
        return (
          <OnePack
            key={packId}
            {...props}
            list={list}
            parts={pages as readonly AssetsPart[]}
            packId={packId}
            found={found}
          />
        );
      }}
    </Loaded>
  );
}
