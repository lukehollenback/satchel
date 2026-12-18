import { type FileHandle, lstat, mkdir, open, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";

import type { Budget } from "./budget.ts";
import { PackNames } from "./pack-names.ts";
import { ArchiveError, shorten } from "./source.ts";

/** The folder one archive extracts into, with the names its entries have taken. */
export class PackFolder {
  readonly #root: string;
  /** Where this folder is inside the pack, or empty for the pack itself. */
  readonly #path: string;
  readonly #budget: Budget;
  readonly #names = new PackNames((path) => this.#createOrShareFolder(path));

  constructor(root: string, path: string, budget: Budget) {
    this.#root = root;
    this.#path = path;
    this.#budget = budget;
  }

  packPath(path: string): string {
    return this.#path === "" ? path : `${this.#path}/${path}`;
  }

  async createFile(path: string): Promise<FileHandle> {
    const { created } = await this.#names.claimFile(path, (name) =>
      createFile(this.#diskPath(name)),
    );
    return created;
  }

  /**
   * Creates a folder that did not exist before, so that removing it deletes only what was written
   * to it since.
   */
  async createOwnFolder(
    path: string,
  ): Promise<{ readonly folder: PackFolder; readonly remove: () => Promise<void> }> {
    const claimed = await this.#names.claimFolder(path, (name) => this.#createFolder(name));
    const remove = async () => {
      await rm(this.#diskPath(claimed.path), { recursive: true, force: true });
      claimed.release();
    };
    const folder = new PackFolder(this.#root, this.packPath(claimed.path), this.#budget);
    return { folder, remove };
  }

  /** Counts the folder, because an empty file can ask for many of them. */
  async #createFolder(path: string): Promise<true | null> {
    const created = await createFolder(this.#diskPath(path));
    if (created) this.#budget.startWork();
    return created;
  }

  async #createOrShareFolder(path: string): Promise<true | null> {
    if (await this.#createFolder(path)) return true;
    return (await lstat(this.#diskPath(path))).isDirectory() ? true : null;
  }

  /** The one place output paths are built. It refuses anything that resolves outside the root. */
  #diskPath(path: string): string {
    const target = resolve(this.#root, this.packPath(path));
    if (!target.startsWith(this.#root + sep)) {
      throw new ArchiveError("unsafe_path", `The path "${shorten(path)}" leaves the destination.`);
    }
    return target;
  }
}

/** Gives null when the name is taken. The "wx" flag also never follows a link at the target. */
async function createFile(path: string): Promise<FileHandle | null> {
  try {
    return await open(path, "wx", 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
}

/** Creates a folder that must not exist. Gives null when the name is taken. */
export async function createFolder(path: string): Promise<true | null> {
  try {
    await mkdir(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
}
