import { execFile } from "node:child_process";

import { ArchiveError, type SourceEntry } from "./source.ts";

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const PASSWORD_HINT = /password|encrypted/i;

/** Runs 7-Zip without a shell. Stdin is closed so a password prompt fails instead of waiting. */
function runSevenZip(sevenZipPath: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      sevenZipPath,
      [...args],
      { maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES") {
          return reject(
            new ArchiveError(
              "tool_missing",
              `The 7-Zip binary "${sevenZipPath}" cannot be run. Check SEVENZIP_PATH.`,
              { cause: error },
            ),
          );
        }
        const output = `${stdout}\n${stderr}`;
        const reason = PASSWORD_HINT.test(output) ? "encrypted" : "corrupt";
        reject(
          new ArchiveError(reason, `7-Zip could not read the archive: ${output.trim()}`, {
            cause: error,
          }),
        );
      },
    );
    child.stdin?.end();
  });
}

/** Lists an archive with `l -slt -ba` and never reads file contents. */
export async function listSevenZip(
  sevenZipPath: string,
  archivePath: string,
): Promise<readonly SourceEntry[]> {
  const output = await runSevenZip(sevenZipPath, ["l", "-slt", "-ba", "-bd", "--", archivePath]);
  return parseListing(output);
}

/** Extracts every entry into `destination`, which must be an empty folder. */
export async function extractSevenZip(
  sevenZipPath: string,
  archivePath: string,
  destination: string,
): Promise<void> {
  // -aou renames instead of overwriting when names collide on a case-insensitive disk.
  await runSevenZip(sevenZipPath, [
    "x",
    "-y",
    "-aou",
    "-bd",
    `-o${destination}`,
    "--",
    archivePath,
  ]);
}

function parseListing(output: string): SourceEntry[] {
  const entries: SourceEntry[] = [];
  for (const block of output.split(/\r?\n\r?\n/)) {
    const fields = new Map<string, string>();
    for (const line of block.split(/\r?\n/)) {
      const at = line.indexOf(" = ");
      if (at !== -1) fields.set(line.slice(0, at), line.slice(at + 3));
    }
    const path = fields.get("Path");
    if (path === undefined) continue;
    const attributes = fields.get("Attributes") ?? "";
    const isLink = /\bl[r-][w-][x-]/.test(attributes) || (fields.get("Symbolic Link") ?? "") !== "";
    const isFolder = fields.get("Folder") === "+" || attributes.startsWith("D");
    entries.push({
      path,
      size: Number(fields.get("Size") || 0),
      kind: isLink ? "link" : isFolder ? "directory" : "file",
      encrypted: fields.get("Encrypted") === "+",
      // Contents of a listing entry cannot be read. Extraction walks the extracted folder instead.
      open: () =>
        Promise.reject(new Error("A listed 7-Zip entry has no contents until extracted.")),
    });
  }
  return entries;
}
