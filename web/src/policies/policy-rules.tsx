import { type ReactNode, useId } from "react";

import { LICENSE_TERMS } from "../../../src/rules/license-terms.ts";
import { Glyph } from "../glyph.tsx";
import { Answers, TermName } from "../licenses/term-list.tsx";
import type { Edit, EditField } from "../use-edit.ts";
import { ALLOW_UNCONFIRMED, RULE_LABELS, TERM_VALUE_LABELS } from "../words.ts";
import { answersOf, type PolicyFields, type RuleChoice } from "./rule-choices.ts";

const CHOICES = Object.keys(RULE_LABELS) as readonly RuleChoice[];
const sayYesOrNo = (isAllowed: boolean): string => TERM_VALUE_LABELS[isAllowed ? "yes" : "no"];

export interface PolicyRulesProps {
  readonly fields: PolicyFields;
  /** Null while the policy is only read. */
  readonly field: Edit<PolicyFields>["field"] | null;
}

/** What the policy asks of each term, and whether a license has to be confirmed (AC-L1, AC-L2). */
export function PolicyRules({ fields, field }: PolicyRulesProps) {
  return (
    <section className="glass card" aria-labelledby="rules">
      <h2 id="rules">Rules</h2>
      <ul className="rules">
        {LICENSE_TERMS.map((term) => {
          const { key } = term;
          const edited = field?.(key, (choice) => RULE_LABELS[choice]);
          return (
            <li key={key}>
              <TermName term={term} />
              {edited === undefined ? (
                <Choice choice={fields[key]} />
              ) : (
                <Answers term={key} className="answers segments">
                  {CHOICES.map((choice) => (
                    <label key={choice}>
                      <input
                        type="radio"
                        name={`term-${key}`}
                        checked={choice === edited.value}
                        onChange={() => edited.onChange(choice)}
                      />
                      {RULE_LABELS[choice]}
                    </label>
                  ))}
                </Answers>
              )}
              <News now={edited?.now} />
            </li>
          );
        })}
        <Unconfirmed
          isAllowed={fields.allowUnconfirmed}
          field={field?.("allowUnconfirmed", sayYesOrNo)}
        />
      </ul>
    </section>
  );
}

function Choice({ choice }: { readonly choice: RuleChoice }) {
  return (
    <span className={choice === "any" ? "state quiet" : "state"}>
      {answersOf(choice).map((answer) => (
        <Glyph key={answer} name={answer} />
      ))}
      {RULE_LABELS[choice]}
    </span>
  );
}

interface UnconfirmedProps {
  readonly isAllowed: boolean;
  readonly field: EditField<boolean> | undefined;
}

function Unconfirmed({ isAllowed, field }: UnconfirmedProps) {
  const id = useId();
  const name: ReactNode = (
    <>
      <Glyph name="unconfirmed" />
      {ALLOW_UNCONFIRMED}
    </>
  );
  return (
    <li>
      {field === undefined ? (
        <>
          <div className="term-name">{name}</div>
          <Choice choice={isAllowed ? "yes" : "no"} />
        </>
      ) : (
        <label className="rule-switch" htmlFor={id}>
          <span className="term-name">{name}</span>
          <input
            id={id}
            type="checkbox"
            checked={field.value}
            onChange={({ target }) => field.onChange(target.checked)}
          />
        </label>
      )}
      <News now={field?.now} />
    </li>
  );
}

/** What something else saved here meanwhile. */
function News({ now }: { readonly now: string | undefined }) {
  return now === undefined ? null : <p className="rule-news">Now: {now}</p>;
}

/** The rules that ask for something, before the policy is opened. */
export function RuleMarks({ fields }: { readonly fields: PolicyFields }) {
  const asked = LICENSE_TERMS.filter(({ key }) => fields[key] !== "any");
  return (
    <span className="marks">
      {asked.map(({ key, label }) => {
        const meaning = `${label}: ${RULE_LABELS[fields[key]]}`;
        return (
          <span key={key} className="mark" title={meaning}>
            <Glyph name={key} label={meaning} />
            {answersOf(fields[key]).map((answer) => (
              <Glyph key={answer} name={answer} />
            ))}
          </span>
        );
      })}
      {fields.allowUnconfirmed && (
        <span className="mark" title={ALLOW_UNCONFIRMED}>
          <Glyph name="unconfirmed" label={ALLOW_UNCONFIRMED} />
          <Glyph name="yes" />
        </span>
      )}
    </span>
  );
}
