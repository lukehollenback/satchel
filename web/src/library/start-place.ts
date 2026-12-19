import { useState } from "react";

/**
 * Whether the next list has all assets of the last one, because only the policy differs that they are
 * judged by. Without a policy, it also has what the last one left out by its result.
 */
function hasItsAssets(last: string, next: string): boolean {
  const [before, now] = [new URLSearchParams(last), new URLSearchParams(next)];
  if (now.has("policyResult") || (before.has("policyResult") && now.has("policy"))) return false;
  for (const params of [before, now]) {
    params.delete("policy");
    params.delete("policyResult");
  }
  return before.toString() === now.toString();
}

/**
 * Where a list begins when it takes the place of the last one, or null for the top. It is where a
 * person left it when they come back (AC-U26), and where they are when only the policy is another
 * one (AC-U192).
 */
export function useStart<A>(
  /** The parameters of the list that is shown. */
  list: string,
  isSamePlace: boolean,
  lastPlace: (list: string) => A | null,
): A | null {
  const [shown, setShown] = useState(() => ({
    list,
    start: isSamePlace ? lastPlace(list) : null,
  }));
  if (shown.list === list) return shown.start;
  const from = isSamePlace ? list : hasItsAssets(shown.list, list) ? shown.list : null;
  const next = { list, start: from === null ? null : lastPlace(from) };
  setShown(next);
  return next.start;
}
