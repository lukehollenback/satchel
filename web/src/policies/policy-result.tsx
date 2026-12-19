import type { UseQueryResult } from "@tanstack/react-query";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import type { LibraryFilter } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import { POLICY_RESULT_LABELS } from "../words.ts";

/** What a pack and an asset say about the policy that they were asked for. */
export type PolicyVerdict = NonNullable<AssetDetailsView["policy"]>;

/** Null without a policy, and when nobody could ask. */
export type Judged = PolicyVerdict | "reading" | null;

/** Whether the list, the pack or the asset is still that of the last policy, or of none. */
export const isJudging = (
  { policy }: LibraryFilter,
  { isPlaceholderData }: Pick<UseQueryResult, "isPlaceholderData">,
): boolean => policy !== undefined && isPlaceholderData;

/** What an answer says about the policy that is chosen (AC-U211). */
export function judgedOf(
  filter: LibraryFilter,
  query: UseQueryResult<Pick<AssetDetailsView, "policy">>,
): Judged {
  return query.data?.policy ?? (isJudging(filter, query) ? "reading" : null);
}

export const blockedByOf = (policy: Judged): PolicyVerdict["blockedBy"] =>
  policy === null || policy === "reading" ? [] : policy.blockedBy;

/** Stands where the result will be. */
export function Judging({ className = "" }: { readonly className?: string }) {
  return <span className={`quiet loading ${className}`}>Loading…</span>;
}

/** Whether the policy allows it, with the name of the policy. */
export function PolicyResult({ policy }: { readonly policy: Exclude<Judged, null> }) {
  if (policy === "reading") return <Judging />;
  const { id, name, blockedBy } = policy;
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
