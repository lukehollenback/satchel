import { createHash } from "node:crypto";

/**
 * Stands for what a page showed, so that a later request can say what the person saw. The same
 * content always gives the same text. Hash the values that are shown, and not a second reading.
 */
export function revisionOf(content: unknown): string {
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}
