import { LICENSE_TERMS, type LicenseTermKey, type LicenseTermValue } from "./license-terms.ts";

/** What a rule can accept. Silence is not permission, so `unknown` is never among them (AC-L1). */
export const POLICY_VALUES = ["yes", "no"] as const;
export type PolicyValue = (typeof POLICY_VALUES)[number];

/** The accepted values of each term that the policy cares about. It ignores the others. */
export type PolicyRules = Readonly<Partial<Record<LicenseTermKey, readonly PolicyValue[]>>>;

export interface PolicyConditions {
  readonly rules: PolicyRules;
  /** Whether a license passes that nobody confirmed. */
  readonly allowUnconfirmed: boolean;
}

/** The license that applies to an asset, with its state there. */
export interface JudgedLicense {
  readonly state: string;
  /** A term that is not given counts as unknown. */
  readonly terms: Readonly<Partial<Record<LicenseTermKey, LicenseTermValue>>>;
}

/** In the order in which they are given: what is wrong with the license, then its terms. */
export const BLOCK_REASONS = [
  "license_missing",
  "license_unconfirmed",
  ...LICENSE_TERMS.map(({ key }) => key),
] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

/**
 * What blocks an asset under a policy, or nothing when it passes. Null stands for no license. The
 * free core has one implementation (spec §12), and everything that decides about an asset uses it.
 */
export type PolicyEvaluator = (
  policy: PolicyConditions,
  license: JudgedLicense | null,
) => readonly BlockReason[];

export const evaluatePolicy: PolicyEvaluator = ({ rules, allowUnconfirmed }, license) => {
  const terms = LICENSE_TERMS.flatMap(({ key }): BlockReason[] => {
    const accepted = rules[key];
    if (accepted === undefined) return [];
    const value = license?.terms[key] ?? "unknown";
    return value !== "unknown" && accepted.includes(value) ? [] : [key];
  });
  if (license === null) {
    return allowUnconfirmed && terms.length === 0 ? [] : ["license_missing", ...terms];
  }
  return license.state === "confirmed" || allowUnconfirmed
    ? terms
    : ["license_unconfirmed", ...terms];
};
