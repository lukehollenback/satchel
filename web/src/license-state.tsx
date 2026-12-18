import { LICENSE_STATE_LABELS, type LicenseState } from "./words.ts";

export interface LicenseStateLabelProps {
  readonly state: LicenseState;
  /** Null without a license, as the API says it. */
  readonly hasCopy: boolean | null;
}

/** The state of a license in words, wherever it is shown (spec §7.1 and §11). */
export function LicenseStateLabel({ state, hasCopy }: LicenseStateLabelProps) {
  return (
    <span className="license-state">
      <span className={state === "confirmed" ? "good" : "warn"}>{LICENSE_STATE_LABELS[state]}</span>
      {hasCopy === false && <span className="warn">Copy missing</span>}
    </span>
  );
}
