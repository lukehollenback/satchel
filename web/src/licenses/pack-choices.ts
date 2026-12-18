import type { LicenseDetailsView } from "../../../src/api/contract.ts";

export type LicenseUse = LicenseDetailsView["uses"][number];

/** What a person said about a pack. It holds only while the pack is as it was shown then. */
export interface PackChoice {
  readonly revision: string;
  readonly isChosen: boolean;
}

/** By the id of the pack. */
export type PackChoices = ReadonlyMap<string, PackChoice>;

/**
 * Whether a pack is to be confirmed. Until a person says something, that is so only when a license
 * file of the pack belongs to the license, and nothing about it changed while the page was open
 * (AC-L9, AC-U32).
 */
export function isChosen(
  { packId, state, evidence, revision }: LicenseUse,
  choices: PackChoices,
  changed: ReadonlySet<string>,
): boolean {
  if (state === "confirmed") return false;
  const choice = choices.get(packId);
  if (choice?.revision === revision) return choice.isChosen;
  return evidence === "same" && !changed.has(packId);
}

/** The packs whose evidence or assets are not what the page showed before. */
export function changedPacks(
  before: LicenseDetailsView,
  after: LicenseDetailsView,
): ReadonlySet<string> {
  const shown = new Map(before.uses.map((use) => [use.packId, use.revision]));
  const isChanged = ({ packId, revision }: LicenseUse): boolean =>
    shown.has(packId) && shown.get(packId) !== revision;
  return new Set(after.uses.filter(isChanged).map((use) => use.packId));
}

/** The choices with one for each of these packs. */
export function choose(
  choices: PackChoices,
  uses: readonly LicenseUse[],
  isWanted: boolean,
): PackChoices {
  const added = uses.map(
    ({ packId, revision }) => [packId, { revision, isChosen: isWanted }] as const,
  );
  return new Map([...choices, ...added]);
}
