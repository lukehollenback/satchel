import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import type { GlyphName } from "../glyphs.ts";
import { LICENSE_STATE_LABELS, TERM_VALUE_LABELS } from "../words.ts";
import type { KnownLicense } from "./known-license.ts";
import { fieldsOf, LICENSE_FIELDS } from "./license-fields.ts";
import type { LicenseUse } from "./pack-choices.ts";
import type { Term, TermKey } from "./term-drafts.ts";

/** One thing that is not as the page showed it, with what it is now or the names of the packs. */
export interface Change {
  readonly glyph: GlyphName;
  readonly label: string;
  readonly value?: string;
  readonly packs?: readonly string[];
}

/** Says what differs from the license that the person knows (AC-U32, AC-U72). */
export function describeChanges(
  before: KnownLicense,
  after: LicenseDetailsView,
): readonly Change[] {
  return [
    ...describeDetails(before, after),
    ...describeTerms(before.terms, after.terms),
    ...describeCopies(before, after),
    ...describePacks(before, after),
  ];
}

/** The terms with an answer, a note or a quote that is not the one that the person knows. */
export function termNews(
  before: KnownLicense,
  after: LicenseDetailsView,
): ReadonlyMap<TermKey, string> {
  const shown = new Map(before.terms.map((term) => [term.key, term]));
  return new Map(
    after.terms.flatMap((term) => {
      const old = shown.get(term.key);
      return old === undefined || !isChanged(old, term) ? [] : [[term.key, describeNow(term)]];
    }),
  );
}

function isChanged(old: Term, { value, note, sourceText }: Term): boolean {
  return old.value !== value || old.note !== note || old.sourceText !== sourceText;
}

/** "No, Section 3." */
function describeNow({ value, note }: Term): string {
  return [TERM_VALUE_LABELS[value], ...(note === null ? [] : [note])].join(", ");
}

export function describeDetails(
  { details }: KnownLicense,
  after: LicenseDetailsView,
): readonly Change[] {
  const now = fieldsOf(after);
  return LICENSE_FIELDS.filter(({ key }) => now[key] !== details[key]).map(
    ({ key, label, glyph, isLong = false }) => {
      const value = isLong ? "New Text" : now[key];
      return { glyph, label, value: now[key] === "" ? "Removed" : value };
    },
  );
}

function describeTerms(before: readonly Term[], after: readonly Term[]): readonly Change[] {
  const shown = new Map(before.map((term) => [term.key, term]));
  return after.flatMap((term) => {
    const { key, label, value, note } = term;
    const old = shown.get(key);
    if (old === undefined || !isChanged(old, term)) return [];
    const parts = [
      ...(value === old.value
        ? []
        : [`${TERM_VALUE_LABELS[old.value]} → ${TERM_VALUE_LABELS[value]}`]),
      ...(note === old.note ? [] : [note === null ? "Note Removed" : "New Note"]),
    ];
    return [{ glyph: key, label, value: parts.join(", ") || "New Quote" }];
  });
}

function describeCopies(before: KnownLicense, { copies }: LicenseDetailsView): readonly Change[] {
  if (copies.every((copy) => before.copyIds.has(copy.id))) return [];
  return [{ glyph: "file", label: "Copy", value: "New Copy" }];
}

function describePacks(before: KnownLicense, after: LicenseDetailsView): readonly Change[] {
  const shown = new Map(before.uses.map((use) => [use.packId, use]));
  const left = new Set(after.uses.map((use) => use.packId));
  const hasOtherRevision = ({ packId, revision }: LicenseUse): boolean =>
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
      "Added Packs",
      after.uses.filter((use) => !shown.has(use.packId)),
    ),
    ...namePacks("Removed Packs", gone),
    ...(hasMoved
      ? ([
          {
            glyph: "license",
            label: "Local Copy",
            value: "The packs may have moved to a local copy.",
          },
        ] as const)
      : []),
    // Those are not selected any more.
    ...namePacks(
      "Evidence or Assets Changed",
      after.uses.filter((use) => use.state === "proposed" && hasOtherRevision(use)),
    ),
    ...namePacks(LICENSE_STATE_LABELS.confirmed, stateNow("confirmed")),
    ...namePacks(LICENSE_STATE_LABELS.proposed, stateNow("proposed")),
  ];
}

function namePacks(label: string, uses: readonly LicenseUse[]): readonly Change[] {
  return uses.length === 0 ? [] : [{ glyph: "pack", label, packs: uses.map((use) => use.name) }];
}
