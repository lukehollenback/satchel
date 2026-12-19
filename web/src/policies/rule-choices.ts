import { LICENSE_TERMS, type LicenseTermKey } from "../../../src/rules/license-terms.ts";
import type { PolicyConditions, PolicyRules, PolicyValue } from "../../../src/rules/policy.ts";
import type { RULE_LABELS } from "../words.ts";

/** What a policy asks of a term. "Either" wants an answer, and "any" also takes none (spec §7). */
export type RuleChoice = keyof typeof RULE_LABELS;

const ACCEPTED: Readonly<Record<Exclude<RuleChoice, "any">, readonly PolicyValue[]>> = {
  yes: ["yes"],
  no: ["no"],
  either: ["yes", "no"],
};

/** The glyphs of what is accepted, of which "any" has none. */
export const answersOf = (choice: RuleChoice): readonly PolicyValue[] =>
  choice === "any" ? [] : ACCEPTED[choice];

export function choiceOf(rules: PolicyRules, key: LicenseTermKey): RuleChoice {
  const accepted = rules[key];
  if (accepted === undefined) return "any";
  return accepted.length > 1 ? "either" : (accepted[0] ?? "any");
}

/** A policy as its form has it, with one field for each term. */
export type PolicyFields = Readonly<Record<LicenseTermKey, RuleChoice>> & {
  readonly name: string;
  readonly allowUnconfirmed: boolean;
};

export interface NamedConditions extends PolicyConditions {
  readonly name: string;
}

export function fieldsOf({ name, rules, allowUnconfirmed }: NamedConditions): PolicyFields {
  const choices = LICENSE_TERMS.map(({ key }) => [key, choiceOf(rules, key)]);
  return {
    ...(Object.fromEntries(choices) as Record<LicenseTermKey, RuleChoice>),
    name,
    allowUnconfirmed,
  };
}

export function conditionsOf(fields: PolicyFields): PolicyConditions {
  const rules = LICENSE_TERMS.flatMap(({ key }) => {
    const choice = fields[key];
    return choice === "any" ? [] : [[key, ACCEPTED[choice]]];
  });
  return {
    rules: Object.fromEntries(rules) as PolicyRules,
    allowUnconfirmed: fields.allowUnconfirmed,
  };
}
