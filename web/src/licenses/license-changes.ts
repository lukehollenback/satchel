import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { TERM_VALUE_LABELS } from "../words.ts";
import { changedPacks, type LicenseUse } from "./pack-choices.ts";
import type { Term, TermEdits } from "./term-drafts.ts";

/** One thing that is not as the page showed it. The names of packs are for a place of their own. */
export interface Change {
  readonly text: string;
  readonly packs?: readonly string[];
}

/** What the person did on this page themselves, which is no news to them. */
export interface Mine {
  readonly copyIds: ReadonlySet<string>;
  /** The packs that they confirmed. */
  readonly packIds: ReadonlySet<string>;
  readonly terms: TermEdits;
}

export const NOTHING_MINE: Mine = { copyIds: new Set(), packIds: new Set(), terms: {} };

/** Says what changed between two states of a license (AC-U32). */
export function describeChanges(
  before: LicenseDetailsView,
  after: LicenseDetailsView,
  mine: Mine,
): readonly Change[] {
  return [
    ...describeRecord(before, after),
    ...describeTerms(before.terms, after.terms, mine.terms),
    ...describeCopies(before, after, mine.copyIds),
    ...describePacks(before, after, mine.packIds),
  ];
}

function describeRecord(before: LicenseDetailsView, after: LicenseDetailsView): readonly Change[] {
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

function describeTerms(
  before: readonly Term[],
  after: readonly Term[],
  mine: TermEdits,
): readonly Change[] {
  const shown = new Map(before.map((term) => [term.key, term]));
  return after.flatMap(({ key, label, value, note, sourceText }) => {
    const old = shown.get(key);
    const own = mine[key];
    if (value !== old?.value && value !== own?.value) {
      return [{ text: `${label} is ${TERM_VALUE_LABELS[value]} now.` }];
    }
    if (note !== old?.note && (note ?? "") !== own?.note?.trim()) {
      return [{ text: `${label} has another note.` }];
    }
    // A new answer takes the quote of the old one away.
    if (sourceText !== old?.sourceText && value === old?.value) {
      return [{ text: `${label} has another source.` }];
    }
    return [];
  });
}

function describeCopies(
  before: LicenseDetailsView,
  after: LicenseDetailsView,
  mine: ReadonlySet<string>,
): readonly Change[] {
  const newest = after.copies[0]?.id;
  if (newest === undefined || newest === before.copies[0]?.id || mine.has(newest)) return [];
  const isFirst = before.copies.length === 0;
  return [
    { text: isFirst ? "There is a copy of its text now." : "There is a newer copy of its text." },
  ];
}

function describePacks(
  before: LicenseDetailsView,
  after: LicenseDetailsView,
  mine: ReadonlySet<string>,
): readonly Change[] {
  const shown = new Map(before.uses.map((use) => [use.packId, use]));
  const left = new Set(after.uses.map((use) => use.packId));
  const changed = changedPacks(before, after);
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
      after.uses.filter((use) => use.state === "proposed" && changed.has(use.packId)),
      "This pack has other evidence now, or other assets with the license, so it is not selected:",
      "These packs have other evidence now, or other assets with the license, so they are not selected:",
    ),
    ...namePacks(
      stateNow("confirmed").filter((use) => !mine.has(use.packId)),
      "This pack was confirmed:",
      "These packs were confirmed:",
    ),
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
