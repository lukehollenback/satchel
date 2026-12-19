import type { GlyphName } from "./glyphs.ts";

/** Asks for work, says that something is lost or failed, or only informs. */
export type NoticeTone = "warn" | "no" | "info";

interface NoticeWords {
  readonly title: string;
  readonly glyph: GlyphName;
  readonly tone: NoticeTone;
}

/** The types of §11.1. */
export type NoticeType =
  | "confirm-license"
  | "choose-license"
  | "license-copy"
  | "possible-update"
  | "failed-import"
  | "sidecar-changed"
  | "sidecar-invalid"
  | "sidecar-unmatched"
  | "sidecar-claims"
  | "file-missing"
  | "ready-for-review"
  | "name-not-checked"
  | "no-password";

/** The types of notices, with the same title and glyph wherever they are shown (spec §11.1, AC-U163). */
export const NOTICES: Readonly<Record<NoticeType, NoticeWords>> = {
  "confirm-license": { title: "License Not Confirmed", glyph: "unconfirmed", tone: "warn" },
  "choose-license": { title: "No License", glyph: "no-license", tone: "warn" },
  "license-copy": { title: "License Copy Missing", glyph: "copy", tone: "warn" },
  "possible-update": { title: "Possible Update", glyph: "update", tone: "warn" },
  "failed-import": { title: "Import Failed", glyph: "error", tone: "no" },
  "sidecar-changed": { title: "Sidecar Changed", glyph: "sidecar-changed", tone: "warn" },
  "sidecar-invalid": { title: "Sidecar Not Valid", glyph: "sidecar-invalid", tone: "warn" },
  "sidecar-unmatched": { title: "Sidecar Mismatch", glyph: "sidecar", tone: "warn" },
  "sidecar-claims": { title: "Sidecar Not Trusted", glyph: "sidecar-untrusted", tone: "warn" },
  "file-missing": { title: "File Missing", glyph: "gone", tone: "no" },
  "ready-for-review": { title: "Not Reviewed", glyph: "review", tone: "info" },
  "name-not-checked": { title: "Name Not Checked", glyph: "name", tone: "info" },
  "no-password": { title: "No Password Set", glyph: "password", tone: "warn" },
};
