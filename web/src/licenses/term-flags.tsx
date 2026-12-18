import "./licenses.css";

import { TERM_VALUE_LABELS } from "../words.ts";
import type { Term, TermKey } from "./term-drafts.ts";
import { toneOf } from "./term-tone.ts";

/** What most people ask first. */
const SHOWN: ReadonlySet<TermKey> = new Set([
  "commercial_use",
  "attribution_required",
  "ai_training",
]);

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
