import {
  foldCase,
  foldersAbove,
  isIgnoredName,
  normalizeRelPath,
  packOf,
  topNameOf,
  toSafeRelPath,
} from "../../../src/paths.ts";
import { type FileTree, findPacks, type TreeEntry } from "../../../src/rules/find-packs.ts";

export interface UploadFile {
  /** Its path in the upload, with the name of the folder that is uploaded first. */
  readonly path: string;
  readonly data: Blob;
}

/** What a person dropped or chose together. Each path begins with what was dropped. */
export interface ChosenFiles {
  readonly files: readonly UploadFile[];
  readonly emptyFolders: readonly string[];
  /** What the browser could not read. */
  readonly unreadable: readonly { readonly path: string; readonly isFolder: boolean }[];
}

/** What is uploaded on its own: an archive or a folder with its sidecar, or a sidecar alone. */
export interface Unit {
  /** The name that it gets in `downloads/`, unless some disk could not hold that. */
  readonly name: string;
  /** Where it was in what was chosen. It is the name when no folder was left out. */
  readonly path: string;
  readonly files: readonly UploadFile[];
  readonly unreadable: readonly string[];
  /** The path of an earlier unit that gets the same name, so that this one cannot be sent. */
  readonly sameNameAs: string | null;
}

type FoundUnit = Pick<Unit, "path" | "files" | "unreadable">;

/** Nothing is recorded about what a person drops. */
const NOTHING = { archives: [], folders: [] };

/**
 * Splits what was chosen, in the order in which it was chosen (spec §11.3). What is a pack is
 * decided as in an import. What Satchel does not take is a unit too, so that its reason is told.
 */
export async function splitIntoUnits(chosen: ChosenFiles): Promise<readonly Unit[]> {
  const { candidates, waitingSidecars } = await findPacks(new ChosenTree(chosen), "", NOTHING);
  /** The unit that each archive, folder and sidecar belongs to, by the path of that. */
  const owners = new Map(waitingSidecars.map((path) => [path, path]));
  for (const { path, sidecarPath } of candidates) {
    owners.set(path, path);
    if (sidecarPath !== null) owners.set(sidecarPath, path);
  }
  const ownerOf = (path: string): string | null => {
    for (const part of [...foldersAbove(path), path]) {
      const owner = owners.get(part);
      if (owner !== undefined) return owner;
    }
    const isJunk = path.includes("/") && path.split("/").some(isIgnoredName);
    return isJunk ? null : packOf(topNameOf(path));
  };

  const units = new Map<string, { files: UploadFile[]; unreadable: string[] }>();
  const unitOf = (owner: string) => {
    let unit = units.get(owner);
    if (unit === undefined) {
      unit = { files: [], unreadable: [] };
      units.set(owner, unit);
    }
    return unit;
  };
  for (const { path, data } of chosen.files) {
    const owner = ownerOf(normalizeRelPath(path));
    if (owner === null) continue;
    unitOf(owner).files.push({ path: leaveFolders(path, foldersAbove(owner).length), data });
  }
  for (const { path: spelled } of chosen.unreadable) {
    const path = normalizeRelPath(spelled);
    const owner = ownerOf(path);
    if (owner !== null) unitOf(owner).unreadable.push(path);
  }
  return nameUnits([...units].map(([owner, unit]) => ({ ...unit, path: pathOf(owner, unit) })));
}

/** A path without its first folders, and otherwise as it was spelled. */
function leaveFolders(path: string, count: number): string {
  let rest = path;
  for (let n = 0; n < count; n += 1) rest = rest.replace(/^[^\\/]*[\\/]/, "");
  return rest;
}

/** The path of the pack, or of what is there without one, such as a sidecar of a loose file. */
function pathOf(owner: string, { files, unreadable }: Omit<FoundUnit, "path">): string {
  if (owner.includes("/")) return owner;
  const names = new Set([...files.map(({ path }) => path), ...unreadable].map(topNameOf));
  const [first = owner] = names;
  return names.has(owner) ? owner : first;
}

/**
 * Gives each unit its name, and finds those that would meet at the top of `downloads/` (AC-U125).
 * A sidecar counts as its archive, because it would be used for any archive with that name. What
 * cannot be read is never sent, so it is in nobody's way.
 */
function nameUnits(units: readonly FoundUnit[]): readonly Unit[] {
  const firsts = new Map<string, string>();
  return units.map((unit) => {
    const { path, unreadable } = unit;
    const name = path.slice(path.lastIndexOf("/") + 1);
    const key = foldCase(toSafeRelPath(packOf(name)));
    const isReadable = unreadable.length === 0;
    const sameNameAs = isReadable ? (firsts.get(key) ?? null) : null;
    if (isReadable && sameNameAs === null) firsts.set(key, path);
    return { ...unit, name, sameNameAs };
  });
}

class UnreadableFolderError extends Error {}

/** What was chosen, as folders that can be listed. The place of each is its path. */
class ChosenTree implements FileTree {
  readonly #folders = new Map<string, Map<string, TreeEntry>>([["", new Map()]]);
  readonly #unreadable = new Set<string>();

  constructor({ files, unreadable }: ChosenFiles) {
    for (const { path } of files) this.#add(normalizeRelPath(path), "file");
    for (const { path: spelled, isFolder } of unreadable) {
      const path = normalizeRelPath(spelled);
      this.#add(path, isFolder ? "folder" : "file");
      if (isFolder) this.#unreadable.add(path);
    }
  }

  #add(path: string, kind: TreeEntry["kind"]): void {
    const slash = path.lastIndexOf("/");
    const above = slash === -1 ? "" : path.slice(0, slash);
    if (!this.#folders.has(above)) this.#add(above, "folder");
    const name = path.slice(slash + 1);
    this.#folders.get(above)?.set(name, { name, at: path, kind });
    if (kind === "folder" && !this.#folders.has(path)) this.#folders.set(path, new Map());
  }

  readonly list = async (at: string): Promise<readonly TreeEntry[]> => {
    if (this.#unreadable.has(at)) throw new UnreadableFolderError(at);
    return [...(this.#folders.get(at)?.values() ?? [])];
  };

  /** All of it was read before, so nothing is there that is not listed. */
  readonly isUnlisted = async (): Promise<boolean> => false;

  readonly isUnreadable = (error: unknown): boolean => error instanceof UnreadableFolderError;
}
