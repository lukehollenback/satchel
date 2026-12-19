import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { InfoButton } from "../library/info-button.tsx";
import { NarrowTo } from "../library/narrow-to.tsx";
import { LicenseStateLabel } from "../license-state.tsx";
import {
  blockedByOf,
  type Judged,
  PolicyResult,
  type PolicyVerdict,
} from "../policies/policy-result.tsx";
import { toneOf } from "../term-tone.ts";
import { POLICY_RESULT_LABELS, TERM_VALUE_LABELS } from "../words.ts";

type License = AssetDetailsView["license"];
type Term = NonNullable<License>["terms"][number];

export interface LicenseCardProps {
  /** Null when the asset has none. */
  readonly license: License;
  /** Whether it is the asset's own and not that of its pack. */
  readonly isOwn: boolean;
  readonly policy: Judged;
}

/** The license that applies with its terms, as one thing (spec §11, "License"). */
export function LicenseCard({ license, isOwn, policy }: LicenseCardProps) {
  const blockedBy = blockedByOf(policy);
  const isUnconfirmed = blockedBy.includes("license_unconfirmed");
  return (
    <section className="inset license-card">
      <h2>
        {license === null ? (
          <LicenseStateLabel state="unknown" hasCopy={null} />
        ) : (
          <>
            <Glyph name="license" />
            <NarrowTo to={{ kind: "license", value: license.id }} className="named" dir="auto">
              {license.name}
            </NarrowTo>
            <InfoButton info={{ kind: "license", value: license.id }} name={license.name} />
          </>
        )}
      </h2>
      {isOwn && <p className="quiet">Only This Asset</p>}
      {policy !== null && (
        <p className="facts">
          <PolicyResult policy={policy} />
          {/* No term says this one. */}
          {isUnconfirmed && <LicenseStateLabel state="proposed" hasCopy={null} />}
        </p>
      )}
      {license !== null && (
        <LicenseTerms terms={license.terms} hasNotes={false} blockedBy={blockedBy} />
      )}
    </section>
  );
}

export interface LicenseTermsProps {
  readonly terms: readonly Term[];
  readonly hasNotes: boolean;
  /** Whether the words of the license are shown that an answer goes back to. */
  readonly hasQuotes?: boolean;
  /** What the policy objects to. Those that are terms are marked (AC-U180). */
  readonly blockedBy?: PolicyVerdict["blockedBy"] | undefined;
}

/** Every term, also those that the license does not state (AC-L16). */
export function LicenseTerms({
  terms,
  hasNotes,
  hasQuotes = false,
  blockedBy = [],
}: LicenseTermsProps) {
  return (
    <dl className="all-terms">
      {terms.map(({ key, label, value, note, sourceText }) => (
        <div key={key}>
          <dt>
            <Glyph name={key} />
            {label}
            {blockedBy.includes(key) && (
              <span className="no">
                <Glyph name="blocked" label={POLICY_RESULT_LABELS.blocked} />
              </span>
            )}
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
