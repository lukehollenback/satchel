import type { LicenseTermKey, LicenseTermValue } from "../../src/rules/license-terms.ts";

/** Terms for which a yes is a limit or an obligation, and no permission. */
const LIMITS: ReadonlySet<LicenseTermKey> = new Set([
  "attribution_required",
  "engine_restricted",
  "seat_limited",
  "project_limited",
]);

/** The class of an answer, always beside its word or glyph: good for the person, bad, or not known. */
export function toneOf(key: LicenseTermKey, value: LicenseTermValue): "ok" | "no" | "warn" {
  if (value === "unknown") return "warn";
  return (value === "yes") === LIMITS.has(key) ? "no" : "ok";
}
