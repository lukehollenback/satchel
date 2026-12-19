import {
  LICENSE_TERMS,
  type LicenseTermKey,
  type LicenseTermValue,
} from "../../src/rules/license-terms.ts";
import { Glyph } from "./glyph.tsx";
import { toneOf } from "./term-tone.ts";
import { TERM_VALUE_LABELS } from "./words.ts";

/** What most people ask first. */
const MARKED = ["commercial_use", "attribution_required", "ai_training"] as const;

type Answers = Readonly<Record<(typeof MARKED)[number], LicenseTermValue>>;

interface Answer {
  readonly key: LicenseTermKey;
  readonly value: LicenseTermValue;
}

export interface TermMarksProps {
  /** Each API that lists licenses has one of these two forms. Other terms are passed over. */
  readonly terms: Answers | readonly Answer[];
}

/** What a license says about the three terms that decide most often, before it is opened (§11.4). */
export function TermMarks({ terms }: TermMarksProps) {
  return (
    <span className="marks">
      {MARKED.map((key) => {
        const value = answerTo(terms, key);
        const term = LICENSE_TERMS.find((one) => one.key === key);
        const meaning = `${term?.label}: ${TERM_VALUE_LABELS[value]}`;
        return (
          <span key={key} className="mark" title={meaning}>
            <Glyph name={key} label={meaning} />
            <span className={toneOf(key, value)}>
              <Glyph name={value} />
            </span>
          </span>
        );
      })}
    </span>
  );
}

function answerTo(terms: TermMarksProps["terms"], key: keyof Answers): LicenseTermValue {
  if ("commercial_use" in terms) return terms[key];
  return terms.find((answer) => answer.key === key)?.value ?? "unknown";
}
