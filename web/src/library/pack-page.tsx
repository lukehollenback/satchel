import type { PackDetailsView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Link } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";
import { formatCount } from "../words.ts";

export interface PackPageProps {
  readonly id: string;
  readonly address: Address;
}

export function PackPage({ id, address: { filter } }: PackPageProps) {
  const pack = useRead<PackDetailsView>(`/packs/${id}`);
  return (
    <Page title={pack.data?.name ?? "Pack"}>
      <Link to={{ page: "library", filter }} className="back">
        Back to Library
      </Link>
      <Loaded query={pack}>
        {({ name, assets }) => (
          <>
            <h1>{name}</h1>
            <p className="quiet">{formatCount(assets, "asset")}</p>
          </>
        )}
      </Loaded>
    </Page>
  );
}
