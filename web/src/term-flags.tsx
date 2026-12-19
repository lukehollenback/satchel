import type { LicenseDetailsView } from "../../src/api/contract.ts";
import { toneOf } from "./term-tone.ts";
import { TERM_VALUE_LABELS } from "./words.ts";

type Term = LicenseDetailsView["terms"][number];

/** What most people ask first. */
const SHOWN: ReadonlySet<Term["key"]> = new Set([
  "commercial_use",
  "attribution_required",
  "ai_training",
]);

/** What a license says about the three terms that decide most often, before it is opened. */
export function TermFlags({ terms }: { readonly terms: readonly Term[] }) {
  return (
    <dl className="flags">
      {terms
        .filter(({ key }) => SHOWN.has(key))
        .map(({ key, label, value }) => (
          <div key={key} className="flag">
            <dt>{label}</dt>
            <dd className={toneOf(key, value)}>{TERM_VALUE_LABELS[value]}</dd>
          </div>
        ))}
    </dl>
  );
}
