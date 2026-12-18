import { ArchiveError, type SourceEntry, shorten } from "./source.ts";

export type ListedEntry = Omit<SourceEntry, "open">;

/** Far more than a block with the longest accepted path needs. */
const MAX_BLOCK_CHARACTERS = 65_536;

/**
 * Reads the output of `7z l -slt -ba`: one block of `Key = value` lines per entry, with a blank
 * line between blocks. Lines end as they do on the system 7-Zip runs on. Names are printed as
 * they are, so one with a line break could pose as other fields or entries. Anything that does not
 * fit the format is therefore refused. A name that fits it perfectly only adds entries that get the
 * same checks, and the real fields still follow it.
 */
export async function* parseListing(
  text: AsyncIterable<string> | Iterable<string>,
): AsyncGenerator<ListedEntry> {
  let pending = "";
  for await (const part of withPlainLineEnds(text)) {
    pending += part;
    let start = 0;
    for (let end = pending.indexOf("\n\n"); end !== -1; end = pending.indexOf("\n\n", start)) {
      const block = trimLineBreaks(pending.slice(start, end));
      if (block !== "") yield parseBlock(block);
      start = end + 2;
    }
    pending = pending.slice(start);
    if (pending.length > MAX_BLOCK_CHARACTERS) {
      // Only a name can be this long, so it gets the reason that a long name gets elsewhere.
      throw new ArchiveError("unsafe_path", "The archive lists an entry with a path too long.");
    }
  }
  const block = trimLineBreaks(pending);
  if (block !== "") yield parseBlock(block);
}

/** Turns Windows line ends into plain ones, also when a pair is split between two parts. */
async function* withPlainLineEnds(
  text: AsyncIterable<string> | Iterable<string>,
): AsyncGenerator<string> {
  let held = "";
  for await (const part of text) {
    const joined = held + part;
    held = joined.endsWith("\r") ? "\r" : "";
    yield joined.slice(0, joined.length - held.length).replaceAll("\r\n", "\n");
  }
  yield held;
}

function trimLineBreaks(block: string): string {
  return block.replace(/^\n/, "").replace(/\n$/, "");
}

function parseBlock(block: string): ListedEntry {
  const fields = new Map<string, string>();
  // Those that ended a line are gone by now, so one that is left is part of a name.
  if (block.includes("\r")) throw badListing("has a stray carriage return", block);
  for (const line of block.split("\n")) {
    const at = line.indexOf(" = ");
    const key = line.slice(0, Math.max(at, 0));
    if (!/^[A-Za-z][A-Za-z0-9 -]*$/.test(key)) throw badListing("has a line it should not", line);
    if (fields.has(key)) throw badListing("repeats a field", line);
    fields.set(key, line.slice(at + 3));
  }
  const listedPath = fields.get("Path");
  if (listedPath === undefined) throw badListing("has an entry without a path", block);
  // A cut string keeps all the text it was cut from in memory, so a kept path has to be a copy.
  const path = Buffer.from(listedPath).toString();
  if (isSet(fields.get("Alternate Stream"))) throw badListing("has an alternate stream", path);
  if (isSet(fields.get("Anti"))) throw badListing("has an entry that deletes a file", path);

  const { isFolder, isLink } = parseAttributes(fields.get("Attributes") ?? "");
  const links = ["Symbolic Link", "Hard Link", "Copy Link"];
  const encrypted = fields.get("Encrypted") === "+";
  if (isLink || links.some((key) => (fields.get(key) ?? "") !== "")) {
    return { path, size: 0, kind: "link", encrypted, crc32: null };
  }
  const size = fields.get("Size");
  if (isFolder || fields.get("Folder") === "+") {
    // The extract stream would hold these bytes, but no file would claim them.
    if (size !== undefined && !/^0?$/.test(size))
      throw badListing("has a folder with a size", path);
    return { path, size: 0, kind: "directory", encrypted, crc32: null };
  }
  if (size === undefined || !/^\d+$/.test(size) || !Number.isSafeInteger(Number(size))) {
    throw badListing("has a file without a valid size", path);
  }
  const crc = fields.get("CRC") ?? "";
  const isEmpty = Number(size) === 0;
  if (!/^[0-9A-F]{8}$/i.test(crc) && !(isEmpty && crc === "")) {
    throw badListing("has a file without a checksum", path);
  }
  // Nothing at all has the checksum 0, which is what an empty file must match.
  return {
    path,
    size: Number(size),
    kind: "file",
    encrypted,
    crc32: crc === "" ? 0 : Number.parseInt(crc, 16),
  };
}

/** 7-Zip prints a yes or no field as `+` or `-`, or leaves it empty when the format has none. */
function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "-";
}

/**
 * Attributes are Windows letters, a Unix mode, or both, such as `D_ drwxr-xr-x`. Among the letters
 * `D` is a folder and `L` is a reparse point, which Windows uses for links.
 */
function parseAttributes(attributes: string): { isFolder: boolean; isLink: boolean } {
  const parts = attributes.split(" ");
  const mode = parts.find((part) => /^.[r-][w-]/.test(part)) ?? "";
  const letters = parts[0] === mode ? "" : (parts[0] ?? "");
  return {
    isFolder: letters.includes("D") || mode.startsWith("d"),
    isLink: letters.includes("L") || mode.startsWith("l"),
  };
}

function badListing(problem: string, text: string): ArchiveError {
  return new ArchiveError("corrupt", `The archive listing ${problem}: "${shorten(text)}".`);
}
