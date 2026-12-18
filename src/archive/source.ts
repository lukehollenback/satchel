import { crc32 } from "node:zlib";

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
  /** The checksum the contents must have, or null for a plain file on disk, which has none. */
  readonly crc32: number | null;
  /** Opens the contents. Only called after every entry passed its checks, in listing order. */
  readonly open: () => Promise<AsyncIterable<Buffer>>;
}

/** Receives each entry as it is listed, and throws to stop the listing. */
export type VisitEntry = (entry: SourceEntry) => void;

/** An archive whose entries have all been listed and can now be opened. */
export interface OpenArchive {
  /** Checks whatever the entries themselves did not cover. Called after the last one was read. */
  readonly finish: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const MAX_QUOTED_CHARACTERS = 80;

/** Text from an archive or a tool, made safe to show: one line, without control characters. */
export function shorten(text: string): string {
  const line = text.slice(0, MAX_QUOTED_CHARACTERS + 1).replace(/[\p{Cc}\u2028\u2029]/gu, "?");
  if (line.length <= MAX_QUOTED_CHARACTERS) return line;
  return `${line.slice(0, MAX_QUOTED_CHARACTERS).toWellFormed()}…`;
}

/**
 * Reads an entry to its end, reporting the size of each chunk before passing it on, and fails as
 * `corrupt` when the checksum is wrong. Every byte that leaves an archive goes through here.
 */
export async function* readChecked(
  entry: Pick<SourceEntry, "path" | "crc32" | "open">,
  spendBytes: (count: number) => void,
): AsyncGenerator<Buffer> {
  let checksum = 0;
  try {
    for await (const chunk of await entry.open()) {
      spendBytes(chunk.length);
      checksum = crc32(chunk, checksum);
      yield chunk;
    }
  } catch (cause) {
    throw asArchiveError(cause, `The entry "${shorten(entry.path)}" could not be read.`);
  }
  if (entry.crc32 !== null && checksum !== entry.crc32) {
    throw new ArchiveError(
      "corrupt",
      `The checksum of "${shorten(entry.path)}" does not match its contents.`,
    );
  }
}

/** Wraps a reading failure as `corrupt`, except for disk errors, which say nothing about it. */
export function asArchiveError(cause: unknown, message: string): unknown {
  if (cause instanceof ArchiveError) return cause;
  const code = (cause as NodeJS.ErrnoException).code;
  if (typeof code === "string" && /^E[A-Z]+$/.test(code)) return cause;
  return new ArchiveError("corrupt", message, { cause });
}
