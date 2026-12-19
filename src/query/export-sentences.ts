import type { ExportCause } from "../rules/export-causes.ts";
import { MAX_JOB_STARTS } from "./jobs.ts";

/** What a person reads about a pack that an export left out. The result keeps the sentence. */
export const EXPORT_SENTENCES: Readonly<Record<Exclude<ExportCause, "other">, string>> = {
  claims:
    "Its sidecar claims what only a person can say. Restore it, or dismiss the notice about it.",
  pending: "Its sidecar changed and was not applied. Apply or remove it.",
  unusable: "Its sidecar cannot be used. Correct or remove it.",
  gone: "Its archive is not in the downloads folder any more, or was changed there.",
  not_imported: "The pack is not imported.",
  changing: "The pack changed while it was exported. Export again.",
  interrupted: `Satchel was interrupted ${MAX_JOB_STARTS} times while it exported the pack.`,
  ended: "The export ended before this pack. Export again.",
  too_large: "Its sidecar would be larger than 32 MiB.",
  unreadable: "Its sidecar would be read as something else than was written.",
  disk_full: "The disk is full.",
  no_access: "Satchel may not write beside its archive, or another program uses the sidecar.",
  in_use: "Another program uses its sidecar. Export again.",
  read_only: "The downloads folder cannot be written to.",
  long_name: "The name of its archive is too long for another file beside it.",
};

const CAUSES: ReadonlyMap<string, ExportCause> = new Map(
  Object.entries(EXPORT_SENTENCES).map(([cause, sentence]) => [sentence, cause as ExportCause]),
);

/** What a sentence is about. One with details of its own has no short name. */
export const causeOf = (sentence: string): ExportCause => CAUSES.get(sentence) ?? "other";
