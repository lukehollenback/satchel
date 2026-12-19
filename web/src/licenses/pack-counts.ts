import type { Licenses } from "../../../src/api/contract.ts";
import { formatCount, formatNumber, type LicenseState } from "../words.ts";

type PackCounts = Licenses["items"][number]["packs"];

/** A license counts as confirmed when it is so for all its packs. Null when no pack has it. */
export function stateOf({ confirmed, proposed }: PackCounts): LicenseState | null {
  if (confirmed + proposed === 0) return null;
  return proposed === 0 ? "confirmed" : "proposed";
}

/** "4 Packs". */
export function countPacks({ confirmed, proposed }: PackCounts): string {
  const total = confirmed + proposed;
  return total === 0 ? "No Packs" : formatCount(total, "Pack");
}

/** "4 Packs, 1 Confirmed", when it is confirmed for some of them only. */
export function describePacks(packs: PackCounts): string {
  const isPartly = packs.confirmed > 0 && packs.proposed > 0;
  return isPartly
    ? `${countPacks(packs)}, ${formatNumber(packs.confirmed)} Confirmed`
    : countPacks(packs);
}
