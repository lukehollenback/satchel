import assert from "node:assert/strict";
import { test } from "node:test";

import { LICENSE_TERMS, type LicenseTermValue } from "../../src/rules/license-terms.ts";
import { evaluatePolicy, type PolicyRules } from "../../src/rules/policy.ts";

const strict = (rules: PolicyRules) => ({ rules, allowUnconfirmed: false });
const lenient = (rules: PolicyRules) => ({ rules, allowUnconfirmed: true });
const confirmed = (terms: Record<string, LicenseTermValue>) => ({ state: "confirmed", terms });

test("AC-L1 a term that is unknown blocks every policy that mentions it", () => {
  for (const { key } of LICENSE_TERMS) {
    for (const accepted of [["yes"], ["no"], ["yes", "no"]] as const) {
      const policy = lenient({ [key]: accepted });
      assert.deepEqual(evaluatePolicy(policy, confirmed({ [key]: "unknown" })), [key]);
      assert.deepEqual(evaluatePolicy(policy, confirmed({})), [key], "A term without an answer.");
      for (const value of ["yes", "no"] as const) {
        const isAccepted = (accepted as readonly string[]).includes(value);
        const expected = isAccepted ? [] : [key];
        assert.deepEqual(evaluatePolicy(policy, confirmed({ [key]: value })), expected);
      }
    }
  }
});

test("AC-L2 a license that nobody confirmed blocks, unless the policy allows it", () => {
  const rules: PolicyRules = { commercial_use: ["yes"] };
  for (const state of ["unknown", "proposed"]) {
    const license = { state, terms: { commercial_use: "yes" } } as const;
    assert.deepEqual(evaluatePolicy(strict(rules), license), ["license_unconfirmed"]);
    assert.deepEqual(evaluatePolicy(strict({}), license), ["license_unconfirmed"]);
    assert.deepEqual(evaluatePolicy(lenient(rules), license), []);
  }
});

test("AC-L7 the reasons are in the order of the terms, after what is wrong with the license", () => {
  const rules: PolicyRules = {
    ai_training: ["yes"],
    attribution_required: ["no"],
    commercial_use: ["yes"],
  };
  const license = {
    state: "proposed",
    terms: { ai_training: "no", attribution_required: "yes", modification: "no" },
  } as const;
  const terms = ["commercial_use", "attribution_required", "ai_training"];
  assert.deepEqual(evaluatePolicy(strict(rules), license), ["license_unconfirmed", ...terms]);
  assert.deepEqual(evaluatePolicy(strict(rules), null), ["license_missing", ...terms]);
  assert.deepEqual(evaluatePolicy(lenient(rules), null), ["license_missing", ...terms]);
  assert.deepEqual(evaluatePolicy(strict({}), null), ["license_missing"]);
  assert.deepEqual(evaluatePolicy(lenient({}), null), [], "Nothing is asked of the license.");
});
