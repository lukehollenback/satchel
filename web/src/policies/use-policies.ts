import { keepPreviousData, type UseQueryResult, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import type { Policies, PolicyEffectView } from "../../../src/api/contract.ts";
import type { PolicyConditions } from "../../../src/rules/policy.ts";
import { type LibraryFilter, withPolicy } from "../address.ts";
import { sendJson } from "../api.ts";
import { go, readCurrentAddress } from "../navigation.tsx";
import { useRead } from "../queries.ts";

/**
 * Every policy, by name. They are choices and numbers and not a list that a person is reading, so
 * they follow the library at once (AC-U193).
 */
export function usePolicies(): UseQueryResult<Policies> {
  return useRead<Policies>("/policies", undefined, { isLive: true });
}

/** Leaves a policy out of the address that was deleted, for the library and a pack (AC-U192). */
export function FollowedPolicy({ filter: { policy } }: { readonly filter: LibraryFilter }) {
  const { data, isFetching } = usePolicies();
  const isGone =
    policy !== undefined && data !== undefined && !data.items.some(({ id }) => id === policy);
  useEffect(() => {
    // One that was added a moment ago is in the answer that is under way.
    if (!isGone || isFetching) return;
    const shown = readCurrentAddress();
    if (shown.filter.policy !== policy) return;
    go({ ...shown, filter: withPolicy(shown.filter, undefined) }, { isReplacing: true });
  }, [isGone, isFetching, policy]);
  return null;
}

/** It takes up to half a second in a large library. After this, Satchel cannot be reached. */
const COUNT_LIMIT_MS = 30_000;

/**
 * Asks what rules would do that are not saved. An answer belongs to the rules that it was asked for,
 * so a late one is never shown for newer ones (AC-U181). Until there is one, the last one stays.
 */
export function useForetold(
  conditions: PolicyConditions,
  isNeeded: boolean,
): UseQueryResult<PolicyEffectView> {
  const path = "/policies/foretold";
  return useQuery({
    queryKey: [path, conditions],
    queryFn: ({ signal }) =>
      sendJson<PolicyEffectView>("POST", path, conditions, { signal, limitMs: COUNT_LIMIT_MS }),
    enabled: isNeeded,
    placeholderData: keepPreviousData,
    meta: { isLive: true },
    gcTime: 0,
  });
}
