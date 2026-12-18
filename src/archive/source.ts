import type { Readable } from "node:stream";

export type ArchiveErrorReason =
  | "unsafe_path"
  | "link_entry"
  | "too_many_files"
  | "too_large"
  | "empty"
  | "encrypted"
  | "corrupt"
  | "tool_missing";

/** An archive that cannot be imported, with a reason the Inbox can show. */
export class ArchiveError extends Error {
  readonly reason: ArchiveErrorReason;

  constructor(reason: ArchiveErrorReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ArchiveError";
    this.reason = reason;
  }
}

/** One entry as an archive, or a folder on disk, reports it, before any safety checks. */
export interface SourceEntry {
  /** The name exactly as stored. Not yet checked or normalized. */
  readonly path: string;
  /** Uncompressed size from the header. Writing counts the real bytes again. */
  readonly size: number;
  readonly kind: "file" | "directory" | "link";
  readonly encrypted: boolean;
  /** Opens the contents. Only called after every entry passed its checks. */
  readonly open: () => Promise<Readable>;
}
