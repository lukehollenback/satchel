import { mkdtemp, open, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Budget } from "./budget.ts";
import { type ListedEntry, parseListing } from "./seven-zip-listing.ts";
import { runSevenZip } from "./seven-zip-process.ts";
import {
  ArchiveError,
  type OpenArchive,
  readChecked,
  type SourceEntry,
  shorten,
  type VisitEntry,
} from "./source.ts";

const IDLE_LIMIT_MS = 5 * 60 * 1000;

/**
 * The types 7-Zip may be used for. The type is forced, because 7-Zip would otherwise guess, and
 * also open formats whose sizes it cannot know before unpacking them.
 */
const ARCHIVE_TYPES = [
  { signature: "377abcaf271c", argument: "-t7z", linkName: "input.7z" },
  { signature: "526172211a0700", argument: "-trar", linkName: "input.rar" },
  { signature: "526172211a070100", argument: "-trar5", linkName: "input.rar" },
] as const;
const LONGEST_SIGNATURE = 8;

export interface SevenZipRequest {
  readonly tool: string;
  readonly path: string;
  /** The archive's name for error messages. */
  readonly label: string;
  readonly budget: Budget;
  readonly idleMs?: number;
}

/**
 * Lists a 7z or rar archive. 7-Zip never writes to disk. Opening an entry reads its contents from
 * one stream of all files, so entries must be opened in listing order, and those in between are
 * read and discarded.
 */
export async function openSevenZip(
  request: SevenZipRequest,
  visit: VisitEntry,
): Promise<OpenArchive> {
  const { budget, label } = request;
  const type = await detectType(request.path, label);
  // Running beside a link with a fixed name keeps the archive's own name out of the arguments,
  // where 7-Zip would expand wildcards, and out of the messages that are read back.
  const folder = await mkdtemp(join(tmpdir(), "satchel-7z-"));
  const run = (command: readonly string[]) =>
    runSevenZip({
      tool: request.tool,
      // A password that is certainly wrong stops 7-Zip from asking for one.
      args: [...command, "-bd", "-pnone", type.argument, "--", type.linkName],
      folder,
      idleMs: request.idleMs ?? IDLE_LIMIT_MS,
      label,
    });
  const contents = new ContentStream(run(["x", "-so"]), label, budget);
  const close = async () => {
    await contents.close();
    await rm(folder, { recursive: true, force: true });
  };
  try {
    await symlink(resolve(request.path), join(folder, type.linkName));
    const listing = decodeText(run(["l", "-slt", "-ba", "-sccUTF-8"]));
    for await (const listed of parseListing(listing)) visit(contents.add(listed));
    return { finish: () => contents.finish(), close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function detectType(path: string, label: string): Promise<(typeof ARCHIVE_TYPES)[number]> {
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(LONGEST_SIGNATURE), 0);
    const start = buffer.subarray(0, bytesRead).toString("hex");
    const type = ARCHIVE_TYPES.find(({ signature }) => start.startsWith(signature));
    if (type !== undefined) return type;
  } finally {
    await file.close();
  }
  throw new ArchiveError("corrupt", `"${shorten(label)}" is not a 7z or rar archive.`);
}

async function* decodeText(chunks: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  for await (const chunk of chunks) yield decoder.decode(chunk, { stream: true });
  yield decoder.decode();
}

/** Cuts the output of `7z x -so`, which is the contents of all files in a row, back into files. */
class ContentStream {
  readonly #output: AsyncGenerator<Buffer>;
  readonly #label: string;
  readonly #budget: Budget;
  readonly #files: SourceEntry[] = [];
  #nextFile = 0;
  #unread: Buffer = Buffer.alloc(0);

  constructor(output: AsyncGenerator<Buffer>, label: string, budget: Budget) {
    this.#output = output;
    this.#label = label;
    this.#budget = budget;
  }

  /** Makes a listed entry readable. Folders and links have no place in the stream. */
  add(listed: ListedEntry): SourceEntry {
    const index = this.#files.length;
    const entry: SourceEntry = { ...listed, open: async () => this.#readFile(index) };
    if (entry.kind === "file") this.#files.push(entry);
    return entry;
  }

  /** Reads what is left, and makes sure 7-Zip succeeded and sent nothing that was not listed. */
  async finish(): Promise<void> {
    await this.#discardUntil(this.#files.length);
    if ((await this.#nextChunk()) !== null) {
      throw new ArchiveError("corrupt", `"${shorten(this.#label)}" holds more than it lists.`);
    }
  }

  async close(): Promise<void> {
    await this.#output.return(undefined);
  }

  async *#readFile(index: number): AsyncGenerator<Buffer> {
    if (index < this.#nextFile) throw new Error("7-Zip entries must be opened in listing order.");
    await this.#discardUntil(index);
    this.#nextFile = index + 1;
    for (let missing = this.#files[index]?.size ?? 0; missing > 0; ) {
      const chunk = await this.#nextChunk();
      if (chunk === null) {
        throw new ArchiveError("corrupt", `"${shorten(this.#label)}" holds less than it lists.`);
      }
      const part = chunk.subarray(0, missing);
      this.#unread = chunk.subarray(part.length);
      missing -= part.length;
      yield part;
    }
  }

  async #discardUntil(index: number): Promise<void> {
    for (const entry of this.#files.slice(this.#nextFile, index)) {
      this.#budget.startWork();
      const contents = readChecked(entry, (bytes) => this.#budget.spendWork(bytes));
      while (!(await contents.next()).done);
    }
  }

  /** The next bytes, never an empty chunk, or null at the end. */
  async #nextChunk(): Promise<Buffer | null> {
    while (this.#unread.length === 0) {
      const next = await this.#output.next();
      if (next.done) return null;
      this.#unread = next.value;
    }
    const chunk = this.#unread;
    this.#unread = Buffer.alloc(0);
    return chunk;
  }
}
