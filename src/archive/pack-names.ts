import { extname } from "node:path";

/**
 * Creates a file or folder under a name. Gives null when the disk already has that name, which
 * can happen for names that look free here, because file systems differ in what they call equal.
 */
export type CreateAt<T> = (path: string) => Promise<T | null>;

export interface ClaimedName<T> {
  readonly path: string;
  readonly created: T;
  /** Makes the name free again, after its file or folder was deleted. */
  readonly release: () => void;
}

/** A folder by its name on disk. Full paths are not stored, as deep ones would add up. */
interface Folder {
  readonly parent: Folder | null;
  readonly name: string;
  /** Every name in use, as compared by `foldCase`. */
  readonly taken: Set<string>;
  /** Folders by the name the archive gave them, which may differ from the name they got. */
  readonly folders: Map<string, Folder>;
  /** The next suffix to try for each name, so that many equal names stay cheap. */
  readonly nextSuffix: Map<string, number>;
}

/**
 * Gives every entry of one archive a name of its own. Names that differ only by case count as
 * equal, also between a file and a folder, and the later one gets `~2`, `~3`, and so on.
 */
export class PackNames {
  readonly #root = newFolder(null, "");
  readonly #createFolder: CreateAt<true>;

  /** `createFolder` also accepts a folder that exists already. */
  constructor(createFolder: CreateAt<true>) {
    this.#createFolder = createFolder;
  }

  /** Claims a file name. The suffix goes before the extension. */
  claimFile<T>(path: string, create: CreateAt<T>): Promise<ClaimedName<T>> {
    return this.#claim(path, extname(path), create);
  }

  /** Claims a folder that no other entry of this archive will share. */
  claimFolder<T>(path: string, create: CreateAt<T>): Promise<ClaimedName<T>> {
    return this.#claim(path, "", create);
  }

  async #claim<T>(path: string, extension: string, create: CreateAt<T>): Promise<ClaimedName<T>> {
    const segments = path.split("/");
    const leaf = segments.pop() ?? "";
    let folder = this.#root;
    for (const segment of segments) folder = await this.#enter(folder, segment);
    return claimFreeName(folder, leaf, extension, create);
  }

  async #enter(parent: Folder, segment: string): Promise<Folder> {
    const key = foldCase(segment);
    const known = parent.folders.get(key);
    if (known !== undefined) return known;
    const { path } = await claimFreeName(parent, segment, "", this.#createFolder);
    const folder = newFolder(parent, path.slice(path.lastIndexOf("/") + 1));
    parent.folders.set(key, folder);
    return folder;
  }
}

async function claimFreeName<T>(
  folder: Folder,
  name: string,
  extension: string,
  create: CreateAt<T>,
): Promise<ClaimedName<T>> {
  const stem = name.slice(0, name.length - extension.length);
  const prefix = pathPrefix(folder);
  const counter = foldCase(name);
  for (let suffix = folder.nextSuffix.get(counter) ?? 1; ; suffix += 1) {
    const candidate = suffix === 1 ? name : `${stem}~${suffix}${extension}`;
    const key = foldCase(candidate);
    if (folder.taken.has(key)) continue;
    const path = `${prefix}${candidate}`;
    const created = await create(path);
    if (created === null) continue;
    folder.taken.add(key);
    folder.nextSuffix.set(counter, suffix + 1);
    const release = () => {
      folder.taken.delete(key);
      folder.nextSuffix.set(counter, suffix);
    };
    return { path, created, release };
  }
}

function newFolder(parent: Folder | null, name: string): Folder {
  return { parent, name, taken: new Set(), folders: new Map(), nextSuffix: new Map() };
}

function pathPrefix(folder: Folder): string {
  let prefix = "";
  for (let at = folder; at.parent !== null; at = at.parent) prefix = `${at.name}/${prefix}`;
  return prefix;
}

/**
 * The form in which names are compared. Going through both cases makes `ß` equal to `ss`, and all
 * forms of sigma equal, as case-insensitive disks do.
 */
export function foldCase(name: string): string {
  return name.normalize("NFD").toLowerCase().toUpperCase().normalize("NFC");
}
