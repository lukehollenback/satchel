import "./licenses.css";

import type { Licenses } from "../../../src/api/contract.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { Link } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";
import { TermFlags } from "../term-flags.tsx";
import { AddLicense } from "./add-license.tsx";
import { describePacks, stateOf } from "./pack-counts.ts";

export function LicensesPage() {
  const licenses = useRead<Licenses>("/licenses");
  return (
    <Page title="Licenses">
      <h1>Licenses</h1>
      <AddLicense />
      <Loaded query={licenses}>
        {({ items }) => (
          <ul className="license-list">
            {items.map((license) => (
              <LicenseRow key={license.id} license={license} />
            ))}
          </ul>
        )}
      </Loaded>
    </Page>
  );
}

function LicenseRow({ license }: { readonly license: Licenses["items"][number] }) {
  const { id, name, packs, hasCopy, terms } = license;
  const nameId = `license-${id}`;
  return (
    <li>
      <div>
        <h3 id={nameId} dir="auto">
          {name}
        </h3>
        <p className="facts">
          <span className="quiet">{describePacks(packs)}</span>
          <LicenseStateLabel state={stateOf(packs)} hasCopy={hasCopy} />
        </p>
        <TermFlags terms={terms} />
      </div>
      <Link to={{ page: "license", id, filter: {} }} className="act" aria-describedby={nameId}>
        Open License
      </Link>
    </li>
  );
}
