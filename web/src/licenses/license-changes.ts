import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { TERM_VALUE_LABELS } from "../words.ts";
import type { KnownLicense } from "./known-license.ts";
import type { LicenseUse } from "./pack-choices.ts";
import type { Term } from "./term-drafts.ts";

/** One thing that is not as the page showed it. The names of packs are for a place of their own. */
export interface Change {
  readonly text: string;
  readonly packs?: readonly string[];
}

/** Says what differs from the license that the person knows (AC-U32, AC-U72). */
export function describeChanges(
  before: KnownLicense,
  after: LicenseDetailsView,
): readonly Change[] {
  return [
    ...describeRecord(before, after),
    ...describeTerms(before.terms, after.terms),
    ...describeCopies(before, after),
    ...describePacks(before, after),
  ];
}

/** Whether an answer, a note or a quote is not the one that the person knows. */
export function hasTermNews(before: KnownLicense, after: LicenseDetailsView): boolean {
  return describeTerms(before.terms, after.terms).length > 0;
}

function describeRecord(before: KnownLicense, after: LicenseDetailsView): readonly Change[] {
  return [
    ...(after.name === before.name ? [] : [{ text: `Its name is ${after.name} now.` }]),
    ...(after.url === before.url
      ? []
      : [
          {
            text:
              after.url === null ? "It has no address now." : `Its address is ${after.url} now.`,
          },
        ]),
  ];
}

function describeTerms(before: readonly Term[], after: readonly Term[]): readonly Change[] {
  const shown = new Map(before.map((term) => [term.key, term]));
  return after.flatMap(({ key, label, value, note, sourceText }) => {
    const old = shown.get(key);
    if (value !== old?.value) {
      return [{ text: `${label} is ${TERM_VALUE_LABELS[value]} now.` }];
    }
    if (note !== old.note) {
      return [{ text: `${label} has another note.` }];
    }
    if (sourceText !== old.sourceText) {
      return [{ text: `${label} has another source.` }];
    }
    return [];
  });
}

function describeCopies(before: KnownLicense, { copies }: LicenseDetailsView): readonly Change[] {
  const place = copies.findIndex((copy) => !before.copyIds.has(copy.id));
  if (place === -1) return [];
  if (before.copyIds.size === 0) return [{ text: "There is a copy of its text now." }];
  // One that the person added after it is the newest.
  const which = place === 0 ? "a newer" : "another";
  return [{ text: `There is ${which} copy of its text.` }];
}

function describePacks(before: KnownLicense, after: LicenseDetailsView): readonly Change[] {
  const shown = new Map(before.uses.map((use) => [use.packId, use]));
  const left = new Set(after.uses.map((use) => use.packId));
  const isChanged = ({ packId, revision }: LicenseUse): boolean =>
    shown.has(packId) && shown.get(packId)?.revision !== revision;
  const stateNow = (state: LicenseUse["state"]): readonly LicenseUse[] =>
    after.uses.filter((use) => {
      const old = shown.get(use.packId);
      return old !== undefined && old.state !== use.state && use.state === state;
    });
  const gone = before.uses.filter((use) => !left.has(use.packId));
  const hasMoved = after.isCurated && gone.length > 0 && after.uses.length === 0;
  return [
    ...namePacks(
      after.uses.filter((use) => !shown.has(use.packId)),
      "This pack has the license now:",
      "These packs have the license now:",
    ),
    ...namePacks(
      gone,
      "This pack does not have the license any more:",
      "These packs do not have the license any more:",
    ),
    ...(hasMoved
      ? [
          {
            text: "Other terms may have given them a local copy of it, which is in the list of licenses.",
          },
        ]
      : []),
    ...namePacks(
      after.uses.filter((use) => use.state === "proposed" && isChanged(use)),
      "This pack has other evidence now, or other assets with the license, so it is not selected:",
      "These packs have other evidence now, or other assets with the license, so they are not selected:",
    ),
    ...namePacks(stateNow("confirmed"), "This pack was confirmed:", "These packs were confirmed:"),
    ...namePacks(
      stateNow("proposed"),
      "This pack is not confirmed any more:",
      "These packs are not confirmed any more:",
    ),
  ];
}

function namePacks(uses: readonly LicenseUse[], one: string, several: string): readonly Change[] {
  if (uses.length === 0) return [];
  return [{ text: uses.length === 1 ? one : several, packs: uses.map((use) => use.name) }];
}
