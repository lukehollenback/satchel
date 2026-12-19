import { useState } from "react";

/** Whether only the policy differs that the assets are judged by, so both lists have the same ones. */
function hasSameAssets(one: string, other: string): boolean {
  const [a, b] = [one, other].map((list) => {
    const params = new URLSearchParams(list);
    params.delete("policy");
    return params;
  });
  return a?.has("policyResult") === false && a.toString() === b?.toString();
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
  const from = isSamePlace ? list : hasSameAssets(shown.list, list) ? shown.list : null;
  const next = { list, start: from === null ? null : lastPlace(from) };
  setShown(next);
  return next.start;
}
