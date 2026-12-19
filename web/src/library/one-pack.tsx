import { useCallback, useRef } from "react";

import type { FacetsView, PackDetailsView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { Failed } from "../page.tsx";
import { useRead } from "../queries.ts";
import { STATUS_LABELS } from "../words.ts";
import type { Beside } from "./beside.ts";
import type { CellAnchor } from "./pack-cells.ts";
import { PackGrid } from "./pack-grid.tsx";
import { ReadOn } from "./read-on.tsx";
import { ShelfLine } from "./shelf-line.tsx";
import { useStart } from "./start-place.ts";
import type { AssetsPart, List } from "./use-list.ts";

/** Where a person was in each list, for when they come back (AC-U26). */
const lastPlaces = new Map<string, CellAnchor | null>();

/** What is known about the packs of the filter, for their names and for the line of the only one. */
export const pathOfDetails = (packId: string): string => `/packs/${packId}`;

interface LineProps {
  readonly packId: string;
  /** What matches, or null while that is not known. */
  readonly found: FacetsView | null;
}

/** The same line as on the shelf of the pack among others. */
function Line({ packId, found }: LineProps) {
  const details = useRead<PackDetailsView>(pathOfDetails(packId));
  const { data } = details;
  return (
    <>
      {data === undefined ? (
        <div className="shelf-line" />
      ) : (
        <ShelfLine
          packId={packId}
          name={data.name}
          vendor={data.vendor}
          collection={data.collection}
          total={found?.total ?? null}
          allowed={found?.policy?.allowed ?? null}
          notices={data.notices.length}
        />
      )}
      <Failed query={details} />
    </>
  );
}

export interface OnePackProps extends LineProps {
  readonly address: Address;
  readonly list: List;
  readonly parts: readonly AssetsPart[];
  readonly beside: Beside;
  readonly size: number;
}

/** The only pack of the filter: its line, and all of its assets that match (AC-U95). */
export function OnePack(props: OnePackProps) {
  const { packId, found, address, list, parts, beside, size } = props;
  const details = useRead<PackDetailsView>(pathOfDetails(packId));
  // Until the new list is there the last one is shown, and it stays at its own place.
  const shown = parts[0]?.list ?? "";
  const keyOf = (one: string): string => `${packId} ${one}`;
  const key = keyOf(shown);
  const start = useStart(shown, list.isSamePlace, (from) => lastPlaces.get(keyOf(from)) ?? null);
  const remember = useCallback(
    (anchor: CellAnchor | null) => void lastPlaces.set(key, anchor),
    [key],
  );
  const lastFocus = useRef<string | null>(null);
  return (
    <section>
      <Line packId={packId} found={found} />
      <ReadOn query={list.query} what="assets">
        {(more) => (
          <PackGrid
            // Another list begins at its own place.
            key={shown}
            name={details.data?.name ?? ""}
            parts={parts}
            address={address}
            beside={beside}
            size={size}
            start={start}
            onMove={remember}
            lastFocus={lastFocus}
            {...more}
          />
        )}
      </ReadOn>
    </section>
  );
}

/** A pack that has nothing to show under any filter, and says why. */
export function EmptyPack({ pack }: { readonly pack: PackDetailsView }) {
  return (
    <>
      <Line packId={pack.id} found={null} />
      <div className="nothing">
        <Glyph name="asset" size={48} />
        <h2>{pack.status === "ignored" ? STATUS_LABELS.ignored : "No Assets"}</h2>
      </div>
    </>
  );
}
