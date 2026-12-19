import "./policies.css";

import type { Policies } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import { Loaded } from "../page.tsx";
import { describeAllowed } from "./policy-effect.tsx";
import { RuleMarks } from "./policy-rules.tsx";
import { DefaultPolicy } from "./policy-view.tsx";
import { fieldsOf } from "./rule-choices.ts";
import { usePolicies } from "./use-policies.ts";

/** The policies below the licenses that they judge (spec §11). */
export function PoliciesSection() {
  const policies = usePolicies();
  return (
    <>
      <div className="license-head policies-head">
        <h2 id="policies">Policies</h2>
        <Link to={{ page: "new-policy", filter: {} }} className="act">
          Add Policy
        </Link>
      </div>
      <Loaded query={policies}>
        {({ items }) => (
          <ul className="glass card license-list" aria-labelledby="policies">
            {items.map((policy) => (
              <PolicyRow key={policy.id} policy={policy} />
            ))}
          </ul>
        )}
      </Loaded>
    </>
  );
}

function PolicyRow({ policy }: { readonly policy: Policies["items"][number] }) {
  const { id, name, isDefault } = policy;
  return (
    <li>
      <Link to={{ page: "policy", id, filter: {} }} className="row-link policy-row">
        <span className="tile license-tile">
          <Glyph name="policy" />
        </span>
        <div className="license-text">
          <h3 className="cut" dir="auto" title={name}>
            {name}
          </h3>
          <span className="facts">
            <span className="chip">
              <Glyph name="allowed" />
              {describeAllowed(policy)}
            </span>
            {isDefault && <DefaultPolicy />}
          </span>
        </div>
        <RuleMarks fields={fieldsOf(policy)} />
      </Link>
    </li>
  );
}
