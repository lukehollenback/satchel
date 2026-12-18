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
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import { path7za } from "7zip-bin";
import yazl from "yazl";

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

/** Writes a zip with yazl. Names that end in a slash become directory entries. */
export async function writeZip(path: string, entries: ZipEntries): Promise<void> {
  const zip = new yazl.ZipFile();
  for (const [name, value] of Object.entries(entries)) {
    const spec = typeof value === "string" || Buffer.isBuffer(value) ? { data: value } : value;
    const data = typeof spec.data === "string" ? Buffer.from(spec.data) : spec.data;
    const options: { mode?: number; compress?: boolean } = {};
    if ("mode" in spec && spec.mode !== undefined) options.mode = spec.mode;
    if ("store" in spec && spec.store) options.compress = false;
    if (name.endsWith("/")) zip.addEmptyDirectory(name);
    else zip.addBuffer(data, name, options);
  }
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(path));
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
  const path = join(folder, "7za");
  await copyFile(path7za, path);
  await chmod(path, 0o755);
  return { path, dispose: () => rm(folder, { recursive: true, force: true }) };
}

export interface SevenZipOptions {
  readonly tool: SevenZipTool;
  readonly password?: string;
  /** Link entries to store as symbolic links, as `[name, target]` pairs. */
  readonly links?: readonly (readonly [string, string])[];
}

/** Writes a 7z archive from the given files with the bundled tool. */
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
    const args = ["a", "-bd", "-y", "-snl", path, "."];
    if (options.password !== undefined) args.push(`-p${options.password}`, "-mhe=on");
    await execFileAsync(options.tool.path, args, { cwd: source });
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}
