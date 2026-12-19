import {
  foldersAbove,
  isArchiveName,
  isIgnoredName,
  normalizeRelPath,
  SIDECAR_SUFFIX,
} from "../paths.ts";

// What counts as a pack (spec §5.1). The import asks this about `downloads/`, and the page about
// what a person dropped, so that both take the same for a pack. It reads no disk by itself.

/** An archive or a folder that is one pack. Paths are stored paths, relative to the top. */
export interface Candidate {
  readonly path: string;
  readonly kind: "archive" | "folder";
  readonly sidecarPath: string | null;
}

export interface Discovery {
  readonly candidates: readonly Candidate[];
  readonly looseFiles: readonly string[];
  /** Sidecars with nothing beside them that they could belong to. */
  readonly waitingSidecars: readonly string[];
  /** Folders that could not be read. A folder they leave undecided is not a candidate. */
  readonly unreadable: readonly string[];
}

/**
 * The paths of the archives and folder packs that are recorded, whatever became of them. They keep
 * a folder what it was when something of it was first recorded (spec §5.1).
 */
export interface RecordedPaths {
  readonly archives: readonly string[];
  readonly folders: readonly string[];
}

export interface TreeEntry {
  readonly name: string;
  /** What the tree calls the place of it. */
  readonly at: string;
  /** `other` is for example a link, which is never an archive. */
  readonly kind: "folder" | "file" | "other";
}

/** Folders and files, on a disk or in memory. */
export interface FileTree {
  readonly list: (at: string) => Promise<readonly TreeEntry[]>;
  /** Whether a name is in a folder all the same, when the list of that does not have it. */
  readonly isUnlisted: (at: string, name: string, listed: ReadonlySet<string>) => Promise<boolean>;
  /** Whether an error means that only this place cannot be read. Any other one ends the search. */
  readonly isUnreadable: (error: unknown) => boolean;
}

/**
 * Finds every pack below `top`, and the files that are not part of one. It only lists folders, so
 * it costs little however large the files are.
 */
export async function findPacks(
  tree: FileTree,
  top: string,
  recorded: RecordedPaths,
): Promise<Discovery> {
  const paths = [...recorded.archives, ...recorded.folders];
  const search = new PackSearch(tree, {
    packs: new Set(paths),
    folderPacks: new Set(recorded.folders),
    organizers: new Set(paths.flatMap(foldersAbove)),
  });
  return search.listOrganizer(top, "");
}

interface Recorded {
  readonly packs: ReadonlySet<string>;
  readonly folderPacks: ReadonlySet<string>;
  /** The folders above a recorded path. They only count while something recorded is in them. */
  readonly organizers: ReadonlySet<string>;
}

/** What a folder turned out to be (spec §5.1). */
type Inside =
  | { readonly is: "pack" }
  | ({ readonly is: "organizer" } & Discovery)
  | { readonly is: "unreadable"; readonly paths: readonly string[] };

/** In each method `at` is the place of a folder in the tree, and `storedPath` its stored path. */
class PackSearch {
  readonly #tree: FileTree;
  readonly #recorded: Recorded;

  constructor(tree: FileTree, recorded: Recorded) {
    this.#tree = tree;
    this.#recorded = recorded;
  }

  /** Lists a folder that is known to only organize, as the top itself does. */
  async listOrganizer(at: string, storedPath: string): Promise<Discovery> {
    const entries = await this.#list(at);
    const candidates: Candidate[] = [];
    const looseFiles: string[] = [];
    const waitingSidecars: string[] = [];
    const unreadable: string[] = [];
    const claimedSidecars = new Set<string>();
    const names = new Set(entries.map((entry) => entry.name));
    const prefix = storedPath === "" ? "" : `${storedPath}/`;
    for (const entry of entries) {
      const path = `${prefix}${normalizeRelPath(entry.name)}`;
      const isFolder = entry.kind === "folder";
      if (!isFolder && !isArchive(entry)) {
        (isWaiting(entry, names) ? waitingSidecars : looseFiles).push(path);
        continue;
      }
      let sidecarPath: string | null;
      try {
        sidecarPath = await this.#findSidecar(at, entry, prefix, names);
      } catch (error) {
        if (!this.#tree.isUnreadable(error)) throw error;
        unreadable.push(path);
        continue;
      }
      const inside = isFolder
        ? await this.#decideFolder(entry.at, path, sidecarPath !== null)
        : ({ is: "pack" } as const);
      if (inside.is === "pack") {
        if (sidecarPath !== null) claimedSidecars.add(sidecarPath);
        candidates.push({ path, kind: isFolder ? "folder" : "archive", sidecarPath });
      } else if (inside.is === "unreadable") {
        unreadable.push(...inside.paths);
      } else {
        candidates.push(...inside.candidates);
        looseFiles.push(...inside.looseFiles);
        waitingSidecars.push(...inside.waitingSidecars);
        unreadable.push(...inside.unreadable);
      }
    }
    return {
      candidates,
      // A sidecar that found its pack is not loose. One beside something else is worth showing.
      looseFiles: looseFiles.filter((path) => !claimedSidecars.has(path)),
      waitingSidecars,
      unreadable,
    };
  }

  /** What is recorded about a folder comes before its sidecar, and both before what is in it. */
  async #decideFolder(at: string, storedPath: string, hasSidecar: boolean): Promise<Inside> {
    if (this.#recorded.folderPacks.has(storedPath)) {
      const inside = await this.#lookInside(at, storedPath);
      const isEmpty = inside.is === "organizer" && inside.candidates.length === 0;
      return isEmpty ? inside : { is: "pack" };
    }
    if (await this.#holdsRecorded(at, storedPath)) {
      return this.#unlessUnreadable(storedPath, async () => ({
        is: "organizer",
        ...(await this.listOrganizer(at, storedPath)),
      }));
    }
    return hasSidecar ? { is: "pack" } : this.#lookInside(at, storedPath);
  }

  /**
   * Whether a recorded archive or folder pack is still somewhere in a folder. One that the disk
   * hides counts as still there, so that a lost permission cannot turn the folder into one pack.
   */
  async #holdsRecorded(at: string, storedPath: string): Promise<boolean> {
    if (!this.#recorded.organizers.has(storedPath)) return false;
    let entries: readonly TreeEntry[];
    try {
      entries = await this.#list(at);
    } catch (error) {
      if (this.#tree.isUnreadable(error)) return true;
      throw error;
    }
    for (const entry of entries) {
      const path = `${storedPath}/${normalizeRelPath(entry.name)}`;
      const isFolder = entry.kind === "folder";
      if (this.#recorded.packs.has(path) && (isFolder || isArchive(entry))) return true;
      if (isFolder && (await this.#holdsRecorded(entry.at, path))) return true;
    }
    return false;
  }

  /**
   * Decides whether a folder of which nothing is recorded is one pack or only organizes others. A
   * subfolder with a sidecar is always a pack of its own. When a subfolder cannot be read the
   * answer is unknown, unless loose files elsewhere settle it, and guessing could split one pack
   * into several.
   */
  #lookInside(at: string, storedPath: string): Promise<Inside> {
    return this.#unlessUnreadable(storedPath, async () => {
      const entries = await this.#list(at);
      const names = new Set(entries.map((entry) => entry.name));
      const isLoose = (entry: TreeEntry): boolean =>
        entry.kind !== "folder" && !isArchive(entry) && !isSidecar(entry);
      // Checked before going deeper, so a large folder pack is settled by its first loose file.
      if (entries.some(isLoose)) return { is: "pack" };

      const candidates: Candidate[] = [];
      const waitingSidecars: string[] = [];
      const unreadable: string[] = [];
      for (const entry of entries) {
        const path = `${storedPath}/${normalizeRelPath(entry.name)}`;
        if (isSidecar(entry)) {
          if (isWaiting(entry, names)) waitingSidecars.push(path);
          continue;
        }
        const sidecarPath = await this.#findSidecar(at, entry, `${storedPath}/`, names);
        if (isArchive(entry)) {
          candidates.push({ path, kind: "archive", sidecarPath });
        } else if (sidecarPath !== null) {
          candidates.push({ path, kind: "folder", sidecarPath });
        } else {
          const inside = await this.#lookInside(entry.at, path);
          if (inside.is === "pack") return inside;
          if (inside.is === "unreadable") unreadable.push(...inside.paths);
          else {
            candidates.push(...inside.candidates);
            waitingSidecars.push(...inside.waitingSidecars);
          }
        }
      }
      return unreadable.length > 0
        ? { is: "unreadable", paths: unreadable }
        : { is: "organizer", candidates, looseFiles: [], waitingSidecars, unreadable };
    });
  }

  async #unlessUnreadable(path: string, look: () => Promise<Inside>): Promise<Inside> {
    try {
      return await look();
    } catch (error) {
      if (this.#tree.isUnreadable(error)) return { is: "unreadable", paths: [path] };
      throw error;
    }
  }

  async #list(at: string): Promise<readonly TreeEntry[]> {
    return (await this.#tree.list(at)).filter(({ name }) => !isIgnoredName(name));
  }

  /**
   * The stored path of the sidecar of an archive or folder, or null. A listing can have a folder
   * and not the sidecar that was put there before it, and the folder would be split into packs for
   * good (AC-U59). So the tree is asked too. An archive is one pack either way, and gets its sidecar
   * later.
   */
  async #findSidecar(
    at: string,
    entry: TreeEntry,
    prefix: string,
    names: ReadonlySet<string>,
  ): Promise<string | null> {
    const sidecar = `${entry.name}${SIDECAR_SUFFIX}`;
    const isThere =
      names.has(sidecar) ||
      (entry.kind === "folder" && (await this.#tree.isUnlisted(at, sidecar, names)));
    return isThere ? `${prefix}${normalizeRelPath(sidecar)}` : null;
  }
}

function isArchive({ kind, name }: TreeEntry): boolean {
  return kind === "file" && isArchiveName(name);
}

/** A link with such a name counts too. It is refused later, with a reason (spec §6). */
function isSidecar({ kind, name }: TreeEntry): boolean {
  return kind !== "folder" && name.endsWith(SIDECAR_SUFFIX);
}

/** A sidecar with nothing of its archive's name beside it, so the archive may still come. */
function isWaiting(entry: TreeEntry, names: ReadonlySet<string>): boolean {
  return isSidecar(entry) && !names.has(entry.name.slice(0, -SIDECAR_SUFFIX.length));
}
