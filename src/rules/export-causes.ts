/** Why an export left a pack out, for what shows it in words of its own (spec §6.5). */
export const EXPORT_CAUSES = [
  "claims",
  "pending",
  "unusable",
  "gone",
  "not_imported",
  "changing",
  "interrupted",
  "ended",
  "too_large",
  "unreadable",
  "disk_full",
  "no_access",
  "in_use",
  "read_only",
  "long_name",
  /** Nothing has a short name for it, so the sentence is all there is. */
  "other",
] as const;

export type ExportCause = (typeof EXPORT_CAUSES)[number];
