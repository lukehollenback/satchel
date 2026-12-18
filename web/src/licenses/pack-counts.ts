import type { Licenses } from "../../../src/api/contract.ts";
import { formatCount, formatNumber, type LicenseState } from "../words.ts";

type PackCounts = Licenses["items"][number]["packs"];

/** A license counts as confirmed when it is so for all its packs. Null when no pack has it. */
export function stateOf({ confirmed, proposed }: PackCounts): LicenseState | null {
  if (confirmed + proposed === 0) return null;
  return proposed === 0 ? "confirmed" : "proposed";
}

/** "12 packs, 3 of them confirmed". */
export function describePacks({ confirmed, proposed }: PackCounts, verb = ""): string {
  const total = confirmed + proposed;
  if (total === 0) return "No pack has it";
  const isPartly = confirmed > 0 && proposed > 0;
  const part = isPartly ? `, ${formatNumber(confirmed)} of them confirmed` : "";
  return `${formatCount(total, "pack")}${verb}${part}`;
}
