import type { UseQueryResult } from "@tanstack/react-query";
import { useEffect } from "react";

import type { Policies } from "../../../src/api/contract.ts";
import { type LibraryFilter, withPolicy } from "../address.ts";
import { go, readCurrentAddress } from "../navigation.tsx";
import { useRead } from "../queries.ts";

/** Every policy, by name. */
export function usePolicies(): UseQueryResult<Policies> {
  return useRead<Policies>("/policies");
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
