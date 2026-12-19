import type { ReactNode } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import type { Info } from "../address.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { TermMarks } from "../term-marks.tsx";
import { InfoButton } from "./info-button.tsx";
import { NarrowTo } from "./narrow-to.tsx";

/** What most people ask first about a pack (AC-U230). Its names narrow the library to them. */
export function PackFacts({ pack }: { readonly pack: PackDetailsView }) {
  const { vendor, collection, version, license } = pack;
  return (
    <dl className="rows known-facts">
      {vendor !== null && (
        <NamedFact label="Vendor" info={{ kind: "vendor", value: vendor.id }} name={vendor.name} />
      )}
      {collection !== null && (
        <NamedFact
          label="Collection"
          info={{ kind: "collection", value: collection.id }}
          name={collection.name}
        />
      )}
      {version !== null && (
        <div className="kv">
          <dt>Version</dt>
          <dd dir="auto">{version}</dd>
        </div>
      )}
      {license === null ? (
        <div className="kv">
          <dt>License</dt>
          <dd>
            <LicenseStateLabel state="unknown" hasCopy={null} />
          </dd>
        </div>
      ) : (
        <NamedFact
          label="License"
          info={{ kind: "license", value: license.id }}
          name={license.name}
        >
          <span className="facts">
            {/* The notice about a missing copy is right above. */}
            <LicenseStateLabel state={license.state} hasCopy={null} />
            <TermMarks terms={license.terms} />
          </span>
        </NamedFact>
      )}
    </dl>
  );
}

interface NamedFactProps {
  readonly label: string;
  readonly info: Info;
  readonly name: string;
  readonly children?: ReactNode;
}

/** Something with a panel of its own. */
function NamedFact({ label, info, name, children }: NamedFactProps) {
  return (
    <div className="kv">
      <dt>{label}</dt>
      <dd>
        <NarrowTo to={info} className="named">
          <bdi className="two-lines" title={name}>
            {name}
          </bdi>
        </NarrowTo>
        {children}
      </dd>
      <dd className="end">
        <InfoButton info={info} name={name} />
      </dd>
    </div>
  );
}
