import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { LicenseStateLabel } from "../license-state.tsx";
import { Link } from "../navigation.tsx";
import { toneOf } from "../term-tone.ts";
import { TERM_VALUE_LABELS } from "../words.ts";

type License = AssetDetailsView["license"];
type Term = NonNullable<License>["terms"][number];

function LicenseLink({ license: { id, name } }: { readonly license: NonNullable<License> }) {
  return (
    <Link to={{ page: "license", id, filter: {} }} dir="auto">
      {name}
    </Link>
  );
}

export interface LicenseCardProps {
  /** Null when the asset has none. */
  readonly license: License;
  /** Whether it is the asset's own and not that of its pack. */
  readonly isOwn: boolean;
}

/** The license that applies with its terms, as one thing (spec §11, "License"). */
export function LicenseCard({ license, isOwn }: LicenseCardProps) {
  return (
    <section className="inset license-card">
      <h2>
        {license === null ? (
          <LicenseStateLabel state="unknown" hasCopy={null} />
        ) : (
          <>
            <Glyph name="license" />
            <LicenseLink license={license} />
          </>
        )}
      </h2>
      {isOwn && <p className="quiet">Only This Asset</p>}
      {license !== null && <LicenseTerms terms={license.terms} hasNotes={false} />}
    </section>
  );
}

export interface LicenseTermsProps {
  readonly terms: readonly Term[];
  readonly hasNotes: boolean;
  /** Whether the words of the license are shown that an answer goes back to. */
  readonly hasQuotes?: boolean;
}

/** Every term, also those that the license does not state (AC-L16). */
export function LicenseTerms({ terms, hasNotes, hasQuotes = false }: LicenseTermsProps) {
  return (
    <dl className="all-terms">
      {terms.map(({ key, label, value, note, sourceText }) => (
        <div key={key}>
          <dt>
            <Glyph name={key} />
            {label}
          </dt>
          <dd className={toneOf(key, value)}>
            {TERM_VALUE_LABELS[value]}
            <Glyph name={value} />
          </dd>
          {hasNotes && note !== null && (
            <dd className="term-note quiet" dir="auto">
              {note}
            </dd>
          )}
          {hasQuotes && sourceText !== null && (
            <dd className="term-note quiet" dir="auto">
              <q>{sourceText}</q>
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}
