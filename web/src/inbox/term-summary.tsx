import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { TERM_VALUE_LABELS } from "../words.ts";

type Term = LicenseDetailsView["terms"][number];

/** The terms that decide most often, and whether a yes is good news. */
const SHOWN: ReadonlyMap<Term["key"], boolean> = new Map([
  ["commercial_use", true],
  ["attribution_required", false],
  ["ai_training", true],
]);

/** What a license says about the three terms, before it is opened. */
export function TermSummary({ terms }: { readonly terms: readonly Term[] }) {
  return (
    <dl className="term-summary">
      {terms
        .filter(({ key }) => SHOWN.has(key))
        .map((term) => (
          <div key={term.key}>
            <dt>{term.label}</dt>
            <dd className={toneOf(term)}>{TERM_VALUE_LABELS[term.value]}</dd>
          </div>
        ))}
    </dl>
  );
}

function toneOf({ key, value }: Term): string {
  if (value === "unknown") return "unstated";
  return (value === "yes") === SHOWN.get(key) ? "good" : "bad";
}
