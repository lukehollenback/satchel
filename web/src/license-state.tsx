import { Glyph } from "./glyph.tsx";
import type { GlyphName } from "./glyphs.ts";
import { COPY_MISSING, LICENSE_STATE_LABELS, type LicenseState } from "./words.ts";

/** Also for the filter by state. */
export const GLYPHS_OF_STATES: Readonly<Record<LicenseState, GlyphName>> = {
  confirmed: "confirmed",
  proposed: "unconfirmed",
  unknown: "no-license",
};

export interface LicenseStateLabelProps {
  /** Null for a license that no pack has, so there is nothing to confirm. */
  readonly state: LicenseState | null;
  /** Null without a license, as the API says it. */
  readonly hasCopy: boolean | null;
}

/** The state of a license in words, wherever it is shown (spec §7.1 and §11). */
export function LicenseStateLabel({ state, hasCopy }: LicenseStateLabelProps) {
  return (
    <span className="license-state">
      {state !== null && (
        <span className={state === "confirmed" ? "state ok" : "state warn"}>
          <Glyph name={GLYPHS_OF_STATES[state]} />
          {LICENSE_STATE_LABELS[state]}
        </span>
      )}
      {hasCopy === false && <CopyMissing />}
    </span>
  );
}

/** Beside a license whose text was never saved. */
export function CopyMissing() {
  return (
    <span className="state warn">
      <Glyph name="copy" />
      {COPY_MISSING}
    </span>
  );
}
