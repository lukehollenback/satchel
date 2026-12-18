import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";

import { path7za } from "7zip-bin";
import yazl from "yazl";

import { windowsProgram } from "./windows-programs.ts";
import { removeProgramFolder } from "./workspace.ts";

const execFileAsync = promisify(execFile);

/** The zip general-purpose flag bits the tests flip by hand. */
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;

export interface ZipEntryOptions {
  /** Unix mode and file type, for example `0o120777` for a symbolic link. */
  readonly mode?: number;
  /** Stores the bytes uncompressed, so a test can find and damage them. */
  readonly store?: boolean;
}

export type ZipEntries = Record<
  string,
  string | Buffer | ({ data: string | Buffer } & ZipEntryOptions)
>;

/**
 * Writes a zip with yazl. Names that end in a slash become directory entries. The same entries
 * always give the same file, because Satchel knows an archive by its checksum.
 */
export async function writeZip(path: string, entries: ZipEntries): Promise<void> {
  const zip = new yazl.ZipFile();
  // A zip holds the local time, so this names one, and leaves out the second field in UTC.
  const time = { mtime: new Date(2020, 0, 1, 12), forceDosTimestamp: true };
  for (const [name, value] of Object.entries(entries)) {
    const spec = typeof value === "string" || Buffer.isBuffer(value) ? { data: value } : value;
    const data = typeof spec.data === "string" ? Buffer.from(spec.data) : spec.data;
    const options: Partial<yazl.Options> = { ...time };
    if ("mode" in spec && spec.mode !== undefined) options.mode = spec.mode;
    if ("store" in spec && spec.store) options.compress = false;
    if (name.endsWith("/")) zip.addEmptyDirectory(name, time);
    else zip.addBuffer(data, name, options);
  }
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(path));
}

export interface RawZipEntry {
  readonly name: string;
  readonly data?: string | Buffer;
  readonly deflate?: boolean;
  /** Records a checksum that does not match the data. */
  readonly badCrc?: boolean;
  /** Overrides the compression method, for example 99, which no reader supports. */
  readonly method?: number;
}

/** Builds a zip byte by byte, for repeated names and broken entries that yazl refuses to write. */
export function rawZip(entries: readonly RawZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data ?? "");
    const stored = entry.deflate ? deflateRawSync(data) : data;
    // Both headers share these fields, from the version needed up to the name length.
    const shared = Buffer.alloc(24);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(FLAG_UTF8, 2);
    shared.writeUInt16LE(entry.method ?? (entry.deflate ? 8 : 0), 4);
    shared.writeUInt32LE((crc32(data) ^ (entry.badCrc ? 1 : 0)) >>> 0, 10);
    shared.writeUInt32LE(stored.length, 14);
    shared.writeUInt32LE(data.length, 18);
    shared.writeUInt16LE(name.length, 22);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    shared.copy(local, 4);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    shared.copy(central, 6);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, stored);
    centrals.push(central, name);
    offset += local.length + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * Replaces every occurrence of `from` with equal-length `to`. It makes names that yazl refuses to
 * write, such as `../evil.txt`, by writing a stand-in name first.
 */
export async function patchZip(
  path: string,
  from: string | Buffer,
  to: string | Buffer,
): Promise<void> {
  const search = Buffer.from(from);
  const replacement = Buffer.from(to);
  if (search.length !== replacement.length) throw new Error("patchZip needs equal-length values.");
  const bytes = await readFile(path);
  let found = 0;
  for (let at = bytes.indexOf(search); at !== -1; at = bytes.indexOf(search, at + search.length)) {
    replacement.copy(bytes, at);
    found += 1;
  }
  if (found === 0) throw new Error("patchZip found nothing to replace.");
  await writeFile(path, bytes);
}

/** Applies `change` to the general-purpose flags of every local and central header. */
async function patchZipFlags(path: string, change: (flags: number) => number): Promise<void> {
  const bytes = await readFile(path);
  for (let at = 0; at + 4 <= bytes.length; at += 1) {
    const signature = bytes.readUInt32LE(at);
    // Local headers keep flags at offset 6 and central headers at offset 8.
    const flagsAt = signature === 0x04034b50 ? at + 6 : signature === 0x02014b50 ? at + 8 : -1;
    if (flagsAt !== -1) bytes.writeUInt16LE(change(bytes.readUInt16LE(flagsAt)), flagsAt);
  }
  await writeFile(path, bytes);
}

/** Makes every entry claim to be encrypted. */
export function markZipEncrypted(path: string): Promise<void> {
  return patchZipFlags(path, (flags) => flags | FLAG_ENCRYPTED);
}

/** Clears the UTF-8 flag so readers have to guess the name encoding. */
export function clearZipUtf8Flag(path: string): Promise<void> {
  return patchZipFlags(path, (flags) => flags & ~FLAG_UTF8);
}

export interface SevenZipTool {
  readonly path: string;
  readonly dispose: () => Promise<void>;
}

/** Copies the bundled 7-Zip binary to a temp folder and makes the copy executable. */
export async function prepareSevenZip(): Promise<SevenZipTool> {
  const folder = await mkdtemp(join(tmpdir(), "satchel-7za-"));
  // Windows only runs a program whose name ends in `.exe`.
  const path = join(folder, `7za${extname(path7za)}`);
  await copyFile(path7za, path);
  await chmod(path, 0o755);
  return { path, dispose: () => removeProgramFolder(folder) };
}

export interface FakeSevenZipBehavior {
  /** What the list command prints. */
  readonly listing: string;
  /** What the extract command prints. */
  readonly output?: string;
  readonly extractExitCode?: number;
  /** Which command goes silent after its output instead of exiting. */
  readonly stallOn?: "l" | "x";
}

export interface FakeSevenZip {
  readonly path: string;
  /** The argument lists of every run so far, in order. */
  readonly calls: () => Promise<readonly string[]>;
  /** The process id of the latest run. */
  readonly lastProcessId: () => Promise<number>;
}

/**
 * Writes a program that stands in for 7-Zip, so tests can send output that a real archive cannot
 * be made to produce. It must be called with a folder of its own. It is a script, or on Windows,
 * which starts only real programs without a shell, a small one that does the same.
 */
export async function writeFakeSevenZip(
  folder: string,
  behavior: FakeSevenZipBehavior,
): Promise<FakeSevenZip> {
  const isWindows = process.platform === "win32";
  const path = join(folder, isWindows ? "fake-7z.exe" : "fake-7z");
  await writeFile(`${path}.l`, behavior.listing);
  await writeFile(`${path}.x`, behavior.output ?? "");
  await writeFile(`${path}.stall`, behavior.stallOn ?? "");
  await writeFile(`${path}.exit`, String(behavior.extractExitCode ?? 0));
  const script = [
    "#!/bin/sh",
    'echo "$*" >> "$0.calls"',
    'echo "$$" > "$0.pid"',
    'cat "$0.$1"',
    // exec keeps the process id, so killing it leaves nothing behind.
    '[ "$1" = "$(cat "$0.stall")" ] && exec sleep 60',
    '[ "$1" = x ] && exit "$(cat "$0.exit")"',
    "exit 0",
    "",
  ];
  const program = isWindows ? await windowsProgram("fake-seven-zip") : script.join("\n");
  await writeFile(path, program, { mode: 0o755 });
  return {
    path,
    calls: async () => (await readFile(`${path}.calls`, "utf8")).trimEnd().split("\n"),
    lastProcessId: async () => Number(await readFile(`${path}.pid`, "utf8")),
  };
}

export interface SevenZipOptions {
  readonly tool: SevenZipTool;
  readonly password?: string;
  /** Encrypts only the contents, so the names can still be listed. */
  readonly plainNames?: boolean;
  /** Stores the contents uncompressed, so a test can find and damage them. */
  readonly store?: boolean;
  /** Entries to rename inside the finished archive, as `[from, to]` pairs. */
  readonly renames?: readonly (readonly [string, string])[];
  /** Link entries to store as symbolic links, as `[name, target]` pairs. */
  readonly links?: readonly (readonly [string, string])[];
}

/**
 * Writes a 7z archive from the given files with the bundled tool. It holds no times, so the same
 * files give the same archive, unless it has a password.
 */
export async function writeSevenZip(
  path: string,
  entries: Record<string, string | Buffer>,
  options: SevenZipOptions,
): Promise<void> {
  const source = await mkdtemp(join(tmpdir(), "satchel-7z-src-"));
  try {
    for (const [name, data] of Object.entries(entries)) {
      await mkdir(dirname(join(source, name)), { recursive: true });
      await writeFile(join(source, name), data);
    }
    for (const [name, target] of options.links ?? []) await symlink(target, join(source, name));
    const args = ["a", "-bd", "-y", "-snl", "-mtm=off", path, "."];
    if (options.store) args.push("-mx0");
    if (options.password !== undefined) {
      args.push(`-p${options.password}`, `-mhe=${options.plainNames ? "off" : "on"}`);
    }
    await execFileAsync(options.tool.path, args, { cwd: source });
    for (const pair of options.renames ?? []) {
      await execFileAsync(options.tool.path, ["rn", "-bd", path, ...pair]);
    }
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}
