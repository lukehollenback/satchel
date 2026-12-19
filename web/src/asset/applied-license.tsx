import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { Link } from "../navigation.tsx";
import { toneOf } from "../term-tone.ts";
import { TERM_VALUE_LABELS } from "../words.ts";

type License = AssetDetailsView["license"];
type Term = NonNullable<License>["terms"][number];

/** The license that applies, with its state. It is confirmed on its own page and never here. */
export function AppliedLicense({ license }: { readonly license: License }) {
  return (
    <p className="applied-license">
      {license !== null && (
        <Link to={{ page: "license", id: license.id, filter: {} }} dir="auto">
          {license.name}
        </Link>
      )}
      <LicenseStateLabel state={license?.state ?? "unknown"} hasCopy={license?.hasCopy ?? null} />
    </p>
  );
}

/** Every term, also those that the license does not state (AC-L16). */
export function LicenseTerms({ terms }: { readonly terms: readonly Term[] }) {
  return (
    <dl className="all-terms">
      {terms.map(({ key, label, value, note }) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd className={toneOf(key, value)}>{TERM_VALUE_LABELS[value]}</dd>
          {note !== null && (
            <dd className="term-note quiet" dir="auto">
              {note}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}
