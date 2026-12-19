import type { LicenseDetailsView } from "../../src/api/contract.ts";

type Term = LicenseDetailsView["terms"][number];

/** Terms for which a yes is a limit or an obligation, and no permission. */
const LIMITS: ReadonlySet<Term["key"]> = new Set([
  "attribution_required",
  "engine_restricted",
  "seat_limited",
  "project_limited",
]);

/** The color of an answer, always beside its word: good for the person, bad, or not known. */
export function toneOf(key: Term["key"], value: Term["value"]): "good" | "bad" | "unsure" {
  if (value === "unknown") return "unsure";
  return (value === "yes") === LIMITS.has(key) ? "bad" : "good";
}
