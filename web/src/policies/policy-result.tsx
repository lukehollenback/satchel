import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import { POLICY_RESULT_LABELS } from "../words.ts";

/** What a pack and an asset say about the policy that they were asked for. */
export type PolicyVerdict = NonNullable<AssetDetailsView["policy"]>;

/** Whether the policy allows it, with the name of the policy. */
export function PolicyResult({
  policy: { id, name, blockedBy },
}: {
  readonly policy: PolicyVerdict;
}) {
  const result = blockedBy.length > 0 ? "blocked" : "allowed";
  return (
    <>
      <span className={`state ${result === "blocked" ? "no" : "ok"}`}>
        <Glyph name={result} />
        {POLICY_RESULT_LABELS[result]}
      </span>
      <Link to={{ page: "policy", id, filter: {} }} className="chip">
        <Glyph name="policy" label="Policy" />
        <bdi>{name}</bdi>
      </Link>
    </>
  );
}
