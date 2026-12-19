import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import type { LicenseUse } from "./pack-choices.ts";
import { cleanNote, type Term, type TermDrafts } from "./term-drafts.ts";

/** A license as a person knows it. What differs from it is news to them (spec §11). */
export interface KnownLicense {
  readonly name: string;
  readonly url: string | null;
  readonly terms: readonly Term[];
  readonly copyIds: ReadonlySet<string>;
  readonly uses: readonly LicenseUse[];
}

/**
 * What the person changed themself since the page read the license. It becomes a part of what they
 * know with the next state that is read, because until then the page still shows the old one.
 */
export interface OwnChanges {
  /** The state that the page showed. */
  readonly shown: LicenseDetailsView;
  readonly terms: TermDrafts;
  readonly copyIds: readonly string[];
  /** The packs that they confirmed, as they were shown. */
  readonly uses: readonly LicenseUse[];
}

export function knownOf({ name, url, terms, copies, uses }: LicenseDetailsView): KnownLicense {
  return { name, url, terms, copyIds: new Set(copies.map((copy) => copy.id)), uses };
}

/** What a person knows after a change of their own. Of everything else they still know the old. */
export function withOwnChanges(known: KnownLicense, own: OwnChanges): KnownLicense {
  const confirmedIds = new Set(own.uses.map((use) => use.packId));
  return {
    ...known,
    terms: known.terms.map((term) => {
      const { value, note } = own.terms[term.key] ?? {};
      return {
        ...term,
        // The quote was for the old answer, so it went (spec §7).
        ...(value === undefined ? {} : { value, sourceText: null }),
        ...(note === undefined ? {} : { note: cleanNote(note) || null }),
      };
    }),
    copyIds: new Set([...known.copyIds, ...own.copyIds]),
    uses: [
      ...known.uses.filter((use) => !confirmedIds.has(use.packId)),
      ...own.uses.map((use): LicenseUse => ({ ...use, state: "confirmed" })),
    ],
  };
}

/**
 * The same for the local copy that a curated license just got. It has another name, and copies of
 * the same texts with other ids, in the same order.
 */
export function inLocalCopy(
  known: KnownLicense,
  curated: LicenseDetailsView,
  local: LicenseDetailsView,
): KnownLicense {
  // The newest is first, and a later one may have come already.
  const added = local.copies.length - curated.copies.length;
  const copyIds = curated.copies.flatMap((copy, place) => {
    const counterpart = local.copies[place + added];
    return counterpart !== undefined && known.copyIds.has(copy.id) ? [counterpart.id] : [];
  });
  return { ...known, name: local.name, copyIds: new Set(copyIds) };
}
