import type { Licenses } from "../../../src/api/contract.ts";
import { Link } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";

export function LicensesPage() {
  const licenses = useRead<Licenses>("/licenses");
  return (
    <Page title="Licenses">
      <h1>Licenses</h1>
      <Loaded query={licenses}>
        {({ items }) => (
          <ul className="lines">
            {items.map(({ id, name }) => (
              <li key={id}>
                <Link to={{ page: "license", id, filter: {} }}>{name}</Link>
              </li>
            ))}
          </ul>
        )}
      </Loaded>
    </Page>
  );
}
