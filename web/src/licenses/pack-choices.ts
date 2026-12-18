import type { LicenseDetailsView } from "../../../src/api/contract.ts";

export type LicenseUse = LicenseDetailsView["uses"][number];

/**
 * The packs that are selected, by id, each with the revision that the page showed then. A pack that
 * is not in it is not selected, and neither is one that is another one by now (AC-U71).
 */
export type PackChoices = ReadonlyMap<string, string>;

/**
 * What is selected when a person sees a license for the first time: the packs with a license file
 * that belongs to it (AC-L9). After that only the person selects anything.
 */
export function firstChoices(uses: readonly LicenseUse[]): PackChoices {
  return choose(
    new Map(),
    uses.filter((use) => use.state === "proposed" && use.evidence === "same"),
    true,
  );
}

export function isChosen({ packId, state, revision }: LicenseUse, choices: PackChoices): boolean {
  return state === "proposed" && choices.get(packId) === revision;
}

/** Without the choices that their pack outgrew, so that none of them can come back. */
export function dropOutdated(choices: PackChoices, uses: readonly LicenseUse[]): PackChoices {
  const chosen = uses.filter((use) => isChosen(use, choices));
  return chosen.length === choices.size ? choices : choose(new Map(), chosen, true);
}

export function choose(
  choices: PackChoices,
  uses: readonly LicenseUse[],
  isWanted: boolean,
): PackChoices {
  const changed = new Map(choices);
  for (const { packId, revision } of uses) {
    if (isWanted) changed.set(packId, revision);
    else changed.delete(packId);
  }
  return changed;
}
