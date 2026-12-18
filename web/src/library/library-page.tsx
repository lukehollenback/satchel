import type { FacetsView, Shelves } from "../../../src/api/contract.ts";
import { type Address, filterParams } from "../address.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { Link } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";
import { formatCount } from "../words.ts";

/** The packs that match, as a list. The shelves take its place (spec §11). */
export function LibraryPage({ address: { filter } }: { readonly address: Address }) {
  const facets = useRead<FacetsView>("/facets", filterParams(filter));
  const shelves = useRead<Shelves>("/shelves", filterParams(filter));
  return (
    <Page title="Library">
      <h1>Library</h1>
      <Loaded query={facets}>
        {({ total, packs }) => (
          <p className="quiet">
            {formatCount(total, "asset")} in {formatCount(packs, "pack")}
          </p>
        )}
      </Loaded>
      <Loaded query={shelves}>
        {({ items }) => (
          <ul className="lines" aria-label="Packs">
            {items.map((shelf) => (
              <li key={shelf.packId}>
                <Link to={{ page: "pack", id: shelf.packId, filter }}>{shelf.name}</Link>
                <span className="quiet">{formatCount(shelf.total, "asset")}</span>
                <LicenseStateLabel state={shelf.licenseState} hasCopy={shelf.hasLicenseCopy} />
              </li>
            ))}
          </ul>
        )}
      </Loaded>
    </Page>
  );
}
