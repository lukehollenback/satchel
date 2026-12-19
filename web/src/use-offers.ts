import type { Suggestions } from "../../src/api/contract.ts";
import { useRead } from "./queries.ts";
import { useSettled } from "./use-settled.ts";

const DELAY_MS = 120;

/**
 * What the library has already for a field and begins with the typed text, the most used first
 * (AC-D18). Without an answer nothing is offered, and any text can be typed all the same.
 */
export function useOffers(
  field: "tag" | "vendor" | "style" | "collection",
  typed: string,
): readonly string[] {
  const query = useSettled(typed.trim(), DELAY_MS);
  const isTag = field === "tag";
  const { data } = useRead<Suggestions>(
    isTag ? "/tags" : "/suggestions",
    new URLSearchParams(isTag ? { query } : { field, query }),
    { keepsLast: true, isNeeded: !isTag || query !== "" },
  );
  return (data?.items ?? []).map(({ name }) => name);
}
