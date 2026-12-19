import type { ChosenFiles, UploadFile } from "./units.ts";
import type { ReadChosen } from "./uploads.ts";

/** What is dragged when it is files, and null for a text or a link. */
export function draggedFiles({ dataTransfer }: DragEvent): DataTransfer | null {
  return dataTransfer?.types.includes("Files") ? dataTransfer : null;
}

/** Has to be called while the event of the drop is handled. What it returns reads the folders. */
export function takeDropped({ items }: DataTransfer): ReadChosen {
  const dropped = [...items]
    .filter(({ kind }) => kind === "file")
    // A picture that is dragged out of another page is a file without an entry.
    .map((item) => item.webkitGetAsEntry() ?? item.getAsFile());
  return async (signal) => {
    const reading = new Reading(signal);
    const files = await Promise.all(
      dropped.map((one) => {
        if (one === null) return [];
        return one instanceof File ? [{ path: one.name, data: one }] : reading.read(one);
      }),
    );
    return {
      files: files.flat(),
      emptyFolders: reading.emptyFolders,
      unreadable: reading.unreadable,
    };
  };
}

/** Takes what an input gave. The browser leaves out empty folders and what it cannot read. */
export function takeChosen(chosen: FileList): ReadChosen {
  // Read now, because the input is emptied for the next choice.
  const files = Array.from(chosen, (data) => ({
    path: data.webkitRelativePath || data.name,
    data,
  }));
  return async () => ({ files, emptyFolders: [], unreadable: [] });
}

/** Reads entries and everything in them, and notes what it could not read. */
class Reading {
  readonly emptyFolders: string[] = [];
  readonly unreadable: ChosenFiles["unreadable"][number][] = [];
  readonly #signal: AbortSignal;

  constructor(signal: AbortSignal) {
    this.#signal = signal;
  }

  async read(entry: FileSystemEntry): Promise<readonly UploadFile[]> {
    const path = entry.fullPath.replace(/^\//, "");
    try {
      if (isFile(entry)) {
        const data = await new Promise<File>((done, fail) => entry.file(done, fail));
        return [{ path, data }];
      }
      if (isFolder(entry)) return await this.#readFolder(entry, path);
    } catch (error) {
      // Everything in a folder notes its own failure, so this is about the entry itself.
      if (!(error instanceof DOMException)) throw error;
    }
    this.unreadable.push({ path, isFolder: entry.isDirectory });
    return [];
  }

  async #readFolder(
    folder: FileSystemDirectoryEntry,
    path: string,
  ): Promise<readonly UploadFile[]> {
    const reader = folder.createReader();
    const files: (readonly UploadFile[])[] = [];
    while (!this.#signal.aborted) {
      // It gives some at a time, such as 100, and none once there are no more.
      const entries = await new Promise<FileSystemEntry[]>((done, fail) => {
        reader.readEntries(done, fail);
      });
      if (entries.length === 0) {
        if (files.length === 0) this.emptyFolders.push(path);
        break;
      }
      files.push((await Promise.all(entries.map((entry) => this.read(entry)))).flat());
    }
    return files.flat();
  }
}

function isFile(entry: FileSystemEntry): entry is FileSystemFileEntry {
  return entry.isFile;
}

function isFolder(entry: FileSystemEntry): entry is FileSystemDirectoryEntry {
  return entry.isDirectory;
}
