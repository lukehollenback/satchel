import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { Link } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";

export function LicensePage({ id }: { readonly id: string }) {
  const license = useRead<LicenseDetailsView>(`/licenses/${id}`);
  return (
    <Page title={license.data?.name ?? "License"}>
      <Link to={{ page: "licenses", filter: {} }} className="back">
        Back to Licenses
      </Link>
      <Loaded query={license}>{({ name }) => <h1>{name}</h1>}</Loaded>
    </Page>
  );
}
